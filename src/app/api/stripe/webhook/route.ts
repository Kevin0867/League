import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { stripe, isStripeConfigured } from "@/lib/stripe";
import { audit } from "@/lib/audit";
import { installmentDaysFor, sendPaymentConfirmation, sendInstallmentReceipt } from "@/lib/payments/receipt";
import { notifyAdminsPaymentFailed } from "@/lib/payments/adminAlert";
import { syncRefundsForCharge, paymentForIntent } from "@/lib/payments/refunds";
import { matchFeeByEmailAndAmount } from "@/lib/payments/match";
import { placeTeamRecruitForPayment } from "@/lib/domain/openSpots";
import { confirmLessonPaid } from "@/lib/domain/lessonBilling";
import { syncCustomerDefaultCardToSeries } from "@/lib/payments/billingPortal";

// Resolve the local Payment for a Stripe subscription. Normally it's linked by
// stripeSubscriptionId (set on checkout.session.completed), but the first
// invoice.paid can race ahead of that event now that the 1st charge is
// immediate — so fall back to the subscription's metadata.paymentId and backfill.
async function paymentForSubscription(subscriptionId: string) {
  const found = await prisma.payment.findFirst({ where: { stripeSubscriptionId: subscriptionId } });
  if (found) return found;
  try {
    const sub = await stripe().subscriptions.retrieve(subscriptionId);
    const pid = (sub.metadata as Record<string, string> | undefined)?.paymentId;
    if (pid) {
      const p = await prisma.payment.findUnique({ where: { id: pid } });
      if (p && !p.stripeSubscriptionId) {
        await prisma.payment.update({ where: { id: p.id }, data: { stripeSubscriptionId: subscriptionId } });
      }
      return p;
    }
  } catch (e) {
    console.error("subscription retrieve failed", e);
  }
  return null;
}

