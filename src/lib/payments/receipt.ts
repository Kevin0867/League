import "server-only";
import { prisma } from "@/lib/db";
import { appUrl } from "@/lib/stripe";
import { cancelledPracticeNote } from "@/lib/payments/feeCopy";
import { formatCents } from "@/lib/money";
import { sendEmail, sendSms } from "@/lib/notify";
import { coveredIds } from "@/lib/payments/familyFee";
import { garmentLabel as apparelGarmentLabel, sizeLabel as apparelSizeLabel, apparelTaxCents } from "@/lib/domain/apparel";

// Shared payment-confirmation content for the thank-you page and the emailed
// receipt, so the two never drift. Support contact and the second logo are
// configurable; set SUPPORT_EMAIL in the environment to override the default.

export const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "team@purepickleball.com";
export const SUPPORT_PHONE = process.env.SUPPORT_PHONE || "";

// SUPPORT_EMAIL may be configured as a bare address or as a display-name form
// like `PURE Academy <team@purepickleball.com>`. A display name inside a
// `mailto:` makes mail clients show a reversed "Last First" recipient (e.g.
// "Academy PURE"), and the `<addr>` also gets swallowed as an HTML tag in the
// visible text. So always extract the bare address for both the href and label.
export function emailAddressOf(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
}
export const SUPPORT_ADDRESS = emailAddressOf(SUPPORT_EMAIL);
export const ACADEMY_LOGO = "/brand/pure-academy-navy.png";
export const PADEL_LOGO = "/brand/pure-pickleball-padel.png";

export const INSTALLMENT_COUNT = 3;
export const INSTALLMENT_INTERVAL_DAYS = 30;

/** "30 and 60 days later" / "14 and 28 days later". */
export const laterChargesText = (days: number): string => `${days} and ${days * 2} days later`;

/** Days between a season's payment-plan charges. */
export async function installmentDaysFor(seasonId: string | null | undefined): Promise<number> {
  if (!seasonId) return INSTALLMENT_INTERVAL_DAYS;
  const s = await prisma.season.findUnique({ where: { id: seasonId }, select: { installmentDays: true } });
  return s?.installmentDays ?? INSTALLMENT_INTERVAL_DAYS;
}

/** A plan's charge dates: from the day its first payment was taken (older plans
 *  didn't record that, so they count from the invoice), at the season's interval. */
export function planChargeDates(p: { installmentStartedAt?: Date | null; createdAt: Date }, days: number): Date[] {
  return installmentChargeDates(p.installmentStartedAt ?? p.createdAt, days);
}

/** The three installment charge dates: the 1st on `start`, then every `days`. */
export function installmentChargeDates(start: Date, days: number = INSTALLMENT_INTERVAL_DAYS): Date[] {
  return Array.from({ length: INSTALLMENT_COUNT }, (_, i) => {
    const d = new Date(start);
    d.setDate(d.getDate() + i * days);
    return d;
  });
}

