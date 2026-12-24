import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { appUrl } from "@/lib/stripe";
import { proratedSeasonFee, type ProratedFee } from "@/lib/payments/proration";

// Per-player season fee (§8). Each player gets their OWN season-fee invoice, so
// every payment maps to exactly one player → one team, giving clean per-team
// revenue and never bundling a non-placed sibling onto a parent's charge. The
// invoice's payer (partyId) is the paying adult — a minor's guardian, or the
// player themselves — so a guardian with two players receives two invoices, one
// per child. coveredPersonIds always lists the single player the invoice is for.

const OPEN_STATUSES = ["REQUESTED", "PENDING", "PAID"];

/** The player personIds a payment covers — legacy single-player rows cover just their partyId. */
export function coveredIds(p: { coveredPersonIds: unknown; partyId: string | null }): string[] {
  const v = p.coveredPersonIds;
  if (Array.isArray(v)) return v.map(String);
  return p.partyId ? [p.partyId] : [];
}

/**
 * Did this player PLAY in an earlier season (Academy or ACP)? The basis for the
 * returning-player discount (RateConfig.returningDiscountPct). Any of:
 *   1. a roster spot on a team in an earlier season;
 *   2. an ASSIGNED registration in an earlier season;
 *   3. a name on an earlier ACP club entry that wasn't withdrawn. Those rows have
 *      no person id, so match on DUPR id, or on email. An email shared by several
 *      people (a parent's address on a child's record) also needs the first name
 *      to match, so a child doesn't inherit a parent's ACP season.
 * Registering without being placed, waitlisting, or withdrawing doesn't count.
 * "Earlier" is by season start date.
 */
export async function isReturningPlayer(personId: string, currentSeasonId: string): Promise<boolean> {
  const [current, person] = await Promise.all([
    prisma.season.findUnique({ where: { id: currentSeasonId }, select: { startDate: true } }),
    prisma.person.findUnique({ where: { id: personId }, select: { firstName: true, email: true, email2: true, email3: true, duprId: true } }),
  ]);
  if (!current || !person) return false;

  const earlier: Prisma.SeasonWhereInput = {
    id: { not: currentSeasonId },
    program: { in: ["PURE_ACADEMY", "ACP"] },
    isTest: false,
    startDate: { lt: current.startDate },
  };
  const [rostered, assigned] = await Promise.all([
    prisma.teamMember.findFirst({ where: { personId, team: { isTest: false, season: earlier } }, select: { personId: true } }),
    prisma.registration.findFirst({ where: { personId, status: "ASSIGNED", isCoachRegistration: false, season: earlier }, select: { id: true } }),
  ]);
  if (rostered || assigned) return true;

  const emails = [person.email, person.email2, person.email3].map((e) => e?.trim()).filter((e): e is string => !!e);
  const duprId = person.duprId?.trim() || null;
  if (emails.length === 0 && !duprId) return false;

  const earlierIds = (await prisma.season.findMany({ where: earlier, select: { id: true } })).map((s) => s.id);
  const rows = await prisma.acpEntryPlayer.findMany({
    where: {
      OR: [
        ...emails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } })),
        ...(duprId ? [{ duprId }] : []),
      ],
      entry: {
        status: { not: "WITHDRAWN" },
        // An entry taken while no ACP season was active has no season — date it
        // by when it was submitted.
        OR: [{ seasonId: { in: earlierIds } }, { seasonId: null, createdAt: { lt: current.startDate } }],
      },
    },
    select: { name: true, duprId: true },
  });
  if (rows.length === 0) return false;
  if (duprId && rows.some((r) => r.duprId === duprId)) return true;

  const first = person.firstName.trim().toLowerCase();
  if (rows.some((r) => r.name.trim().toLowerCase().split(/\s+/)[0] === first.split(/\s+/)[0])) return true;
  const sharing = await prisma.person.count({
    where: {
      id: { not: personId },
      OR: emails.flatMap((e) => {
        const eq = { equals: e, mode: "insensitive" as const };
        return [{ email: eq }, { email2: eq }, { email3: eq }];
      }),
    },
  });
  return sharing === 0;
}

export type SeasonFeeQuote = ProratedFee & {
  /** The undiscounted season fee. */
  fullCents: number;
  /** Returning-player percent applied to this player (0 = none). */
  discountPct: number;
  /** The fee for the whole season after the discount, before proration. */
  baseCents: number;
};