// Stripe webhook — the source of truth for payment completion. We verify the
// signature and mark the Payment PAID on checkout.session.completed. Card data
// never passes through here.
export async function POST(req: Request) {
  if (!isStripeConfigured()) {
    return NextResponse.json({ error: "Stripe not configured" }, { status: 503 });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const sig = req.headers.get("stripe-signature");
  const raw = await req.text();

  let event;
  try {
    if (secret && sig) {
      event = stripe().webhooks.constructEvent(raw, sig, secret);
    } else {
      // No signing secret configured — parse without verification (dev only).
      event = JSON.parse(raw);
    }
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const s = event.data.object as {
        id: string;
        mode?: string;
        subscription?: string;
        payment_intent?: string;
        customer?: string | null;
        amount_total?: number | null;
        customer_details?: { email?: string | null } | null;
        customer_email?: string | null;
        metadata?: { paymentId?: string };
      };
      const paymentId = s.metadata?.paymentId;
      let lessonHandled = false;
      if (paymentId) {
        if (s.mode === "subscription") {
          // 3-payment plan: enrollment confirmed, card saved; charges bill later.
          await prisma.payment.updateMany({
            where: { id: paymentId },
            data: { stripeSubscriptionId: s.subscription ?? null, method: "STRIPE" },
          });
          // Today's charge is the first; the other two count from here.
          await prisma.payment.updateMany({ where: { id: paymentId, installmentStartedAt: null }, data: { installmentStartedAt: new Date() } });
          await audit({ entityType: "Payment", entityId: paymentId, action: "SCHEDULED", summary: "Stripe subscription (3-payment plan) started" });
        } else {
          await prisma.payment.updateMany({
            where: { id: paymentId, status: { not: "PAID" } },
            data: { status: "PAID", paidAt: new Date(), stripePaymentIntentId: s.payment_intent ?? null },
          });
          await audit({ entityType: "Payment", entityId: paymentId, action: "PAID", summary: "Stripe checkout completed" });
          // A lesson booking: confirm the occurrence, send the player a lesson
          // confirmation, and (for a recurring series) capture the saved card for
          // later off-session charges. No-ops for non-lesson payments.
          const res = await confirmLessonPaid(paymentId, { paymentIntentId: s.payment_intent ?? null, customerId: s.customer ?? null }).catch((e) => { console.error("confirmLessonPaid failed", e); return { wasLesson: false }; });
          lessonHandled = res.wasLesson;
        }
        // Lessons get their own confirmation (sent by confirmLessonPaid); the
        // generic season-fee "you're enrolled" receipt would be wrong for them.
        if (!lessonHandled) await sendPaymentConfirmation(paymentId);
        // Auto-assign an open-spots recruit onto their team now that they've paid
        // (or committed to the 3-payment plan).
        await placeTeamRecruitForPayment(paymentId);
      } else if (s.mode !== "subscription") {
        // No app paymentId — e.g. a Stripe Payment Link or a checkout created
        // outside the app's fee flow. Stripe still returns a healthy 200 here, so
        // without this the payment would look delivered yet never post. Match it
        // to an outstanding fee by payer email (the player's or their guardian's)
        // + exact amount; a single match records PAID in real time. Anything not
        // uniquely matched is left for the hourly reconcile to import/triage.
        const email = s.customer_details?.email ?? s.customer_email ?? null;
        const amount = s.amount_total ?? null;
        if (email && amount) {
          // The charge total may be fee-only or fee + apparel + tax — the matcher
          // accepts either and credits both areas.
          const feeId = await matchFeeByEmailAndAmount(email, amount);
          if (feeId) {
            await prisma.payment.updateMany({
              where: { id: feeId, status: { not: "PAID" } },
              data: { status: "PAID", paidAt: new Date(), method: "STRIPE", stripePaymentIntentId: s.payment_intent ?? null },
            });
            await audit({ entityType: "Payment", entityId: feeId, action: "PAID", summary: "Stripe checkout completed (matched by email + amount, no app id)" });
            await sendPaymentConfirmation(feeId);
            await placeTeamRecruitForPayment(feeId);
          }
        }
      }
      break;
    }
    case "invoice.paid": {
      // An installment cleared. Advance the count; when all are paid, mark the
      // Payment PAID and cancel the subscription so no further charges occur.
      const inv = event.data.object as { subscription?: string; payment_intent?: string };
      if (inv.subscription) {
        const payment = await paymentForSubscription(inv.subscription);
        if (payment) {
          const paidCount = payment.installmentsPaid + 1;
          const total = payment.installmentsTotal ?? 3;
          const done = paidCount >= total;
          await prisma.payment.update({
            where: { id: payment.id },
            data: {
              installmentsPaid: paidCount,
              ...(paidCount === 1 && !payment.installmentStartedAt ? { installmentStartedAt: new Date() } : {}),
              ...(done ? { status: "PAID", paidAt: new Date() } : {}),
              stripePaymentIntentId: inv.payment_intent ?? payment.stripePaymentIntentId,
            },
          });
          await audit({ entityType: "Payment", entityId: payment.id, action: "INSTALLMENT_PAID", summary: `Installment ${paidCount}/${total} paid` });
          // The 1st payment already sent the full enrollment receipt at checkout.
          // For the 2nd/3rd, send our own installment-aware confirmation so the
          // message reflects "payment N of 3" and when the next one charges —
          // instead of the generic "reserves a place on a team" first-payment copy.
          if (paidCount >= 2) {
            const nextChargeAt = done ? null : new Date(Date.now() + (await installmentDaysFor(payment.seasonId)) * 24 * 60 * 60 * 1000);
            await sendInstallmentReceipt(payment.id, { number: paidCount, total, nextChargeAt }).catch((e) => console.error("installment receipt failed", e));
          }
          if (done) {
            try { await stripe().subscriptions.cancel(inv.subscription); } catch (e) { console.error("sub cancel failed", e); }
          }
        }
      }
      break;
    }
    case "invoice.payment_failed": {
      // An installment charge failed (e.g. a saved card declined on the 2nd
      // or 3rd charge). Mark it FAILED and alert every admin so they can follow up.
      const inv = event.data.object as { subscription?: string; amount_due?: number };
      if (inv.subscription) {
        const payment = await paymentForSubscription(inv.subscription);
        if (payment) {
          await prisma.payment.update({ where: { id: payment.id }, data: { status: "FAILED" } });
          const n = payment.installmentsPaid + 1;
          const total = payment.installmentsTotal ?? 3;
          await audit({ entityType: "Payment", entityId: payment.id, action: "INSTALLMENT_FAILED", summary: `Installment ${n}/${total} failed` });
          await notifyAdminsPaymentFailed(payment.id, {
            installmentLabel: `installment ${n} of ${total}`,
            failedAmountCents: inv.amount_due,
          });
        }
      }
      break;
    }
    case "checkout.session.async_payment_failed": {
      // A one-time charge (e.g. ACH) failed after checkout. Reset to REQUESTED so
      // it re-appears as owed, and alert admins.
      const s = event.data.object as { metadata?: { paymentId?: string } };
      const paymentId = s.metadata?.paymentId;
      if (paymentId) {
        await prisma.payment.updateMany({ where: { id: paymentId, status: "PENDING" }, data: { status: "FAILED" } });
        await audit({ entityType: "Payment", entityId: paymentId, action: "PAYMENT_FAILED", summary: "Async payment failed" });
        await notifyAdminsPaymentFailed(paymentId);
      }
      break;
    }
    case "charge.refunded": {
      // A refund was issued — in the app OR directly in the Stripe dashboard.
      // Book it against the local payment so revenue stays accurate. Idempotent
      // by refund id, so an app-initiated refund isn't double-counted.
      const ch = event.data.object as { id: string; amount: number; amount_refunded: number; payment_intent?: string };
      if (ch.payment_intent) {
        const original = await paymentForIntent(ch.payment_intent);
        if (original) {
          await syncRefundsForCharge(original, ch.id, ch.amount, ch.amount_refunded);
        }
      }
      break;
    }
    case "checkout.session.expired": {
      const s = event.data.object as { metadata?: { paymentId?: string } };
      const paymentId = s.metadata?.paymentId;
      if (paymentId) {
        await prisma.payment.updateMany({
          where: { id: paymentId, status: "PENDING" },
          data: { status: "REQUESTED" },
        });
      }
      break;
    }
    // A customer changed their default card (usually via the self-service Billing
    // Portal). Point their active lesson series at the new card so the next
    // off-session lesson charge uses it. (Subscriptions pick up the new card
    // automatically in Stripe.)
    case "customer.updated": {
      const c = event.data.object as { id: string; invoice_settings?: { default_payment_method?: string | { id?: string } | null } | null };
      const pm = c.invoice_settings?.default_payment_method;
      const pmId = typeof pm === "string" ? pm : pm?.id ?? null;
      if (pmId) await syncCustomerDefaultCardToSeries(c.id, pmId);
      break;
    }
    default:
      break;
  }

  return NextResponse.json({ received: true });
}
