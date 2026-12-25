import "server-only";
import type Stripe from "stripe";
import { prisma } from "@/lib/db";
import { stripe, isStripeConfigured } from "@/lib/stripe";
import { audit } from "@/lib/audit";
import { syncRefundsForCharge } from "@/lib/payments/refunds";
import { matchFeeByEmailAndAmount, matchFeeByPlayerName, playerNameFromText } from "@/lib/payments/match";
import { placeTeamRecruitForPayment, placePaidUnplacedRecruits } from "@/lib/domain/openSpots";
import { seasonSubscriptionDescription } from "@/lib/payments/feeCopy";
import { pushContactToZoho } from "@/lib/integrations/zoho";

/** Split a Stripe billing name into first/last for Zoho. */
function splitName(full: string | null | undefined): { firstName: string | null; lastName: string | null } {
  const t = (full ?? "").trim();
  if (!t) return { firstName: null, lastName: null };
  const parts = t.split(/\s+/);
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") || null };
}

/**
 * Add a Stripe payer to the Zoho mailing list. These are registrations done on
 * the main site (Replit) via Stripe Payment Links that never hit our own
 * register flow, so the Stripe reconcile is the only place they'd reach Zoho.
 * Best-effort and idempotent (Zoho upserts by email); stamps an attributed
 * person so a later backfill skips them. Never throws.
 */
async function syncStripePayerToZoho(opts: { email: string | null; name?: string | null; phone?: string | null; personId?: string | null }): Promise<void> {
  const email = opts.email?.trim().toLowerCase();
  if (!email) return;
  try {
    const { firstName, lastName } = splitName(opts.name);
    const r = await pushContactToZoho({ email, firstName, lastName, phone: opts.phone ?? null });
    if (r.ok && opts.personId) {
      await prisma.person.update({ where: { id: opts.personId }, data: { zohoSyncedAt: new Date() } }).catch(() => {});
    }
  } catch (e) {
    console.warn("[zoho] Stripe payer sync failed:", e);
  }
}

// Reconcile local Payment rows against Stripe — the safety net for payments that
// were completed in Stripe but never marked PAID here (a missed / mis-signed
// webhook, an expired-then-paid session, etc.). "Collected" revenue sums PAID
// rows, so an unrecorded payment silently underreports. This asks Stripe the
// true status of every not-yet-PAID Stripe payment and records what it finds.
//
// Read-mostly and idempotent: it only ever moves a row toward what Stripe says
// (→ PAID, or advances installment counts). It never marks anything paid that
// Stripe doesn't confirm, and it re-runs safely.

export type ReconcileResult = {
  scanned: number;
  updated: number;
  nowPaid: number;
  recoveredCents: number;
  refundsRecorded: number;
  refundedCents: number;
  /** Charges found in Stripe with no local row at all, imported as PAID. */
  imported: number;
  importedCents: number;
  /** Charges read directly from Stripe during the outside-in pass. */
  chargesScanned: number;
  /** Total $ of all succeeded charges scanned (gross Stripe volume in window). */
  chargesScannedCents: number;
  /** Charges already represented here (matched a PAID row or already imported). */
  alreadyRecorded: number;
  alreadyRecordedCents: number;
  /** Succeeded charges with no local match, dated BEFORE the floor — NOT imported.
   *  This is the "unaccounted historical Stripe money" bucket. */
  unmatchedBeforeFloor: number;
  unmatchedBeforeFloorCents: number;
  /** Imported charges we couldn't attribute to a known person (need a name). */
  importedUnattributed: number;
  /** Fees settled by reading the player's name out of the charge's line items. */
  matchedByName: number;
  errors: number;
  /** The first error message seen this run — so "reconcile isn't working" is
   *  actionable (e.g. a restricted Stripe key, an API-permission problem). */
  firstError?: string;
  details: Array<{ paymentId: string; note: string; amountCents: number; nowPaid: boolean }>;
};