/** What a player owes if invoiced on `on`: the returning-player discount, then
 *  mid-season proration. The one place a standard season fee is priced. */
export async function seasonFeeQuote(playerId: string, seasonId: string, fullCents: number, on: Date = new Date()): Promise<SeasonFeeQuote> {
  const [season, rate] = await Promise.all([
    prisma.season.findUnique({ where: { id: seasonId }, select: { calendar: true, startDate: true, endDate: true } }),
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { returningDiscountPct: true } }),
  ]);
  const pct = Math.max(0, Math.min(100, rate?.returningDiscountPct ?? 0));
  const discountPct = pct > 0 && (await isReturningPlayer(playerId, seasonId)) ? pct : 0;
  const baseCents = Math.round((fullCents * (100 - discountPct)) / 100);
  return { ...proratedSeasonFee(baseCents, season, on), fullCents, discountPct, baseCents };
}

export type FeeExplanation = { fullCents: number; baseCents: number; discountPct: number; prorated: boolean };

/** Why an invoice is below the full season fee, worked out from its ACTUAL amount
 *  so the pay page never claims a discount that isn't in the price. A custom
 *  amount that matches neither rule gets no explanation. */
export async function explainSeasonFee(
  payment: { category: string | null; seasonId: string | null; amountCents: number; coveredPersonIds: unknown; partyId: string | null },
  fullCents: number,
): Promise<FeeExplanation> {
  const none = { fullCents, baseCents: fullCents, discountPct: 0, prorated: false };
  const covered = coveredIds(payment);
  if (payment.category !== "PLAYER_FEE" || !payment.seasonId || covered.length !== 1 || payment.amountCents >= fullCents) return none;
  const q = await seasonFeeQuote(covered[0], payment.seasonId, fullCents);
  if (q.discountPct > 0 && payment.amountCents === q.baseCents) return { ...none, baseCents: q.baseCents, discountPct: q.discountPct };
  const weeks = Array.from({ length: q.totalWeeks - 1 }, (_, i) => i + 1);
  const isShareOf = (base: number) => weeks.some((w) => Math.round((base * w) / q.totalWeeks) === payment.amountCents);
  if (q.discountPct > 0 && isShareOf(q.baseCents)) return { ...none, baseCents: q.baseCents, discountPct: q.discountPct, prorated: true };
  if (isShareOf(fullCents)) return { ...none, prorated: true };
  return none;
}

/**
 * A season-fee description that names the player and (when placed) their team,
 * e.g. "Fall 2026 season fee — Ethan Berk · HS Elite". This is what a parent sees
 * on the invoice, the pay page, and every request/reminder email, so two invoices
 * for two children on two teams are never mistaken for each other.
 */
export function seasonFeeDescription(seasonName: string, playerName?: string | null, teamName?: string | null): string {
  const who = playerName ? ` — ${playerName}` : "";
  const where = playerName && teamName ? ` · ${teamName}` : "";
  return `${seasonName} season fee${who}${where}`;
}

/**
 * Refresh a single-player season-fee invoice's description to that player's
 * CURRENT team, so a pay link never shows a stale team after the player was
 * moved (e.g. Blue → Black). The description is normally refreshed only when the
 * fee is re-accrued; call this on the pay page so the family always sees where
 * the player actually is now. Family (multi-player) invoices are left untouched.
 * Returns the up-to-date description.
 */
export async function refreshSeasonFeeDescription(paymentId: string): Promise<string | null> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, category: true, seasonId: true, coveredPersonIds: true, partyId: true, description: true },
  });
  if (!payment || payment.category !== "PLAYER_FEE") return payment?.description ?? null;
  const covered = coveredIds(payment);
  if (covered.length !== 1) return payment.description; // family invoice — leave as is
  const playerId = covered[0];
  const [player, membership, season] = await Promise.all([
    prisma.person.findUnique({ where: { id: playerId }, select: { firstName: true, lastName: true } }),
    prisma.teamMember.findFirst({ where: { personId: playerId, team: { seasonId: payment.seasonId ?? undefined } }, select: { team: { select: { name: true } } } }),
    payment.seasonId ? prisma.season.findUnique({ where: { id: payment.seasonId }, select: { name: true } }) : Promise.resolve(null),
  ]);
  const desc = seasonFeeDescription(
    season?.name ?? "PURE Academy",
    player ? `${player.firstName} ${player.lastName}`.trim() : null,
    membership?.team?.name ?? null,
  );
  if (desc !== payment.description) {
    await prisma.payment.update({ where: { id: payment.id }, data: { description: desc } }).catch(() => {});
  }
  return desc;
}