/** Split a total into N equal installments; the first absorbs any remainder. */
export function splitInstallments(totalCents: number, n = INSTALLMENT_COUNT): number[] {
  const base = Math.floor(totalCents / n);
  const parts = Array(n).fill(base);
  parts[0] += totalCents - base * n;
  return parts;
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

export type ReceiptItem = { division: string; program: string };
export type Receipt = {
  name: string;
  email: string | null;
  items: ReceiptItem[];
  seasonName: string;
  amountCents: number;
  plan: "UPFRONT" | "INSTALLMENTS_3";
  paidNow: boolean;
  installments: { amountCents: number; date: string }[];
  installmentDays: number;
  apparel: { label: string; qty: number; amountCents: number }[];
  apparelTotalCents: number;
  /** Sales tax on apparel only (0 when no apparel). */
  apparelTaxCents: number;
  supportEmail: string;
  supportPhone: string;
};

/** Load the confirmation summary for a payment (person, what they signed up for, totals). */
export async function loadReceipt(paymentId: string): Promise<Receipt | null> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { party: true, season: true },
  });
  if (!payment) return null;

  // A consolidated family invoice covers several players; list every enrollment
  // it pays for. Legacy single-player payments cover just their partyId.
  const covered = coveredIds(payment);
  const registrations = covered.length
    ? await prisma.registration.findMany({
        where: {
          personId: { in: covered },
          ...(payment.seasonId ? { seasonId: payment.seasonId } : {}),
        },
        include: { division: true, season: true, person: true },
        orderBy: { createdAt: "asc" },
      })
    : [];

  const multi = new Set(registrations.map((r) => r.personId)).size > 1;
  const items: ReceiptItem[] = registrations.map((r) => ({
    division: multi ? `${r.person.firstName} — ${r.division?.name ?? "Academy"}` : (r.division?.name ?? "Academy"),
    program: r.season?.program === "ACP" ? "Arizona Club Pickleball" : "PURE Academy",
  }));

  // Team apparel bought with this payment (empty for non-fee payments).
  const apparelRows = await prisma.apparelOrderItem.findMany({ where: { paymentId: payment.id }, orderBy: { createdAt: "asc" } });
  const apparel = apparelRows.map((a) => ({
    label: `${a.quantity} × ${apparelGarmentLabel(a.garment)} — ${apparelSizeLabel(a.size)}`,
    qty: a.quantity,
    amountCents: a.unitPriceCents * a.quantity,
  }));
  const apparelTotalCents = apparel.reduce((s, a) => s + a.amountCents, 0);
  const apparelTaxTotalCents = apparelTaxCents(apparelTotalCents, payment.season?.apparelTaxBps);

  const plan = payment.installmentPlan ? "INSTALLMENTS_3" : "UPFRONT";
  const installmentDays = payment.season?.installmentDays ?? INSTALLMENT_INTERVAL_DAYS;
  const chargeDates = planChargeDates(payment, installmentDays);
  const installments =
    plan === "INSTALLMENTS_3"
      ? splitInstallments(payment.amountCents).map((amountCents, i) => ({
          amountCents,
          date: fmtDate(chargeDates[i]),
        }))
      : [];

  return {
    name: payment.party ? `${payment.party.firstName} ${payment.party.lastName}` : "there",
    email: payment.party?.email ?? null,
    items,
    seasonName: payment.season?.name ?? "PURE Academy",
    amountCents: payment.amountCents,
    plan,
    paidNow: plan === "UPFRONT",
    installments,
    installmentDays,
    apparel,
    apparelTotalCents,
    apparelTaxCents: apparelTaxTotalCents,
    supportEmail: SUPPORT_ADDRESS,
    supportPhone: SUPPORT_PHONE,
  };
}