/** Record the first error message seen, for surfacing to the admin. */
function noteError(res: ReconcileResult, e: unknown): void {
  res.errors++;
  if (!res.firstError) res.firstError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

type PaymentRow = {
  id: string;
  amountCents: number;
  status: string;
  paidAt: Date | null;
  installmentPlan: boolean;
  installmentsPaid: number;
  installmentsTotal: number | null;
  stripeCheckoutId: string | null;
  stripePaymentIntentId: string | null;
  stripeSubscriptionId: string | null;
};

const paidAtFromUnix = (secs: number | null | undefined): Date | null =>
  secs ? new Date(secs * 1000) : null;

/**
 * Read the charge's line-item text ("items") from Stripe — where the player's
 * name lives ("… season fee — Emma Williams · …") even though the payments CSV
 * export doesn't include it. Tries, in order: the Checkout Session's line items,
 * the PaymentIntent description, then the invoice lines (subscriptions). Every
 * call is guarded, so a charge without retrievable items just yields "" and the
 * pass falls through to its other matching strategies.
 */
async function lineItemTextForCharge(client: Stripe, charge: Stripe.Charge, piId: string | null): Promise<string> {
  if (piId) {
    try {
      const sess = await client.checkout.sessions.list({ payment_intent: piId, limit: 1 });
      const s0 = sess.data[0];
      if (s0) {
        const li = await client.checkout.sessions.listLineItems(s0.id, { limit: 20 });
        const txt = li.data.map((x) => x.description ?? "").filter(Boolean).join(" ; ");
        if (txt) return txt;
      }
    } catch { /* no checkout session behind this charge */ }
    try {
      const pi = await client.paymentIntents.retrieve(piId);
      if (pi.description) return pi.description;
    } catch { /* ignore */ }
  }
  if (charge.invoice) {
    try {
      const inv = await client.invoices.retrieve(typeof charge.invoice === "string" ? charge.invoice : charge.invoice.id);
      const txt = (inv.lines?.data ?? []).map((l) => l.description ?? "").filter(Boolean).join(" ; ");
      if (txt) return txt;
    } catch { /* ignore */ }
  }
  return charge.description ?? "";
}

/**
 * Best-guess the business category of an imported Stripe charge from its
 * line-item / description text (and amount). Lets the "needs filing" UI pre-pick
 * the right category instead of always defaulting to a season fee — ACP entries
 * in particular must land in their own accounting bucket. Returns null when the
 * text gives no clear signal (the UI then leaves the admin to choose).
 */
export function guessImportCategory(text: string | null | undefined, _amountCents?: number): string | null {
  const t = (text ?? "").toLowerCase();
  if (!t.trim()) return null;
  // ACP = Arizona Club Pickleball — kept in separate accounting.
  if (/\bacp\b|arizona club|club pickleball|league entry|league fee|tournament|bracket|\bdupr\b|ladder/.test(t)) return "ACP_ENTRY";
  if (/clinic|private lesson|semi-?private|group lesson|\blesson\b|coaching session|drill/.test(t)) return "ALA_CARTE";
  if (/apparel|t-?shirt|\bshirt\b|jersey|tank top|hoodie|\bhat\b|visor|merch|paddle|\bgear\b/.test(t)) return "APPAREL";
  if (/season|team fee|registration|\bdues\b|academy fee|session count/.test(t)) return "PLAYER_FEE";
  return null;
}

/**
 * Backfill the stored description of already-imported "needs filing" charges by
 * re-reading their Stripe line items — so the UI can auto-categorize charges that
 * were imported before we captured the richer text (e.g. Payment-Link charges
 * whose product name says "ACP entry"). Preserves the payer-email suffix the UI
 * parses. Idempotent and safe to re-run.
 */
export async function rescanImportDescriptions(): Promise<{ scanned: number; updated: number; categorized: number; zohoSynced: number; payerFilled: number }> {
  if (!isStripeConfigured()) return { scanned: 0, updated: 0, categorized: 0, zohoSynced: 0, payerFilled: 0 };
  const client = stripe();
  // Two kinds of rows need Stripe re-read: unfiled imports (rewrite description
  // so the UI can categorize), and any UNATTRIBUTED Stripe charge still missing
  // its payer identity (so it shows who paid and can be applied to a player) —
  // e.g. an ACP-entry Payment Link that imported with a category but no person.
  const rows = await prisma.payment.findMany({
    where: {
      direction: "IN", method: "STRIPE", amountCents: { gt: 0 }, stripePaymentIntentId: { not: null },
      OR: [
        { category: "STRIPE_IMPORT" },
        { AND: [{ partyId: null }, { stripePayerEmail: null }] },
      ],
    },
    select: { id: true, category: true, description: true, stripePaymentIntentId: true, amountCents: true, partyId: true, stripePayerName: true, stripePayerEmail: true, party: { select: { email: true, zohoSyncedAt: true } } },
    take: 300,
  });
  let updated = 0, categorized = 0, zohoSynced = 0, payerFilled = 0;
  for (const r of rows) {
    const piId = r.stripePaymentIntentId!;
    try {
      const pi = await client.paymentIntents.retrieve(piId, { expand: ["latest_charge"] });
      const charge = pi.latest_charge && typeof pi.latest_charge !== "string" ? (pi.latest_charge as Stripe.Charge) : null;
      const probe = charge ?? ({ invoice: (pi as unknown as { invoice?: string }).invoice ?? null, description: pi.description ?? null } as unknown as Stripe.Charge);
      const text = await lineItemTextForCharge(client, probe, piId);
      // Keep the "· email" suffix the needs-filing list uses to guess the family.
      const em = r.description ? /·\s*([^\s·]+@[^\s·]+)\s*$/.exec(r.description) : null;
      // Only rewrite the description of unfiled imports (don't clobber filed rows).
      if (r.category === "STRIPE_IMPORT" && text && text.trim()) {
        const newDesc = `${text}${em ? ` · ${em[1]}` : ""}`;
        if (newDesc !== r.description) {
          await prisma.payment.update({ where: { id: r.id }, data: { description: newDesc } });
          updated++;
        }
        if (guessImportCategory(text, r.amountCents)) categorized++;
      }
      // Backfill the payer identity (name + email) from Stripe billing details so
      // the row is identifiable even when unattributed.
      const payerName = charge?.billing_details?.name ?? null;
      const payerEmail = charge?.billing_details?.email ?? charge?.receipt_email ?? r.party?.email ?? em?.[1] ?? null;
      if ((payerName && payerName !== r.stripePayerName) || (payerEmail && payerEmail !== r.stripePayerEmail)) {
        await prisma.payment.update({ where: { id: r.id }, data: { stripePayerName: payerName ?? r.stripePayerName, stripePayerEmail: payerEmail ?? r.stripePayerEmail } });
        payerFilled++;
      }
      // Backfill this payer into Zoho (one-time) if not already synced.
      if (payerEmail && !r.party?.zohoSyncedAt) {
        await syncStripePayerToZoho({ email: payerEmail, name: payerName, phone: charge?.billing_details?.phone ?? null, personId: r.partyId });
        zohoSynced++;
      }
    } catch (e) {
      console.error("rescan import description failed", r.id, e);
    }
  }
  return { scanned: rows.length, updated, categorized, zohoSynced, payerFilled };
}

// The IMPORT FLOOR: the earliest a charge may be *imported* as a new row. This
// exists so reconciliation can never again pull the historical Stripe backlog
// into the books (which double-counts payments already recorded from the old
// system). It is a FIXED instant — the day this guard went live — NOT "start of
// today recomputed each run", so the nightly cron with a rolling scan window
// still catches yesterday's charges without ever reaching before the floor.
// Overridable via env if the floor ever needs to move.
const IMPORT_FLOOR_ISO = process.env.RECONCILE_IMPORT_FLOOR || "2026-08-27T00:00:00-07:00";
export const IMPORT_FLOOR_UNIX = Math.floor(new Date(IMPORT_FLOOR_ISO).getTime() / 1000);

/**
 * Undo the historical over-import: remove the auto-imported PAID rows dated
 * BEFORE the import floor (the backlog that inflated revenue). Today-and-later
 * imports are kept. Identified via the audit trail we write on every import, so
 * it only ever touches rows this tool created. Safe to re-run.
 */
export async function undoStripeImport(): Promise<{ removed: number; removedCents: number }> {
  const logs = await prisma.auditLog.findMany({
    where: { action: "IMPORTED", entityType: "Payment" },
    select: { entityId: true },
  });
  const ids = [...new Set(logs.map((l) => l.entityId).filter(Boolean))];
  if (!ids.length) return { removed: 0, removedCents: 0 };

  // Only remove rows this tool imported (method/status/direction guardrails) that
  // are dated before the floor — i.e. the pre-today backlog, not today's real ones.
  const rows = await prisma.payment.findMany({
    where: {
      id: { in: ids },
      direction: "IN",
      method: "STRIPE",
      status: "PAID",
      paidAt: { lt: new Date(IMPORT_FLOOR_UNIX * 1000) },
    },
    select: { id: true, amountCents: true },
  });
  const removedCents = rows.reduce((s, r) => s + r.amountCents, 0);
  if (rows.length) await prisma.payment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  await audit({
    entityType: "Payment",
    entityId: "reconcile",
    action: "IMPORT_REVERTED",
    summary: `Removed ${rows.length} pre-floor auto-imported Stripe rows ($${(removedCents / 100).toFixed(2)})`,
  });
  return { removed: rows.length, removedCents };
}

/** Inspect one payment against Stripe and update it if Stripe shows more than we have. */
async function reconcileOne(
  p: PaymentRow,
): Promise<{ updated: boolean; nowPaid: boolean; recoveredCents: number; note: string }> {
  const client = stripe();

  // Pull the checkout session when we have its id — it tells us the mode
  // (one-time vs subscription), the payment status, and the linked objects.
  let session: Stripe.Checkout.Session | null = null;
  if (p.stripeCheckoutId) {
    try {
      session = await client.checkout.sessions.retrieve(p.stripeCheckoutId);
    } catch {
      session = null; // session may have aged out of Stripe; fall through to other keys
    }
  }

  const subId =
    p.stripeSubscriptionId ??
    (session?.mode === "subscription" ? (session.subscription as string | null) : null);

  // ---- Installment plan (Stripe subscription) ----
  if (p.installmentPlan || session?.mode === "subscription" || subId) {
    if (!subId) return { updated: false, nowPaid: false, recoveredCents: 0, note: "no subscription linked" };
    const invoices = await client.invoices.list({ subscription: subId, limit: 100 });
    const paidInvoices = invoices.data.filter((i) => i.status === "paid");
    const paidCount = paidInvoices.length;
    const total = p.installmentsTotal ?? 3;
    const done = total > 0 && paidCount >= total;
    const wasPaid = p.status === "PAID";
    const changed = paidCount !== p.installmentsPaid || (done && !wasPaid) || (subId !== p.stripeSubscriptionId);
    if (!changed) return { updated: false, nowPaid: false, recoveredCents: 0, note: "in sync" };

    const lastPaidAt = paidAtFromUnix(paidInvoices[paidInvoices.length - 1]?.status_transitions?.paid_at ?? null);
    await prisma.payment.update({
      where: { id: p.id },
      data: {
        installmentsPaid: paidCount,
        stripeSubscriptionId: subId,
        ...(done ? { status: "PAID", paidAt: p.paidAt ?? lastPaidAt ?? new Date() } : {}),
      },
    });
    await audit({
      entityType: "Payment",
      entityId: p.id,
      action: "RECONCILED",
      summary: `Reconciled with Stripe — installments ${paidCount}/${total}${done ? " (paid in full)" : ""}`,
    });
    // An open-spots recruit is placed on payment. The webhook does this live; if
    // it was missed and reconcile is catching up, place them now (idempotent).
    if (paidCount >= 1) await placeTeamRecruitForPayment(p.id).catch(() => {});
    return {
      updated: true,
      nowPaid: done && !wasPaid,
      recoveredCents: done && !wasPaid ? p.amountCents : 0,
      note: `installments ${paidCount}/${total}`,
    };
  }

  // ---- One-time checkout ----
  if (session && session.payment_status === "paid" && p.status !== "PAID") {
    const piId = (session.payment_intent as string | null) ?? p.stripePaymentIntentId;
    let paidAt: Date | null = null;
    if (piId) {
      try {
        const pi = await client.paymentIntents.retrieve(piId);
        paidAt = paidAtFromUnix(pi.created);
      } catch {
        /* keep paidAt null → falls back to now */
      }
    }
    await prisma.payment.update({
      where: { id: p.id },
      data: { status: "PAID", paidAt: p.paidAt ?? paidAt ?? new Date(), stripePaymentIntentId: piId ?? undefined },
    });
    await audit({ entityType: "Payment", entityId: p.id, action: "RECONCILED", summary: "Reconciled with Stripe — checkout paid" });
    // Place an open-spots recruit the missed webhook would have placed (idempotent).
    await placeTeamRecruitForPayment(p.id).catch(() => {});
    return { updated: true, nowPaid: true, recoveredCents: p.amountCents, note: "checkout paid" };
  }

  // ---- Fallback: a stored payment intent that succeeded ----
  if (!session && p.stripePaymentIntentId && p.status !== "PAID") {
    const pi = await client.paymentIntents.retrieve(p.stripePaymentIntentId);
    if (pi.status === "succeeded") {
      await prisma.payment.update({
        where: { id: p.id },
        data: { status: "PAID", paidAt: p.paidAt ?? paidAtFromUnix(pi.created) ?? new Date() },
      });
      await audit({ entityType: "Payment", entityId: p.id, action: "RECONCILED", summary: "Reconciled with Stripe — payment intent succeeded" });
      // Place an open-spots recruit the missed webhook would have placed (idempotent).
      await placeTeamRecruitForPayment(p.id).catch(() => {});
      return { updated: true, nowPaid: true, recoveredCents: p.amountCents, note: "payment intent succeeded" };
    }
  }

  return { updated: false, nowPaid: false, recoveredCents: 0, note: "no change (Stripe not paid)" };
}

// The season's COLLECTION START — the instant from which Stripe charges count as
// this season's revenue. The Stripe account holds years of unrelated PURE
// charges, so every "Collected" figure is scoped to this line. Single source of
// truth for the Payments page AND Ask Brett, so both always agree. Start line:
// Aug 26, 2026 (Phoenix); overridable via the PAYMENTS_SINCE env var.
const PAYMENTS_SINCE_DEFAULT = "2026-08-26T00:00:00-07:00";
export function paymentsSince(): { unix: number; date: Date } {
  const env = process.env.PAYMENTS_SINCE ? new Date(process.env.PAYMENTS_SINCE) : null;
  const date = env && !isNaN(env.getTime()) ? env : new Date(PAYMENTS_SINCE_DEFAULT);
  return { unix: Math.floor(date.getTime() / 1000), date };
}

/**
 * The authoritative "collected" figure: the actual sum of succeeded Stripe
 * charges (net of refunds), straight from Stripe — so Collected always equals
 * what really cleared, regardless of how the app books fees vs apparel vs
 * installments. Split into one-time vs installment (invoice) charges so the tile
 * can show a breakdown that still reconciles to the total. Returns null if
 * Stripe isn't configured or the call fails (caller falls back to app records).
 */
export async function stripeCollectedBreakdown(sinceUnix?: number): Promise<{ totalCents: number; oneTimeCents: number; installmentCents: number; count: number } | null> {
  if (!isStripeConfigured()) return null;
  const client = stripe();
  let total = 0, oneTime = 0, installment = 0, count = 0;
  let startingAfter: string | undefined;
  for (let page = 0; page < 20; page++) {
    const batch: Stripe.Response<Stripe.ApiList<Stripe.Charge>> = await client.charges.list({
      limit: 100,
      // Scope to the season's collection window — the Stripe account holds years
      // of unrelated charges, so an all-time sum is meaningless.
      ...(sinceUnix ? { created: { gte: sinceUnix } } : {}),
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const c of batch.data) {
      if (c.status !== "succeeded" || !c.paid) continue;
      const net = c.amount - c.amount_refunded;
      total += net;
      count++;
      if (c.invoice) installment += net; else oneTime += net;
    }
    if (!batch.has_more || batch.data.length === 0) break;
    startingAfter = batch.data[batch.data.length - 1]?.id;
  }
  return { totalCents: total, oneTimeCents: oneTime, installmentCents: installment, count };
}

/**
 * Every succeeded Stripe charge since `sinceUnix`, with its created time and NET
 * amount (amount − refunded). Same source and rules as stripeCollectedBreakdown,
 * but per-charge so callers can bucket collected revenue by an arbitrary day,
 * month, or date range — and always agree with the "Collected" figure. Returns
 * null if Stripe isn't configured (callers fall back to app records).
 */
export async function stripeChargesSince(sinceUnix?: number): Promise<{ created: number; netCents: number; invoice: boolean }[] | null> {
  if (!isStripeConfigured()) return null;
  const client = stripe();
  const out: { created: number; netCents: number; invoice: boolean }[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < 40; page++) {
    const batch: Stripe.Response<Stripe.ApiList<Stripe.Charge>> = await client.charges.list({
      limit: 100,
      ...(sinceUnix ? { created: { gte: sinceUnix } } : {}),
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const c of batch.data) {
      if (c.status !== "succeeded" || !c.paid) continue;
      out.push({ created: c.created, netCents: c.amount - c.amount_refunded, invoice: !!c.invoice });
    }
    if (!batch.has_more || batch.data.length === 0) break;
    startingAfter = batch.data[batch.data.length - 1]?.id;
  }
  return out;
}

/**
 * Remove rows the CSV reconciler CREATED (its early versions recorded a full
 * charge — fee + apparel — as a new fee, which double-counts against a fee the
 * webhook already recorded). Those rows are identifiable: they carry the Stripe
 * CHARGE id (ch_/py_) in stripePaymentIntentId and have NO checkout session or
 * subscription — real app fee payments always have a checkout session (cs_).
 * This never touches webhook-recorded fees or installment plans.
 */
export async function undoCsvImport(): Promise<{ removed: number; removedCents: number }> {
  const rows = await prisma.payment.findMany({
    where: {
      direction: "IN",
      method: "STRIPE",
      status: "PAID",
      installmentPlan: false,
      stripeCheckoutId: null,
      stripeSubscriptionId: null,
      OR: [{ stripePaymentIntentId: { startsWith: "ch_" } }, { stripePaymentIntentId: { startsWith: "py_" } }],
    },
    select: { id: true, amountCents: true },
  });
  const removedCents = rows.reduce((s, r) => s + r.amountCents, 0);
  if (rows.length) await prisma.payment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  await audit({
    entityType: "Payment", entityId: "csv-reconcile", action: "CSV_IMPORT_REVERTED",
    summary: `Removed ${rows.length} CSV-created charge rows ($${(removedCents / 100).toFixed(2)})`,
  });
  return { removed: rows.length, removedCents };
}

/**
 * The OUTSIDE-IN pass. The inside-out reconcile above can only fix rows we
 * already have; it is blind to a Stripe charge that never created a row here
 * (paid via a Stripe Payment Link or dashboard invoice, or charged during a
 * window when our webhook pointed at the wrong domain). This walks Stripe's
 * charges directly and, for each successful one:
 *   • matches it to a local Payment (by the paymentId we stamp on the intent,
 *     or by a stored intent id) and marks that row PAID if it wasn't, else
 *   • imports it as a new PAID row so it still counts toward Collected.
 *
 * Idempotent: a charge already represented by any local row with that intent id
 * is skipped, so re-runs never double-count. Attribution is best-effort — we
 * match the payer to a Person by email when we can.
 */
async function reconcileFromStripe(res: ReconcileResult, sinceUnix: number, floorUnix: number, activeSeasonId: string | null): Promise<void> {
  const client = stripe();
  const PAGE_CAP = 25; // ≤ 2,500 charges per run — a hard stop against runaways.
  // Reading line items is 1–3 extra Stripe calls per unmatched charge, so cap it
  // per run to keep reconcile well under its time budget. The unmatched charges
  // are few relative to the total, so this comfortably covers a season.
  const nameLookups = { n: 0 };
  const NAME_LOOKUP_CAP = 400;

  let startingAfter: string | undefined;
  for (let page = 0; page < PAGE_CAP; page++) {
    const batch: Stripe.Response<Stripe.ApiList<Stripe.Charge>> = await client.charges.list({
      created: { gte: sinceUnix },
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
      expand: ["data.payment_intent"],
    });

    for (const charge of batch.data) {
      res.chargesScanned++;
      // Only real money in: a succeeded, captured charge.
      if (charge.status !== "succeeded" || !charge.paid) continue;
      // Skip $0 charges — Stripe records a succeeded, paid $0.00 charge for card
      // verifications / setup authorizations (saving a card, starting a
      // subscription). They carry no revenue and often no email, so importing
      // them just litters the triage list with empty rows.
      if (charge.amount <= 0) continue;
      res.chargesScannedCents += charge.amount;

      try {
        const pi = (typeof charge.payment_intent === "object" ? charge.payment_intent : null) as Stripe.PaymentIntent | null;
        const piId = pi?.id ?? (typeof charge.payment_intent === "string" ? charge.payment_intent : null);
        const hintedPaymentId =
          (charge.metadata?.paymentId as string | undefined) ?? (pi?.metadata?.paymentId as string | undefined) ?? null;

        // ---- Try to match an existing local row ----
        let matched = hintedPaymentId
          ? await prisma.payment.findUnique({ where: { id: hintedPaymentId } })
          : null;
        // Match a stored Stripe id — the PaymentIntent id, or the charge id that
        // the CSV reconciler stores for dedup across the two tools.
        const stripeIds = [piId, charge.id].filter(Boolean) as string[];
        if (!matched && stripeIds.length) {
          matched = await prisma.payment.findFirst({ where: { stripePaymentIntentId: { in: stripeIds } } });
        }
        // Subscription/installment charges: match the plan's fee row and advance
        // it right here. This is what fixes a 3-payment plan whose fee row lost
        // its Stripe link (a split/re-request replaced it, or the webhook never
        // fired) — the inside-out pass can't see it because the row carries no
        // Stripe id, so we reconnect it by the paymentId we stamped on the
        // subscription at checkout, count its paid invoices, and stamp the sub id
        // back on so future installments record automatically.
        if (!matched && charge.invoice) {
          try {
            const inv = await client.invoices.retrieve(typeof charge.invoice === "string" ? charge.invoice : charge.invoice.id);
            const sub = typeof inv.subscription === "string" ? inv.subscription : inv.subscription?.id ?? null;
            if (sub) {
              let planRow = await prisma.payment.findFirst({ where: { stripeSubscriptionId: sub } });
              if (!planRow) {
                const s = await client.subscriptions.retrieve(sub);
                const pid = (s.metadata as Record<string, string> | undefined)?.paymentId;
                if (pid) planRow = await prisma.payment.findUnique({ where: { id: pid } });
              }
              if (planRow && planRow.direction === "IN") {
                const invs = await client.invoices.list({ subscription: sub, limit: 100 });
                const paidCount = invs.data.filter((i) => i.status === "paid").length;
                const total = planRow.installmentsTotal ?? 3;
                const isDone = total > 0 && paidCount >= total;
                const changed =
                  !planRow.installmentPlan ||
                  planRow.installmentsPaid !== paidCount ||
                  planRow.stripeSubscriptionId !== sub ||
                  (isDone && planRow.status !== "PAID");
                if (changed) {
                  const lastPaidAt = paidAtFromUnix(invs.data.filter((i) => i.status === "paid").pop()?.status_transitions?.paid_at ?? null);
                  await prisma.payment.update({
                    where: { id: planRow.id },
                    data: {
                      installmentPlan: true,
                      installmentsTotal: total,
                      installmentsPaid: paidCount,
                      stripeSubscriptionId: sub,
                      ...(isDone ? { status: "PAID", paidAt: planRow.paidAt ?? lastPaidAt ?? new Date() } : { status: "PENDING" }),
                    },
                  });
                  await audit({ entityType: "Payment", entityId: planRow.id, action: "RECONCILED", summary: `Reconciled subscription (outside-in) — installments ${paidCount}/${total}${isDone ? " (paid in full)" : ""}` });
                  res.updated++;
                  if (isDone && planRow.status !== "PAID") { res.nowPaid++; res.recoveredCents += planRow.amountCents; }
                  res.details.push({ paymentId: planRow.id, note: `subscription ${paidCount}/${total}`, amountCents: planRow.amountCents, nowPaid: isDone });
                }
                res.alreadyRecorded++;
                res.alreadyRecordedCents += charge.amount;
                continue; // subscription charge fully handled
              }
            }
          } catch { /* fall through to import */ }
        }
        // Payment-Link / dashboard-invoice charges carry no app metadata, so the
        // fee request they paid can't be found by id. Fall back to payer email +
        // exact amount: if EXACTLY ONE outstanding request for that person has
        // that exact amount, this charge paid it. The single-candidate rule keeps
        // us from ever guessing wrong between two similar requests.
        if (!matched) {
          const email = charge.billing_details?.email ?? charge.receipt_email ?? pi?.receipt_email ?? null;
          if (email) {
            // Match by payer email (player's OR guardian's) + amount, where the
            // amount may be the fee alone or fee + apparel + tax combined.
            const feeId = await matchFeeByEmailAndAmount(email, charge.amount);
            if (feeId) matched = await prisma.payment.findUnique({ where: { id: feeId } });
          }
        }

        // ---- Line-item "items" name match (the real fix for JotForm / Payment
        // Element charges) ----
        // These carry no app paymentId and the payer is often the parent, so id
        // and email both miss — but the charge's line items name the PLAYER
        // ("… season fee — Emma Williams"). Read them from Stripe and apply to
        // that player's outstanding fee: a one-time charge marks it paid; a
        // subscription installment (has an invoice) records paying-by-plan.
        if (!matched && nameLookups.n < NAME_LOOKUP_CAP) {
          nameLookups.n++;
          const itemText = await lineItemTextForCharge(client, charge, piId);
          const name = playerNameFromText(itemText);
          if (name) {
            const hit = await matchFeeByPlayerName(name);
            if (hit) {
              const fee = await prisma.payment.findUnique({ where: { id: hit.feeId } });
              if (fee && fee.direction === "IN" && fee.status !== "PAID") {
                if (charge.invoice) {
                  const total = fee.installmentsTotal ?? 3;
                  await prisma.payment.update({
                    where: { id: fee.id },
                    data: { installmentPlan: true, installmentsTotal: total, installmentsPaid: Math.max(1, fee.installmentsPaid ?? 0), status: "PENDING", method: "STRIPE", stripePaymentIntentId: piId ?? fee.stripePaymentIntentId },
                  });
                  await audit({ entityType: "Payment", entityId: fee.id, action: "SCHEDULED", summary: `Matched by Stripe items — ${name} (subscription installment)` });
                  res.updated++; res.matchedByName++;
                  res.details.push({ paymentId: fee.id, note: `matched by items: ${name} (plan)`, amountCents: fee.amountCents, nowPaid: false });
                } else {
                  await prisma.payment.update({
                    where: { id: fee.id },
                    data: { status: "PAID", paidAt: fee.paidAt ?? paidAtFromUnix(charge.created) ?? new Date(), method: "STRIPE", stripePaymentIntentId: piId ?? fee.stripePaymentIntentId },
                  });
                  await audit({ entityType: "Payment", entityId: fee.id, action: "RECONCILED", summary: `Matched by Stripe items — ${name} (paid in full)` });
                  res.updated++; res.nowPaid++; res.matchedByName++; res.recoveredCents += fee.amountCents;
                  res.details.push({ paymentId: fee.id, note: `matched by items: ${name}`, amountCents: fee.amountCents, nowPaid: true });
                }
              }
              res.alreadyRecorded++;
              res.alreadyRecordedCents += charge.amount;
              continue; // this charge belongs to a real player fee — handled
            }
          }
        }

        if (matched) {
          if (matched.direction !== "IN") continue; // never touch payouts/refunds
          // Ensure the intent id is stored for future refund reconciliation — but
          // not on installment plans, which track a subscription across many
          // intents (overwriting would confuse the refund pass).
          const needsPi = !!piId && !matched.installmentPlan && matched.stripePaymentIntentId !== piId;
          // A one-time row Stripe says is paid but we don't: record it. Leave
          // installment plans to the inside-out pass (it counts invoices).
          const shouldPay = matched.status !== "PAID" && !matched.installmentPlan;
          if (shouldPay || needsPi) {
            await prisma.payment.update({
              where: { id: matched.id },
              data: {
                ...(shouldPay ? { status: "PAID", paidAt: matched.paidAt ?? paidAtFromUnix(charge.created) ?? new Date() } : {}),
                ...(needsPi ? { stripePaymentIntentId: piId! } : {}),
              },
            });
            if (shouldPay) {
              await audit({ entityType: "Payment", entityId: matched.id, action: "RECONCILED", summary: "Reconciled with Stripe — charge found (outside-in)" });
              res.updated++;
              res.nowPaid++;
              res.recoveredCents += matched.amountCents;
              res.details.push({ paymentId: matched.id, note: "charge found in Stripe", amountCents: matched.amountCents, nowPaid: true });
            }
          }
          if (matched.status === "PAID" || matched.installmentPlan) {
            res.alreadyRecorded++;
            res.alreadyRecordedCents += charge.amount;
          }
          continue;
        }

        // ---- No local row at all: import the charge as a PAID record ----
        // Floor guard: NEVER import a charge dated before the import floor. This
        // is what keeps the historical backlog (already in the books from the old
        // system) out — only today-and-forward orphans are imported. Count it so
        // the report can show how much historical Stripe money is unaccounted.
        if (charge.created < floorUnix) {
          res.unmatchedBeforeFloor++;
          res.unmatchedBeforeFloorCents += charge.amount;
          continue;
        }
        // Idempotency guard: never import a charge we already hold — by its
        // PaymentIntent id or its charge id (the CSV reconciler stores the latter).
        if (stripeIds.length) {
          const existing = await prisma.payment.findFirst({ where: { stripePaymentIntentId: { in: stripeIds } }, select: { id: true } });
          if (existing) { res.alreadyRecorded++; res.alreadyRecordedCents += charge.amount; continue; }
        }

        const email =
          charge.billing_details?.email ??
          charge.receipt_email ??
          (pi?.receipt_email ?? null);
        const person = email
          ? await prisma.person.findFirst({
              where: {
                OR: [
                  { email: { equals: email, mode: "insensitive" } },
                  { email2: { equals: email, mode: "insensitive" } },
                  { email3: { equals: email, mode: "insensitive" } },
                ],
              },
              select: { id: true },
            })
          : null;

        // Capture the richer line-item text (product/price names) — not just the
        // often-empty charge.description — so the "needs filing" UI can
        // auto-categorize (e.g. an "ACP entry" Payment Link). Falls back cleanly.
        const itemText = (await lineItemTextForCharge(client, charge, piId).catch(() => "")) || charge.description || "Imported from Stripe";
        const created = await prisma.payment.create({
          data: {
            direction: "IN",
            method: "STRIPE",
            status: "PAID",
            // Tag imports distinctly so they surface for triage on Payments
            // (attach to a family / set the real category). A category stamped on
            // the charge in Stripe still wins.
            category: (charge.metadata?.category as string | undefined) ?? "STRIPE_IMPORT",
            amountCents: charge.amount,
            partyId: person?.id ?? null,
            seasonId: activeSeasonId,
            stripePaymentIntentId: piId ?? undefined,
            description: itemText + (person ? "" : email ? ` · ${email}` : ""),
            // Keep the payer's Stripe identity even when we can't match a person,
            // so the row still shows who paid and can be applied to a player.
            stripePayerName: charge.billing_details?.name ?? null,
            stripePayerEmail: email ?? null,
            paidAt: paidAtFromUnix(charge.created) ?? new Date(),
          },
        });
        await audit({ entityType: "Payment", entityId: created.id, action: "IMPORTED", summary: `Imported paid charge from Stripe — ${(charge.amount / 100).toFixed(2)}${email ? ` (${email})` : ""}${person ? "" : " · unattributed"}` });
        // Feed the payer into Zoho — a main-site (Replit) registration reaches our
        // mailing list only here. Best-effort; dormant until Zoho is configured.
        await syncStripePayerToZoho({ email, name: charge.billing_details?.name ?? null, phone: charge.billing_details?.phone ?? null, personId: person?.id ?? null });
        res.imported++;
        res.importedCents += charge.amount;
        if (!person) res.importedUnattributed++;
        res.details.push({ paymentId: created.id, note: person ? "imported from Stripe" : "imported (no matching person)", amountCents: charge.amount, nowPaid: true });
      } catch (e) {
        noteError(res, e);
        console.error(`outside-in reconcile failed for charge ${charge.id}`, e);
      }
    }

    if (!batch.has_more || batch.data.length === 0) break;
    startingAfter = batch.data[batch.data.length - 1]?.id;
  }
}

/**
 * Reconcile every inbound Stripe payment that isn't already recorded as PAID.
 * Returns a summary of what changed. Safe to run repeatedly.
 */
export async function reconcileStripePayments(opts?: { sinceDays?: number; limit?: number }): Promise<ReconcileResult> {
  const res: ReconcileResult = {
    scanned: 0, updated: 0, nowPaid: 0, recoveredCents: 0, refundsRecorded: 0, refundedCents: 0,
    imported: 0, importedCents: 0, chargesScanned: 0, chargesScannedCents: 0,
    alreadyRecorded: 0, alreadyRecordedCents: 0, unmatchedBeforeFloor: 0, unmatchedBeforeFloorCents: 0,
    importedUnattributed: 0, matchedByName: 0, errors: 0, details: [],
  };
  if (!isStripeConfigured()) return res;

  // TWO windows, deliberately different:
  //  • MATCHING window (long, e.g. a year): used to reconcile EXISTING request
  //    rows against Stripe and mark them PAID. This is always safe — it only
  //    corrects the status of a row we already have, it never creates money —
  //    so it must reach back over the whole season, or paid fees stay stuck in
  //    "Requested/Pending" and Collected reads low.
  //  • IMPORT floor (today): governs ONLY the creation of brand-new rows for
  //    orphan charges, so the historical backlog is never re-imported (which
  //    is what previously inflated revenue).
  const nowUnix = Math.floor(Date.now() / 1000);
  const matchSinceUnix = nowUnix - (opts?.sinceDays ?? 365) * 86400;
  const since = new Date(matchSinceUnix * 1000);
  const candidates = (await prisma.payment.findMany({
    where: {
      direction: "IN",
      method: "STRIPE",
      status: { in: ["REQUESTED", "PENDING", "FAILED"] },
      createdAt: { gte: since },
      OR: [
        { stripeCheckoutId: { not: null } },
        { stripeSubscriptionId: { not: null } },
        { stripePaymentIntentId: { not: null } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: opts?.limit ?? 1000,
    select: {
      id: true, amountCents: true, status: true, paidAt: true,
      installmentPlan: true, installmentsPaid: true, installmentsTotal: true,
      stripeCheckoutId: true, stripePaymentIntentId: true, stripeSubscriptionId: true,
    },
  })) as PaymentRow[];

  for (const p of candidates) {
    res.scanned++;
    try {
      const r = await reconcileOne(p);
      if (r.updated) {
        res.updated++;
        if (r.nowPaid) res.nowPaid++;
        res.recoveredCents += r.recoveredCents;
        res.details.push({ paymentId: p.id, note: r.note, amountCents: p.amountCents, nowPaid: r.nowPaid });
      }
    } catch (e) {
      noteError(res, e);
      console.error(`reconcile failed for payment ${p.id}`, e);
    }
  }

  // Outside-in pass: walk Stripe's own charge list and record anything that
  // never made it into our books (external Payment Links, dashboard invoices,
  // or charges taken while the webhook was mis-pointed). This is what catches
  // "Stripe shows more transactions than the app does".
  const activeSeason =
    (await prisma.season.findFirst({ where: { active: true, program: "PURE_ACADEMY" }, select: { id: true } })) ??
    (await prisma.season.findFirst({ where: { active: true }, select: { id: true } })) ??
    (await prisma.season.findFirst({ orderBy: { startDate: "desc" }, select: { id: true } }));
  try {
    await reconcileFromStripe(res, matchSinceUnix, IMPORT_FLOOR_UNIX, activeSeason?.id ?? null);
  } catch (e) {
    noteError(res, e);
    console.error("outside-in reconcile pass failed", e);
  }

  // Second pass: catch refunds issued directly in Stripe (no app record). Look at
  // PAID inbound charges and book any refund we haven't recorded yet.
  const paidCharges = await prisma.payment.findMany({
    where: {
      direction: "IN",
      method: "STRIPE",
      status: "PAID",
      createdAt: { gte: since },
      stripePaymentIntentId: { not: null },
    },
    orderBy: { createdAt: "desc" },
    take: opts?.limit ?? 1000,
    select: { id: true, partyId: true, seasonId: true, amountCents: true, status: true, description: true, stripePaymentIntentId: true },
  });
  for (const p of paidCharges) {
    try {
      // Only PaymentIntent ids can be retrieved as PIs. CSV-reconciled rows store
      // a charge id (ch_/py_) here for dedup — the API-based refund check doesn't
      // apply to them, so skip rather than error.
      if (!p.stripePaymentIntentId!.startsWith("pi_")) continue;
      const pi = await stripe().paymentIntents.retrieve(p.stripePaymentIntentId!, { expand: ["latest_charge"] });
      const charge = pi.latest_charge as { id: string; amount: number; amount_refunded: number } | null;
      if (charge && charge.amount_refunded > 0) {
        const r = await syncRefundsForCharge(
          { id: p.id, partyId: p.partyId, seasonId: p.seasonId, amountCents: p.amountCents, status: p.status, description: p.description },
          charge.id, charge.amount, charge.amount_refunded,
        );
        if (r.created > 0) {
          res.refundsRecorded += r.created;
          res.refundedCents += r.createdCents;
        }
      }
    } catch (e) {
      noteError(res, e);
      console.error(`refund reconcile failed for payment ${p.id}`, e);
    }
  }

  // Final sweep: place any open-spots recruit who paid but was never placed on
  // their team (e.g. a missed payment webhook left them at "submitted").
  try {
    await placePaidUnplacedRecruits();
  } catch (e) {
    noteError(res, e);
    console.error("place-paid-unplaced sweep failed", e);
  }

  return res;
}

// ---------------------------------------------------------------------------
// Subscription charge schedules (for the P&L forecast)
// ---------------------------------------------------------------------------
// The P&L forecast projects each active payment plan's remaining installments
// onto the months they'll actually be charged. Rather than guess the dates from
// our own createdAt (+30/+60 days), read the REAL schedule from Stripe: the
// subscription's next charge (current_period_end) and its billing interval, so
// a plan charged on the 5th every month lands on the 5th in each future month.
//
// One paginated list call covers every subscription (no per-plan retrieve), and
// the result is cached briefly so a single page render (which computes the
// forecast a few times) hits Stripe once.

export type SubSchedule = { next: Date; interval: string; intervalCount: number };

let _subSchedCache: { at: number; map: Map<string, SubSchedule> } | null = null;

/**
 * Every still-charging Stripe subscription's next charge date + billing interval,
 * keyed by subscription id. Cancelled/incomplete subs are omitted (they won't
 * charge again). Empty when Stripe isn't configured. Cached for 60s.
 */
export async function activeSubscriptionSchedules(opts?: { force?: boolean }): Promise<Map<string, SubSchedule>> {
  if (!isStripeConfigured()) return new Map();
  const now = Date.now();
  if (!opts?.force && _subSchedCache && now - _subSchedCache.at < 60_000) return _subSchedCache.map;

  const client = stripe();
  const map = new Map<string, SubSchedule>();
  // Subscriptions that will still generate a charge: active, past-due (retrying),
  // trialing, or unpaid. Cancelled/incomplete never charge again, so skip them.
  const CHARGING = new Set(["active", "past_due", "trialing", "unpaid"]);
  try {
    for await (const sub of client.subscriptions.list({ status: "all", limit: 100 })) {
      const s = sub as unknown as {
        id: string;
        status: string;
        current_period_end?: number | null;
        items?: { data?: Array<{ price?: { recurring?: { interval?: string; interval_count?: number } } }> };
      };
      if (!CHARGING.has(s.status)) continue;
      if (!s.current_period_end) continue;
      const rec = s.items?.data?.[0]?.price?.recurring;
      map.set(s.id, {
        next: new Date(s.current_period_end * 1000),
        interval: rec?.interval ?? "month",
        intervalCount: rec?.interval_count ?? 1,
      });
    }
  } catch (e) {
    console.error("activeSubscriptionSchedules failed", e);
    // On failure return whatever we cached before (may be empty) — the forecast
    // falls back to the createdAt-based estimate for anything not in the map.
    return _subSchedCache?.map ?? map;
  }
  _subSchedCache = { at: now, map };
  return map;
}

/** Add N billing intervals to a date (month is the common plan cadence). */
export function addBillingIntervals(from: Date, n: number, interval: string, intervalCount: number): Date {
  const d = new Date(from);
  const step = intervalCount * n;
  switch (interval) {
    case "day": d.setUTCDate(d.getUTCDate() + step); break;
    case "week": d.setUTCDate(d.getUTCDate() + step * 7); break;
    case "year": d.setUTCFullYear(d.getUTCFullYear() + step); break;
    case "month":
    default: d.setUTCMonth(d.getUTCMonth() + step); break;
  }
  return d;
}

// A subscription is unmistakably one of ours if its description carries our
// old season-fee wording. The very first plans were created before we stamped
// `metadata.paymentId`, so they can't be matched by metadata — but their
// description still says "Reserves a place on a team" / "not a session count",
// phrases that only ever appeared in PURE's fee copy. Matching on those lets us
// fix those stragglers without ever touching an unrelated subscription.
const OLD_FEE_WORDING = /Reserves a place on a team|not a session count|season-fee payments/i;

/**
 * Bring EXISTING 3-payment-plan subscriptions in line with the current fee copy.
 * A subscription's description is fixed at sign-up, so plans created before the
 * wording changed still show the old "reserves a place" text on their remaining
 * charges (and on Stripe's receipts / merchant notifications). This updates every
 * still-charging season-fee subscription's description to the current wording, so
 * the 2nd/3rd charges read correctly. We match our plans either by the paymentId
 * we stamp in metadata OR — for the oldest plans created before that stamp — by
 * their tell-tale old fee wording, so no PURE plan is missed. Idempotent.
 */
export async function updateSubscriptionDescriptions(): Promise<{
  scanned: number;
  updated: number;
  alreadyOk: number;
  failed: number;
  firstError?: string;
  sample?: string;
  productSample?: string;
}> {
  if (!isStripeConfigured()) return { scanned: 0, updated: 0, alreadyOk: 0, failed: 0, firstError: "Stripe not configured" };
  const client = stripe();
  const CHARGING = new Set(["active", "past_due", "trialing", "unpaid"]);
  let scanned = 0, updated = 0, alreadyOk = 0, failed = 0;
  let firstError: string | undefined;
  let sample: string | undefined;
  let productSample: string | undefined;
  try {
    for await (const sub of client.subscriptions.list({ status: "all", limit: 100, expand: ["data.items.data.price.product"] })) {
      const s = sub as unknown as {
        id: string;
        status: string;
        description?: string | null;
        metadata?: Record<string, string> | null;
        items?: { data?: Array<{ price?: { product?: string | { name?: string | null } | null } | null }> } | null;
      };
      if (!CHARGING.has(s.status)) continue;
      // Ours by the paymentId we stamp, or — for the oldest plans that predate
      // that stamp — by our unmistakable old fee wording. Never touch anything
      // that is neither.
      const isOurs = !!s.metadata?.paymentId || OLD_FEE_WORDING.test(s.description ?? "");
      if (!isOurs) continue;
      scanned++;
      // Capture the first plan's current description so we can see WHERE the shown
      // text lives if nothing appears to need changing.
      if (sample === undefined) sample = (s.description ?? "(none)").slice(0, 120);
      // Also surface the charge LABEL (the price's product name) Stripe renders on
      // the "payment received" email + receipt — read-only. These are auto-created
      // products Stripe only lets us edit metadata on, and they already carry a
      // clean, personalized season-fee label (player + team + 3-payment plan), so
      // there's nothing to rewrite there.
      if (productSample === undefined) {
        const prod = s.items?.data?.[0]?.price?.product;
        if (prod && typeof prod !== "string" && prod.name) productSample = prod.name.slice(0, 120);
      }

      // Each season has its own interval and make-up policy; plans with no payment
      // stamp are all Fall 2026.
      const pay = s.metadata?.paymentId
        ? await prisma.payment.findUnique({ where: { id: s.metadata.paymentId }, select: { season: { select: { installmentDays: true, practiceMakeups: true } } } })
        : null;
      const wording = seasonSubscriptionDescription(pay?.season?.installmentDays ?? 30, !!pay?.season?.practiceMakeups);
      if ((s.description ?? "") === wording) {
        alreadyOk++;
        continue;
      }
      try {
        await client.subscriptions.update(s.id, { description: wording });
        updated++;
      } catch (e) {
        failed++;
        if (!firstError) firstError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
        console.error("subscription description update failed", s.id, e);
      }
    }
  } catch (e) {
    if (!firstError) firstError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    console.error("updateSubscriptionDescriptions failed", e);
  }
  return { scanned, updated, alreadyOk, failed, firstError, sample, productSample };
}