export type AccrualResult = {
  paymentId: string;
  payerId: string;
  amountCents: number;
  coveredCount: number;
  created: boolean;
};

/**
 * Ensure a season-fee invoice exists for ONE player, billed to their paying
 * adult. If the player already has an open or paid fee this season, returns that
 * existing invoice (created: false) so callers can re-send its pay link without
 * double-billing; otherwise creates a fresh single-player invoice.
 *
 * The invoice description names the player and their current team so a guardian
 * paying for several children can tell each invoice apart. On reuse we refresh
 * that description, so a player who has since been moved to a different team
 * shows the right team on their next reminder.
 */
export async function accruePlayerSeasonFee(opts: {
  playerId: string;
  seasonId: string;
  feeCents: number;
  seasonName: string;
  /** When false, use feeCents exactly (no mid-season proration) — for an
   *  admin-set custom/discounted season fee. Default true. */
  prorate?: boolean;
}): Promise<AccrualResult> {
  const { playerId, seasonId, seasonName } = opts;

  const player = await prisma.person.findUnique({ where: { id: playerId }, select: { guardianId: true, firstName: true, lastName: true } });
  const payerId = player?.guardianId ?? playerId;
  const playerName = player ? `${player.firstName} ${player.lastName}`.trim() : null;

  // Standard fee: returning-player discount, then mid-season proration. The amount
  // is fixed when the invoice is created — a later resend reuses it, so the price
  // never drifts. A custom fee (prorate=false) is used exactly as given.
  const quote = opts.prorate === false ? null : await seasonFeeQuote(playerId, seasonId, opts.feeCents);
  const feeCents = quote ? quote.feeCents : opts.feeCents;

  // The player's team in this season (if placed) — named on the invoice.
  const membership = await prisma.teamMember.findFirst({
    where: { personId: playerId, team: { seasonId } },
    select: { team: { select: { name: true } } },
  });
  // Description stays the stable base (season · player · team) so a later resend
  // or a pay-page refresh never rewrites it inconsistently; the prorated AMOUNT
  // carries the mid-season discount, and the pay page explains it from the
  // amount vs. the full fee.
  const description = seasonFeeDescription(seasonName, playerName, membership?.team?.name ?? null);

  // Already invoiced for this player this season (any payer) → reuse it, so
  // Launch/Send-all and Request-fee never create a second charge for one player.
  const openForSeason = await prisma.payment.findMany({
    where: { seasonId, category: "PLAYER_FEE", status: { in: OPEN_STATUSES } },
    select: { id: true, partyId: true, coveredPersonIds: true, amountCents: true, description: true, status: true, installmentPlan: true },
  });
  const existing = openForSeason.find((p) => coveredIds(p).includes(playerId));
  if (existing) {
    const update: { description?: string; amountCents?: number } = {};
    // Keep the description current (e.g. after a team move) without re-billing.
    if (existing.description !== description) update.description = description;
    // Self-heal a stale price: an UNPAID single-player invoice still at the whole
    // season's price (with or without the returning-player discount) is repriced
    // DOWN when this player's fee is now lower. Never touches a paid fee, a payment
    // plan, a shared family invoice, or an admin custom fee.
    const canReprice =
      !!quote &&
      existing.status === "REQUESTED" &&
      !existing.installmentPlan &&
      coveredIds(existing).length <= 1 &&
      (existing.amountCents === quote.fullCents || existing.amountCents === quote.baseCents) &&
      feeCents < existing.amountCents;
    if (canReprice) update.amountCents = feeCents;
    if (Object.keys(update).length) {
      await prisma.payment.update({ where: { id: existing.id }, data: update }).catch(() => {});
    }
    return { paymentId: existing.id, payerId: existing.partyId ?? payerId, amountCents: canReprice ? feeCents : existing.amountCents, coveredCount: 1, created: false };
  }

  const created = await prisma.payment.create({
    data: {
      direction: "IN",
      partyId: payerId,
      amountCents: feeCents,
      method: "STRIPE",
      status: "REQUESTED",
      category: "PLAYER_FEE",
      seasonId,
      coveredPersonIds: [playerId],
      description,
    },
  });
  return { paymentId: created.id, payerId, amountCents: feeCents, coveredCount: 1, created: true };
}