/** Branded HTML email body for the payment/enrollment confirmation. */
export function receiptEmailHtml(r: Receipt): string {
  const base = appUrl();
  const rows = r.items
    .map(
      (it) =>
        `<tr><td style="padding:6px 0;color:#0f172a;font-weight:600">${it.division}</td>` +
        `<td style="padding:6px 0;color:#64748b;text-align:right">${it.program}</td></tr>`
    )
    .join("");

  const money =
    r.plan === "UPFRONT"
      ? `<p style="margin:0;font-size:15px;color:#0f172a"><strong>Paid in full: ${formatCents(
          r.amountCents
        )}</strong></p>`
      : `<p style="margin:0 0 6px;font-size:15px;color:#0f172a"><strong>Total: ${formatCents(
          r.amountCents
        )}</strong> — 3 payments (today, then ${laterChargesText(r.installmentDays)})</p>` +
        `<table style="width:100%;border-collapse:collapse;font-size:14px">${r.installments
          .map(
            (p, i) =>
              `<tr><td style="padding:3px 0;color:#64748b">Payment ${i + 1} — ${p.date}${i === 0 ? " (today)" : ""}</td>` +
              `<td style="padding:3px 0;color:#0f172a;text-align:right">${formatCents(p.amountCents)}</td></tr>`
          )
          .join("")}</table>` +
        `<p style="margin:8px 0 0;font-size:12px;color:#94a3b8">The first payment is charged today; the next two are charged automatically to your card on the dates above.</p>`;

  const phone = r.supportPhone ? ` or ${r.supportPhone}` : "";

  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif">
  <table style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0">
    <tr><td style="padding:16px 22px;background:#ffffff;border-bottom:1px solid #e2e8f0">
      <table style="width:100%"><tr>
        <td style="text-align:left"><img src="${base}${ACADEMY_LOGO}" alt="PURE Academy" height="38" style="height:38px;border-radius:6px"></td>
        <td style="text-align:right"><img src="${base}${PADEL_LOGO}" alt="PURE Pickleball & Padel" height="42" style="height:42px"></td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:26px 22px 8px">
      <h1 style="margin:0 0 6px;font-size:22px;color:#0f172a">You're enrolled, ${r.name}!</h1>
      <p style="margin:0;color:#475569;font-size:15px">Here's a summary of your ${r.seasonName} registration.</p>
    </td></tr>
    <tr><td style="padding:8px 22px">
      <div style="border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px">
        <table style="width:100%;border-collapse:collapse">${rows}</table>
      </div>
    </td></tr>
    ${r.apparel.length
      ? `<tr><td style="padding:0 22px 8px">
      <div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px 16px">
        <p style="margin:0 0 6px;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#94a3b8">Team apparel</p>
        <table style="width:100%;border-collapse:collapse;font-size:14px">${r.apparel
          .map((a) => `<tr><td style="padding:3px 0;color:#0f172a">${a.label}</td><td style="padding:3px 0;color:#64748b;text-align:right">${a.amountCents === 0 ? "Included" : formatCents(a.amountCents)}</td></tr>`)
          .join("")}</table>
      </div>
    </td></tr>`
      : ""}
    <tr><td style="padding:14px 22px">${money}</td></tr>
    ${r.apparelTotalCents > 0
      ? `<tr><td style="padding:0 22px 8px"><p style="margin:0;font-size:13px;color:#475569">Team apparel (${formatCents(r.apparelTotalCents)} plus ${formatCents(r.apparelTaxCents)} sales tax) is charged with today&rsquo;s payment. <strong>Grand total: ${formatCents(r.amountCents + r.apparelTotalCents + r.apparelTaxCents)}</strong>.</p></td></tr>`
      : ""}
    <tr><td style="padding:8px 22px 26px">
      <p style="margin:0;color:#64748b;font-size:13px">Any issues, please contact us at
        <a href="mailto:${r.supportEmail}" style="color:#4338ca">${r.supportEmail}</a>${phone}.</p>
    </td></tr>
  </table></body></html>`;
}

export function receiptEmailSubject(r: Receipt): string {
  return r.plan === "UPFRONT"
    ? `Payment received — ${r.seasonName}`
    : `You're enrolled — ${r.seasonName} (3-payment plan)`;
}

/** Plain-text fallback for email clients that don't render HTML. */
export function receiptEmailText(r: Receipt): string {
  const lines = [
    `You're enrolled, ${r.name}!`,
    ``,
    `${r.seasonName}`,
    ...r.items.map((it) => `  - ${it.division} (${it.program})`),
    ``,
    ...(r.apparel.length ? ["Team apparel:", ...r.apparel.map((a) => `  - ${a.label} — ${a.amountCents === 0 ? "included" : formatCents(a.amountCents)}`), ""] : []),
    r.plan === "UPFRONT"
      ? `Paid in full: ${formatCents(r.amountCents)}`
      : `Total: ${formatCents(r.amountCents)} in 3 payments — the first today, then ${laterChargesText(r.installmentDays)} (charged automatically):\n` +
        r.installments.map((p, i) => `  ${i + 1}. ${p.date}${i === 0 ? " (today)" : ""} — ${formatCents(p.amountCents)}`).join("\n"),
    ...(r.apparelTotalCents > 0 ? [`Team apparel: ${formatCents(r.apparelTotalCents)} plus ${formatCents(r.apparelTaxCents)} sales tax, charged with today's payment. Grand total: ${formatCents(r.amountCents + r.apparelTotalCents + r.apparelTaxCents)}`] : []),
    ``,
    `Any issues, please contact us at ${r.supportEmail}${r.supportPhone ? ` or ${r.supportPhone}` : ""}.`,
  ];
  return lines.join("\n");
}