/**
 * Make a just-placed player PAYABLE: ensure their season-fee invoice exists so
 * they can pay the season fee + apparel immediately — including someone taken off
 * the waitlist and placed on a team. Idempotent (reuses an existing invoice) and
 * best-effort (never throws, so it can't block a placement). Skips a fee-waived
 * registration and any season with no fee configured. Creates the invoice only —
 * no email or charge; the family can self-pay from the portal, and Launch /
 * Request-fee reuse the same invoice.
 */
export async function ensureSeasonFeePayable(playerId: string, seasonId: string): Promise<void> {
  try {
    const reg = await prisma.registration.findFirst({ where: { personId: playerId, seasonId }, select: { feeWaived: true } });
    if (reg?.feeWaived) return;
    const [rate, season] = await Promise.all([
      prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { seasonFeeCents: true } }),
      prisma.season.findUnique({ where: { id: seasonId }, select: { name: true, program: true } }),
    ]);
    // Season fees apply to Academy teams; ACP/other programs price entries elsewhere.
    if (season && season.program !== "PURE_ACADEMY") return;
    const feeCents = rate?.seasonFeeCents ?? 49500;
    await accruePlayerSeasonFee({ playerId, seasonId, feeCents, seasonName: season?.name ?? "Season" });
  } catch (e) {
    console.error("ensureSeasonFeePayable failed", e);
  }
}

export type SplitResult =
  | { ok: true; created: number; players: number }
  | { ok: false; reason: "notfound" | "single" | "inflight" };

/**
 * Split a consolidated season-fee invoice (one payment covering several players —
 * a legacy "one total per family" charge) into a separate per-player invoice for
 * each covered player, so a father and son on two different teams each get their
 * own invoice, pay link, and clean per-team revenue.
 *
 * Safe by construction: only a REQUESTED invoice (no money moved yet, no apparel
 * bundled at checkout) is split. A PENDING or PAID invoice is left untouched and
 * reported back as "inflight" — that has to be refunded before it can be split.
 * The consolidated row is deleted FIRST so the per-player accrual below creates
 * fresh invoices instead of finding and reusing the very row we're replacing.
 */
export async function splitFamilyFee(opts: {
  playerId: string;
  seasonId: string;
  feeCents: number;
  seasonName: string;
}): Promise<SplitResult> {
  const { playerId, seasonId, feeCents, seasonName } = opts;
  const open = await prisma.payment.findMany({
    where: { seasonId, category: "PLAYER_FEE", status: { in: OPEN_STATUSES } },
    select: { id: true, coveredPersonIds: true, partyId: true, status: true },
  });
  const inv = open.find((p) => coveredIds(p).includes(playerId));
  if (!inv) return { ok: false, reason: "notfound" };

  const covered = coveredIds(inv);
  if (covered.length <= 1) return { ok: false, reason: "single" };
  if (inv.status !== "REQUESTED") return { ok: false, reason: "inflight" };

  await prisma.payment.delete({ where: { id: inv.id } });
  let created = 0;
  for (const pid of covered) {
    const res = await accruePlayerSeasonFee({ playerId: pid, seasonId, feeCents, seasonName });
    if (res.created) created++;
  }
  return { ok: true, created, players: covered.length };
}

/**
 * For a placed player, ensure the season fee is invoiced and return the secure
 * pay link + fee amount, so placement / welcome / launch emails can carry a
 * "Choose apparel & pay" button. Idempotent — reuses the existing invoice.
 * Returns null when the player's fee is waived (nothing to collect).
 */
export async function placementPayLink(
  personId: string,
  seasonId: string,
): Promise<{ payUrl: string; feeCents: number } | null> {
  const reg = await prisma.registration.findFirst({ where: { personId, seasonId }, select: { feeWaived: true } });
  if (reg?.feeWaived) return null;
  const [rate, season] = await Promise.all([
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" } }),
    prisma.season.findUnique({ where: { id: seasonId }, select: { name: true } }),
  ]);
  const feeCents = rate?.seasonFeeCents ?? 49500;
  const res = await accruePlayerSeasonFee({ playerId: personId, seasonId, feeCents, seasonName: season?.name ?? "Season" });
  if (!res?.paymentId) return null;
  // Return the ACTUAL invoiced amount (after any returning-player discount /
  // proration), so placement + welcome emails never quote the full fee.
  return { payUrl: `${appUrl()}/pay/${res.paymentId}`, feeCents: res.amountCents };
}