/** Send the branded confirmation email for a payment. Safe to call more than
 * once; callers should guard on their own idempotency where it matters. */
export async function sendPaymentConfirmation(paymentId: string) {
  const receipt = await loadReceipt(paymentId);
  if (!receipt?.email) return { ok: false, simulated: false, error: "no receipt/email" };
  return sendEmail(
    receipt.email,
    receiptEmailSubject(receipt),
    receiptEmailText(receipt),
    receiptEmailHtml(receipt)
  );
}

/**
 * Confirmation for a LATER installment (payment 2 or 3 of a 3-payment plan).
 * The first payment already sent the full enrollment receipt, and the player is
 * on their team — so these say plainly "this is your Nth of 3 payments," when the
 * next one charges, and that the last one clears them for the
 * season. Emails + texts the payer; best-effort.
 */
export async function sendInstallmentReceipt(
  paymentId: string,
  opts: { number: number; total: number; nextChargeAt: Date | null },
): Promise<void> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { party: true, season: { select: { name: true, practiceMakeups: true } } },
  });
  if (!payment) return;
  const email = payment.party?.email ?? null;
  const phone = payment.party?.phone ?? null;
  if (!email && !phone) return;

  const name = payment.party?.firstName ?? "there";
  const { number, total } = opts;
  const per = formatCents(Math.round(payment.amountCents / (total || 3)));
  const ordinal = number === 1 ? "1st" : number === 2 ? "2nd" : number === 3 ? "3rd" : `${number}th`;
  const isFinal = number >= total;
  const seasonName = payment.season?.name ?? "PURE Academy";
  const nextLine = isFinal
    ? "This was your final payment — you're all paid up for the season. 🎉"
    : `Your next payment (${per}) will be charged automatically${opts.nextChargeAt ? ` on ${fmtDate(opts.nextChargeAt)}` : ""}.`;

  const subject = isFinal
    ? `Final payment received — you're paid in full (${number} of ${total}) · PURE Academy`
    : `Payment ${number} of ${total} received · PURE Academy`;
  const intro = `Hi ${name}, we received your ${ordinal} of ${total} season-fee payments (${per}) for ${seasonName}.`;
  const footer = `You're already on your team — the 3-payment plan just spreads the season fee across 3 charges. ${cancelledPracticeNote(payment.season?.practiceMakeups)} Questions? ${SUPPORT_ADDRESS}${SUPPORT_PHONE ? ` or ${SUPPORT_PHONE}` : ""}.`;
  const text = `${intro} ${nextLine}\n\n${footer}`;

  const base = appUrl();
  const html = `<!doctype html><html><body style="margin:0;background:#f1f5f9;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif">
  <table style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0">
    <tr><td style="padding:16px 22px;border-bottom:1px solid #e2e8f0">
      <img src="${base}${ACADEMY_LOGO}" alt="PURE Academy" height="38" style="height:38px;border-radius:6px">
    </td></tr>
    <tr><td style="padding:24px 22px 6px">
      <h1 style="margin:0 0 6px;font-size:21px;color:#0f172a">Payment ${number} of ${total} received</h1>
      <p style="margin:0;color:#475569;font-size:15px">${intro}</p>
    </td></tr>
    <tr><td style="padding:10px 22px">
      <div style="border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px">
        <p style="margin:0;font-size:15px;color:#0f172a"><strong>${per}</strong> — payment ${number} of ${total}</p>
        <p style="margin:8px 0 0;font-size:14px;color:${isFinal ? "#047857" : "#475569"}">${nextLine}</p>
      </div>
    </td></tr>
    <tr><td style="padding:8px 22px 26px">
      <p style="margin:0;color:#64748b;font-size:13px">${footer.replace(SUPPORT_ADDRESS, `<a href="mailto:${SUPPORT_ADDRESS}" style="color:#4338ca">${SUPPORT_ADDRESS}</a>`)}</p>
    </td></tr>
  </table></body></html>`;

  if (email) await sendEmail(email, subject, text, html).catch(() => {});
  if (phone) await sendSms(phone, `${intro} ${nextLine}`).catch(() => {});
}
