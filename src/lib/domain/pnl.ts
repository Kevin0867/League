import "server-only";
import { prisma } from "@/lib/db";
import { INSTALLMENT_INTERVAL_DAYS, planChargeDates } from "@/lib/payments/receipt";
import { phoenixDateInput } from "@/lib/time";
import { COACH_PER_SESSION_CENTS } from "@/lib/enums";
import { isSessionComplete } from "@/lib/domain/coachPay";
import { coachSessionPayCents } from "@/lib/domain/finance";
import { getSeasonWeeks, isRotation, practiceWeeks, seasonWeeks, PRACTICE_WEEKS } from "@/lib/domain/seasonCalendar";
import { ROTATION_COURTS, ROTATION_TYPE } from "@/lib/domain/rotation";
import { stripeChargesSince, paymentsSince, activeSubscriptionSchedules, addBillingIntervals, type SubSchedule } from "@/lib/payments/reconcile";

// A coach's profile holds one season-pay figure on Fall 2026's twelve-session
// basis ($1,200 = $100 a session). Every season reads it that way, so Spring's
// eight practices pay the same rate and Fall's pay never shifts.
export const SEASON_PAY_SESSIONS = 12;
export const seasonPayPerSession = (seasonPayCents: number | null | undefined, fallbackCents: number): number =>
  seasonPayCents && seasonPayCents > 0 ? Math.round(seasonPayCents / SEASON_PAY_SESSIONS) : fallbackCents;

// P&L, driven by a date range the admin chooses. Booked revenue is cash actually
// collected in the window — from the SAME source as the Payments "Collected"
// figure (live Stripe charges net of refunds, incl. apparel, since the
// collection start, plus offline payments) — so the two always agree. Forecast
// is money expected but not yet in: a subscription's unpaid installments at their
// scheduled dates, and outstanding one-time fees. Expenses (coach session pay is
// auto; everything else is editable) and manual revenue are line items the admin
// adds; line items are tagged to a month.

type PaySeason = {
  id: string;
  calendar: unknown;
  /// Practices a team is paid for, at most.
  practiceCap: number;
  /// Fall 2026 paid a session per league week and for the championship. From
  /// Spring 2027 a match runs alongside a practice week and pays nothing extra.
  paysMatches: boolean;
};

/** The Academy seasons whose coach pay and players the P&L counts: the live one,
 *  plus every season that finished before it began. Without the finished ones,
 *  activating Spring would wipe Fall's coach pay out of its own months. While a
 *  Fall-format season is live it is the only one counted, as before. */
async function paySeasons(): Promise<PaySeason[]> {
  const select = { id: true, calendar: true, startDate: true, endDate: true, matchFormat: true } as const;
  const active =
    (await prisma.season.findFirst({ where: { active: true, program: "PURE_ACADEMY" }, select })) ??
    (await prisma.season.findFirst({ where: { active: true }, select }));
  if (!active) return [];
  const earlier = isRotation(active)
    ? await prisma.season.findMany({ where: { program: "PURE_ACADEMY", isTest: false, id: { not: active.id }, endDate: { lt: active.startDate } }, select })
    : [];
  return [active, ...earlier].map((s) => {
    const cap = isRotation(s) ? practiceWeeks(seasonWeeks(s)).length : PRACTICE_WEEKS;
    return { id: s.id, calendar: s.calendar, practiceCap: cap, paysMatches: !isRotation(s) };
  });
}

/** Person ids on a team in the active season — "assigned" players. Expected /
 *  forecast revenue is only counted for these, since many families register but
 *  are never placed (schedules don't line up) and won't actually pay/play. */
export async function assignedPlayerIds(): Promise<Set<string>> {
  const seasons = await paySeasons();
  if (!seasons.length) return new Set();
  // Exclude test teams — their players aren't real, so they never count.
  const members = await prisma.teamMember.findMany({ where: { team: { seasonId: { in: seasons.map((s) => s.id) }, isTest: false } }, select: { personId: true } });
  return new Set(members.map((m) => m.personId));
}

export const thisMonth = () => phoenixDateInput(new Date()).slice(0, 7);
export const today = () => phoenixDateInput(new Date());
const monthOf = (d: Date) => phoenixDateInput(d).slice(0, 7);

export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map((x) => parseInt(x, 10));
  return new Date(Date.UTC(y, (m || 1) - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
function nextMonth(m: string): string {
  const [y, mo] = m.split("-").map((x) => parseInt(x, 10));
  const d = new Date(Date.UTC(y, mo, 1)); // mo is 1-based → this is the next month
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export type PnlEntryRow = { id: string; section: string; label: string; amountCents: number; kind: string; note: string | null; month: string };

type Contribution = { day: string; bucket: "booked" | "forecast"; cents: number; personId?: string | null; kind?: "installment" | "unpaidFee" };

/**
 * Every revenue contribution, tagged by Phoenix day and booked-vs-forecast.
 * BOOKED comes from the same source as the Payments "Collected" figure (live
 * Stripe net of refunds + offline payments); FORECAST is from app records
 * (unpaid installments at their scheduled dates + outstanding one-time fees).
 */
async function revenueContributions(): Promise<Contribution[]> {
  const { unix: sinceUnix } = paymentsSince();
  const day = (d: Date) => phoenixDateInput(d);
  const out: Contribution[] = [];

  const [charges, pays, manual, assigned, subSchedules] = await Promise.all([
    stripeChargesSince(sinceUnix).catch(() => null),
    prisma.payment.findMany({
      where: { direction: "IN", status: { in: ["PAID", "PENDING", "REQUESTED"] }, category: { not: "REFUND" } },
      select: { amountCents: true, status: true, paidAt: true, createdAt: true, installmentPlan: true, installmentsPaid: true, installmentsTotal: true, partyId: true, coveredPersonIds: true, stripeSubscriptionId: true, installmentStartedAt: true, season: { select: { installmentDays: true } } },
    }),
    prisma.payment.findMany({ where: { direction: "IN", status: "PAID", method: "MANUAL", category: { not: "REFUND" } }, select: { amountCents: true, paidAt: true, createdAt: true } }),
    assignedPlayerIds(),
    // Real remaining charge dates per Stripe subscription (one paginated call,
    // cached) — used to project each plan's installments onto the months they'll
    // actually bill instead of the createdAt +30/+60 estimate.
    activeSubscriptionSchedules().catch(() => new Map<string, SubSchedule>()),
  ]);

  if (charges) {
    for (const c of charges) out.push({ day: day(new Date(c.created * 1000)), bucket: "booked", cents: c.netCents });
    for (const p of manual) out.push({ day: day(p.paidAt ?? p.createdAt), bucket: "booked", cents: p.amountCents });
  } else {
    const [apparel, refunds] = await Promise.all([
      prisma.apparelOrderItem.findMany({ where: { payment: { direction: "IN", status: "PAID" } }, select: { unitPriceCents: true, quantity: true, payment: { select: { paidAt: true, createdAt: true } } } }),
      prisma.payment.findMany({ where: { direction: "OUT", category: "REFUND", status: "PAID" }, select: { amountCents: true, paidAt: true, createdAt: true } }),
    ]);
    for (const p of pays) {
      if (p.installmentPlan) {
        const total = p.installmentsTotal ?? 3;
        const per = Math.round(p.amountCents / total);
        const dates = planChargeDates(p, p.season?.installmentDays ?? INSTALLMENT_INTERVAL_DAYS);
        for (let i = 0; i < (p.installmentsPaid ?? 0); i++) out.push({ day: day(dates[i] ?? p.createdAt), bucket: "booked", cents: per });
      } else if (p.status === "PAID") {
        out.push({ day: day(p.paidAt ?? p.createdAt), bucket: "booked", cents: p.amountCents });
      }
    }
    for (const a of apparel) out.push({ day: day(a.payment.paidAt ?? a.payment.createdAt), bucket: "booked", cents: a.unitPriceCents * a.quantity });
    for (const r of refunds) out.push({ day: day(r.paidAt ?? r.createdAt), bucket: "booked", cents: -r.amountCents });
  }

  const playerOf = (p: { coveredPersonIds: unknown; partyId: string | null }) => {
    const c = Array.isArray(p.coveredPersonIds) ? p.coveredPersonIds : [];
    return (c.length ? String(c[0]) : p.partyId) ?? null;
  };
  // Forecast (expected) revenue is only counted for players actually placed on a
  // team — a registrant we never seated won't pay/play, so don't project them.
  const coversAssigned = (p: { coveredPersonIds: unknown; partyId: string | null }) => {
    const ids = Array.isArray(p.coveredPersonIds) ? (p.coveredPersonIds as unknown[]).map(String) : [];
    return ids.some((id) => assigned.has(id)) || (!!p.partyId && assigned.has(p.partyId));
  };
  const todayStr = day(new Date());
  for (const p of pays) {
    if (!coversAssigned(p)) continue;
    const who = playerOf(p);
    if (p.installmentPlan) {
      const total = p.installmentsTotal ?? 3;
      const per = Math.round(p.amountCents / total);
      const paid = p.installmentsPaid ?? 0;
      const remaining = Math.max(0, total - paid);
      // Prefer the REAL schedule from Stripe (this plan's next charge date + its
      // billing interval), so each remaining installment lands in the month it
      // will actually bill. Fall back to the createdAt +30/+60 estimate when the
      // subscription isn't linked or Stripe is unavailable.
      const sched = p.stripeSubscriptionId ? subSchedules.get(p.stripeSubscriptionId) : undefined;
      const dueDates: Date[] = [];
      if (sched) {
        for (let k = 0; k < remaining; k++) dueDates.push(addBillingIntervals(sched.next, k, sched.interval, sched.intervalCount));
      } else {
        const est = planChargeDates(p, p.season?.installmentDays ?? INSTALLMENT_INTERVAL_DAYS);
        for (let i = paid; i < total; i++) dueDates.push(est[i] ?? p.createdAt);
      }
      for (const dd of dueDates) {
        const d = day(dd);
        // Only FUTURE installments are forecast. A due/past installment is either
        // already collected (counted in booked from Stripe) or genuinely late —
        // counting it here too would let the subscription forecast exceed the real
        // remaining (e.g. > 2 payments left on a 3-pay plan). This also keeps the
        // forecast correct even if installmentsPaid lags the webhook.
        if (d < todayStr) continue;
        out.push({ day: d, bucket: "forecast", cents: per, personId: who, kind: "installment" });
      }
    } else if (p.status !== "PAID") {
      out.push({ day: day(p.createdAt), bucket: "forecast", cents: p.amountCents, personId: who, kind: "unpaidFee" });
    }
  }
  return out;
}

export type ForecastLine = { personId: string | null; name: string; cents: number; installmentCents: number; unpaidFeeCents: number };
export type RevenueDetail = {
  bookedCents: number; forecastCents: number; forecastPlayers: number;
  installmentCents: number; unpaidFeeCents: number; forecastLines: ForecastLine[];
};

/** Booked + forecast revenue between two Phoenix days (inclusive), with a
 *  breakdown of what makes up the forecast — installments still due vs unpaid
 *  one-time fees, grouped by player — so the projection can be audited. */
export async function revenueBetween(fromDay: string, toDay: string): Promise<RevenueDetail> {
  const contribs = await revenueContributions();
  let booked = 0, forecast = 0, installmentCents = 0, unpaidFeeCents = 0;
  const players = new Set<string>();
  const byPerson = new Map<string, { installment: number; unpaid: number }>();
  for (const c of contribs) {
    if (c.day < fromDay || c.day > toDay) continue;
    if (c.bucket === "booked") { booked += c.cents; continue; }
    forecast += c.cents;
    if (c.personId) players.add(c.personId);
    const key = c.personId ?? "unknown";
    const agg = byPerson.get(key) ?? { installment: 0, unpaid: 0 };
    if (c.kind === "installment") { agg.installment += c.cents; installmentCents += c.cents; }
    else { agg.unpaid += c.cents; unpaidFeeCents += c.cents; }
    byPerson.set(key, agg);
  }
  const ids = [...byPerson.keys()].filter((k) => k !== "unknown");
  const people = ids.length ? await prisma.person.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } }) : [];
  const nameById = new Map(people.map((p) => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
  const forecastLines: ForecastLine[] = [...byPerson.entries()]
    .map(([id, v]) => ({ personId: id === "unknown" ? null : id, name: id === "unknown" ? "Unknown" : (nameById.get(id) ?? "Unknown"), cents: v.installment + v.unpaid, installmentCents: v.installment, unpaidFeeCents: v.unpaid }))
    .sort((a, b) => b.cents - a.cents);
  return { bookedCents: booked, forecastCents: forecast, forecastPlayers: players.size, installmentCents, unpaidFeeCents, forecastLines };
}

/** Day/evening hour split for a session, using the facility's evening-start time. */
function dayEveningHours(startTime: string, endTime: string, eveningStart: string): { dayHours: number; eveningHours: number } {
  const toMin = (t: string) => { const [h, m] = (t || "0:0").split(":").map((x) => parseInt(x, 10)); return (h || 0) * 60 + (m || 0); };
  const s = toMin(startTime), e = toMin(endTime), n = toMin(eveningStart || "17:00");
  if (e <= s) return { dayHours: 0, eveningHours: 0 };
  const dayMins = Math.max(0, Math.min(e, n) - s);
  const eveningMins = Math.max(0, e - Math.max(s, n));
  return { dayHours: dayMins / 60, eveningHours: eveningMins / 60 };
}

export type CourtCostLine = {
  day: string;          // "YYYY-MM-DD" (Phoenix)
  courts: number;
  dayHours: number;
  eveningHours: number;
  weekend: boolean;
  cents: number;        // this session's court cost
};
type FacilityRates = { courtCostDayCents: number | null; courtCostEveningCents: number | null; courtCostWeekendCents: number | null; courtEveningStartsAt: string | null; newRateCents?: number | null; newRateFrom?: Date | null };
/** The rates in force on a Phoenix day: a facility's new flat rate from the day it
 *  starts, its older day, evening and weekend rates before that. */
function ratesOn<T extends FacilityRates>(f: T, day: string): T {
  if (f.newRateCents == null || !f.newRateFrom || day < f.newRateFrom.toISOString().slice(0, 10)) return f;
  return { ...f, courtCostDayCents: f.newRateCents, courtCostEveningCents: f.newRateCents, courtCostWeekendCents: null };
}
/** Court cost for one practice session at a facility, applying the day/evening
 *  split and weekend flat rate. 0 if the facility has no rates set. */
function courtCostOfSession(s: { date: Date; startTime: string; endTime: string; courtCount: number }, rates: FacilityRates): number {
  const f = ratesOn(rates, phoenixDateInput(s.date));
  if (f.courtCostDayCents == null && f.courtCostEveningCents == null && f.courtCostWeekendCents == null) return 0;
  const courts = Math.max(1, s.courtCount);
  const { dayHours, eveningHours } = dayEveningHours(s.startTime, s.endTime, f.courtEveningStartsAt ?? "17:00");
  const dow = s.date.getUTCDay();
  if ((dow === 0 || dow === 6) && f.courtCostWeekendCents != null) return Math.round(courts * (dayHours + eveningHours) * f.courtCostWeekendCents);
  const dayRate = f.courtCostDayCents ?? f.courtCostEveningCents ?? 0;
  const eveningRate = f.courtCostEveningCents ?? f.courtCostDayCents ?? 0;
  return Math.round(courts * (dayHours * dayRate + eveningHours * eveningRate));
}

export type CourtCost = {
  facilityId: string;
  facilityName: string;
  cents: number;
  lines: CourtCostLine[];
  // The facility's configured rates (cents/court/hr), surfaced so the P&L shows
  // exactly what rates drove the numbers.
  dayRateCents: number | null;
  eveningRateCents: number | null;
  weekendRateCents: number | null;
  eveningStartsAt: string;
};

// "delivered" = practices already completed (the ACTUAL cost so far).
// "scheduled" = every non-cancelled practice in range, delivered or upcoming
// (the FORECAST cost for the whole period).
export type CourtCostBasis = "delivered" | "scheduled";

/**
 * Court rent per facility between two Phoenix days (inclusive) — the P&L expense
 * for renting courts. For each qualifying practice at a facility with court rates
 * set: courts × hours × rate, splitting hours into day vs evening (after the
 * facility's evening-start time, default 5pm) at their respective rates, with a
 * flat weekend rate. `basis` picks delivered-only vs the full scheduled period.
 */
export async function courtCostByFacilityBetween(fromDay: string, toDay: string, basis: CourtCostBasis = "delivered"): Promise<CourtCost[]> {
  const sessions = await prisma.session.findMany({
    // Exclude test teams — their sessions/coaches/players are not real.
    where: { type: "PRACTICE", teams: { some: { team: { isTest: false } } }, ...(basis === "scheduled" ? { status: { not: "CANCELLED" } } : {}) },
    select: {
      date: true, startTime: true, endTime: true, status: true, courtCount: true,
      facility: { select: { id: true, name: true, courtCostDayCents: true, courtCostEveningCents: true, courtCostWeekendCents: true, courtEveningStartsAt: true, newRateCents: true, newRateFrom: true } },
    },
  });
  const now = new Date();
  // Group by facility ID (not name) so two records that share a name — e.g. a
  // duplicate with a stale rate — show separately instead of blending.
  type Agg = { facilityName: string; cents: number; lines: CourtCostLine[]; dayRateCents: number | null; eveningRateCents: number | null; weekendRateCents: number | null; eveningStartsAt: string };
  const byFacility = new Map<string, Agg>();
  for (const s of sessions) {
    // delivered → only completed sessions; scheduled → every non-cancelled one.
    if (basis === "delivered" ? !isSessionComplete({ date: s.date, endTime: s.endTime, status: s.status }, now) : s.status === "CANCELLED") continue;
    const day = phoenixDateInput(s.date);
    if (day < fromDay || day > toDay) continue;
    const f = s.facility && ratesOn(s.facility, day);
    if (!f || (f.courtCostDayCents == null && f.courtCostEveningCents == null && f.courtCostWeekendCents == null)) continue;
    const courts = Math.max(1, s.courtCount);
    const { dayHours, eveningHours } = dayEveningHours(s.startTime, s.endTime, f.courtEveningStartsAt ?? "17:00");
    // Sessions are stored at noon UTC (Phoenix anchor), so getUTCDay() gives the
    // correct Phoenix weekday: 0 = Sun, 6 = Sat.
    const dow = s.date.getUTCDay();
    const isWeekend = dow === 0 || dow === 6;
    let cost: number;
    if (isWeekend && f.courtCostWeekendCents != null) {
      // Weekend flat rate for the whole session.
      cost = Math.round(courts * (dayHours + eveningHours) * f.courtCostWeekendCents);
    } else {
      // Weekday day/evening split (also the fallback for a weekend with no weekend
      // rate set). Each tier falls back to whichever rate is set.
      const dayRate = f.courtCostDayCents ?? f.courtCostEveningCents ?? 0;
      const eveningRate = f.courtCostEveningCents ?? f.courtCostDayCents ?? 0;
      cost = Math.round(courts * (dayHours * dayRate + eveningHours * eveningRate));
    }
    if (cost <= 0) continue;
    const agg = byFacility.get(f.id) ?? {
      facilityName: f.name, cents: 0, lines: [],
      dayRateCents: f.courtCostDayCents, eveningRateCents: f.courtCostEveningCents,
      weekendRateCents: f.courtCostWeekendCents, eveningStartsAt: f.courtEveningStartsAt ?? "17:00",
    };
    agg.cents += cost;
    agg.lines.push({ day, courts, dayHours, eveningHours, weekend: isWeekend && f.courtCostWeekendCents != null, cents: cost });
    byFacility.set(f.id, agg);
  }
  return [...byFacility.entries()]
    .map(([facilityId, v]) => ({ facilityId, facilityName: v.facilityName, cents: v.cents, lines: v.lines.sort((a, b) => a.day.localeCompare(b.day)), dayRateCents: v.dayRateCents, eveningRateCents: v.eveningRateCents, weekendRateCents: v.weekendRateCents, eveningStartsAt: v.eveningStartsAt }))
    .sort((a, b) => b.cents - a.cents);
}

/** Court rent per facility for a single Phoenix month ("YYYY-MM"). */
export async function courtCostByFacilityForMonth(month: string, basis: CourtCostBasis = "delivered"): Promise<CourtCost[]> {
  return courtCostByFacilityBetween(`${month}-01`, `${month}-31`, basis);
}

/** Total court rent by facility NAME for a month + basis (summing any records
 *  that share a name), for recomputing a single "Court rent — <name>" line. */
export async function courtCostByNameForMonth(month: string, basis: CourtCostBasis): Promise<Map<string, number>> {
  const costs = await courtCostByFacilityForMonth(month, basis);
  const byName = new Map<string, number>();
  for (const c of costs) byName.set(c.facilityName, (byName.get(c.facilityName) ?? 0) + c.cents);
  return byName;
}

/**
 * "Pull in" the computed court rent as EDITABLE line items — one Court-rent
 * expense per facility, per month in the range. Upserts by (month, label) so
 * re-pulling refreshes the amounts to the latest computed figure instead of
 * duplicating. Returns how many rows were created vs updated.
 */
export async function seedCourtCostEntries(fromDay: string, toDay: string): Promise<{ created: number; updated: number; removed: number }> {
  const fromMonth = fromDay.slice(0, 7);
  const toMonth = toDay.slice(0, 7);
  let created = 0, updated = 0, removed = 0;
  for (let m = fromMonth; m <= toMonth && created + updated < 1000; m = nextMonth(m)) {
    // Delivered (ACTUAL) and full-scheduled (FORECAST) totals by facility name.
    const [deliveredByName, scheduledByName] = await Promise.all([
      courtCostByNameForMonth(m, "delivered"),
      courtCostByNameForMonth(m, "scheduled"),
    ]);
    // Every facility that has any scheduled practice this month is "wanted"
    // (scheduled ⊇ delivered), keyed by the line label.
    const wanted = new Set([...scheduledByName.keys()].map((name) => `Court rent — ${name}`));
    for (const name of scheduledByName.keys()) {
      const label = `Court rent — ${name}`;
      const existing = await prisma.pnlEntry.findFirst({ where: { month: m, section: "EXPENSE", label } });
      // A line keeps its own kind: Forecast reflects the whole scheduled month,
      // Actual reflects delivered-so-far. New lines default to Actual/delivered.
      const kind = existing?.kind === "FORECAST" ? "FORECAST" : "ACTUAL";
      const cents = (kind === "FORECAST" ? scheduledByName.get(name) : deliveredByName.get(name)) ?? 0;
      if (existing) {
        await prisma.pnlEntry.update({ where: { id: existing.id }, data: { amountCents: cents } });
        updated++;
      } else {
        await prisma.pnlEntry.create({ data: { month: m, section: "EXPENSE", label, kind: "ACTUAL", amountCents: cents, note: "Pulled from facility court rates — set to Forecast for the whole month; edit freely." } });
        created++;
      }
    }
    // Self-clean: remove any previously-pulled Court rent line for a facility
    // that no longer has scheduled practices this month. Scoped to our lines.
    const stale = await prisma.pnlEntry.findMany({ where: { month: m, section: "EXPENSE", label: { startsWith: "Court rent — " } }, select: { id: true, label: true } });
    const toDelete = stale.filter((e) => !wanted.has(e.label)).map((e) => e.id);
    if (toDelete.length) { await prisma.pnlEntry.deleteMany({ where: { id: { in: toDelete } } }); removed += toDelete.length; }
  }
  return { created, updated, removed };
}

/**
 * Coach session pay for delivered practices between two Phoenix days (inclusive)
 * — the same figure coaches are actually owed (per-coach rate = their season pay
 * ÷ 12, else the default; role-aware, assistant at 50%; a substitute earns the
 * class they covered). Matches the Payouts drill-down, scoped to the range.
 */
export async function coachCostBetween(fromDay: string, toDay: string): Promise<number> {
  const [rate, coaches, sessions] = await Promise.all([
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { coachPerSessionCents: true, assistantPct: true, proCoachPerSessionCents: true } }),
    prisma.coach.findMany({ select: { id: true, seasonPayCents: true } }),
    prisma.session.findMany({ where: { type: "PRACTICE", teams: { some: { team: { isTest: false } } } }, select: { date: true, endTime: true, status: true, coaches: { select: { coachId: true, role: true, payable: true } } } }),
  ]);
  const defaultPer = rate?.coachPerSessionCents ?? COACH_PER_SESSION_CENTS;
  const assistantPct = rate?.assistantPct ?? 0.5;
  const proPer = rate?.proCoachPerSessionCents ?? null;
  const seasonPayById = new Map(coaches.map((c) => [c.id, c.seasonPayCents]));
  const baseFor = (id: string) => seasonPayPerSession(seasonPayById.get(id), defaultPer);
  const now = new Date();
  let cost = 0;
  for (const s of sessions) {
    if (!isSessionComplete({ date: s.date, endTime: s.endTime, status: s.status }, now)) continue;
    const day = phoenixDateInput(s.date);
    if (day < fromDay || day > toDay) continue;
    for (const c of s.coaches) {
      if (!c.payable) continue;
      cost += coachSessionPayCents(c.role, baseFor(c.coachId), assistantPct, proPer);
    }
  }
  return cost;
}

export type CoachCostLine = { day: string; startTime: string; teamName: string | null; role: string; cents: number };
export type CoachCost = { coachId: string; name: string; cents: number; lines: CoachCostLine[] };

/** Coach session pay for delivered practices in range, broken out PER COACH with
 *  the individual sessions (day, time, team, role, pay) behind each total. */
export async function coachCostByCoachBetween(fromDay: string, toDay: string, basis: CourtCostBasis = "delivered"): Promise<CoachCost[]> {
  const [rate, coaches, practiceSlots] = await Promise.all([
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { coachPerSessionCents: true, assistantPct: true, proCoachPerSessionCents: true } }),
    prisma.coach.findMany({ select: { id: true, seasonPayCents: true, person: { select: { firstName: true, lastName: true } } } }),
    teamPracticeCoachSessions(),
  ]);
  const defaultPer = rate?.coachPerSessionCents ?? COACH_PER_SESSION_CENTS;
  const assistantPct = rate?.assistantPct ?? 0.5;
  const proPer = rate?.proCoachPerSessionCents ?? null;
  const seasonPayById = new Map(coaches.map((c) => [c.id, c.seasonPayCents]));
  const nameById = new Map(coaches.map((c) => [c.id, `${c.person.firstName} ${c.person.lastName}`.trim()]));
  const baseFor = (id: string) => seasonPayPerSession(seasonPayById.get(id), defaultPer);
  const now = new Date();
  const byCoach = new Map<string, CoachCost>();
  // Practices are capped at six per team (make-ups / extras never inflate a team
  // beyond its six weeks) and the payable coach is the one who worked the week —
  // a covering sub, not the regular coach. Basis: delivered = the class is over
  // (or a paid cancellation); scheduled = everything not cancelled.
  for (const s of practiceSlots) {
    const complete = s.paidIfCancelled || isSessionComplete({ date: s.date, endTime: s.endTime, status: s.status }, now);
    if (basis === "delivered" ? !complete : (s.status === "CANCELLED" && !s.paidIfCancelled)) continue;
    const day = phoenixDateInput(s.date);
    if (day < fromDay || day > toDay) continue;
    const cents = coachSessionPayCents(s.role, baseFor(s.coachId), assistantPct, proPer);
    const cc = byCoach.get(s.coachId) ?? { coachId: s.coachId, name: nameById.get(s.coachId) ?? "Coach", cents: 0, lines: [] };
    cc.cents += cents;
    cc.lines.push({ day, startTime: s.startTime, teamName: s.teamName, role: s.role, cents });
    byCoach.set(s.coachId, cc);
  }

  // League nights (weeks 7–11) + championship (week 12), one coaching session per
  // team for its coach(es), so every team totals 12 sessions ($1,200) across the
  // season. Basis-aware: delivered = the week has arrived; scheduled = all of them.
  const leagueSessions = await leagueChampionshipCoachSessions();
  for (const ls of leagueSessions) {
    if (ls.day < fromDay || ls.day > toDay) continue;
    if (basis === "delivered" && ls.date.getTime() > now.getTime()) continue;
    const cents = coachSessionPayCents(ls.role, baseFor(ls.coachId), assistantPct, proPer);
    const cc = byCoach.get(ls.coachId) ?? { coachId: ls.coachId, name: nameById.get(ls.coachId) ?? "Coach", cents: 0, lines: [] };
    cc.cents += cents;
    cc.lines.push({ day: ls.day, startTime: ls.startTime, teamName: ls.teamName, role: ls.role, cents });
    byCoach.set(ls.coachId, cc);
  }

  return [...byCoach.values()]
    .map((c) => ({ ...c, lines: c.lines.sort((a, b) => a.day.localeCompare(b.day) || a.startTime.localeCompare(b.startTime)) }))
    .sort((a, b) => b.cents - a.cents);
}

// ---------------------------------------------------------------------------
// League & championship nights (court + coach cost for the forecast)
// ---------------------------------------------------------------------------
// League matches and championships are Fixtures (not practice Sessions), so they
// carry no per-session court count, duration, or coach assignments — which is
// why the practice-only court/coach queries above stop after the practice weeks
// (late Oct) and league/championship costs never appeared in the P&L.
//
// We project each night from the real fixtures on the schedule, using the
// league-night shape the academy runs to:
//   • All matches run CONCURRENTLY at one host facility (e.g. Mesa), so a night
//     is one facility+date, and the courts needed are the SUM of the courts each
//     match uses at once (by match format).
//   • Every night is ~2 hours in the evening (facility evening rate; weekend flat
//     rate on Sat/Sun).
//   • ALL coaches attend EVERY league match, so coach cost per night =
//     (number of coaches) × the per-session pay rate.
const LEAGUE_NIGHT_HOURS = 2;
/** Courts one match occupies at once, by format (lines played simultaneously). */
function courtsPerMatch(matchType: string | null): number {
  switch (matchType) {
    case "SINGLE_LINE": return 1;
    case ROTATION_TYPE: return ROTATION_COURTS;
    case "TEAM_5": return 5;
    case "TEAM_3":
    default: return 4; // 3 counting lines + exhibition
  }
}

export type LeagueNight = {
  facilityId: string;
  facilityName: string;
  day: string;            // Phoenix "YYYY-MM-DD"
  courts: number;         // total concurrent courts across the night's matches
  weekend: boolean;
  courtCents: number;     // 0 when the facility has no rates set
  coachCents: number;     // all coaches × per-session pay
  coachCount: number;
  matchCount: number;
  delivered: boolean;     // the night is in the past (for the booked basis)
};

/** The distinct coaches on the academy's real (non-test) teams this season —
 *  "all our coaches", who attend every league night. */
export async function activeCoachIds(): Promise<Set<string>> {
  const season =
    (await prisma.season.findFirst({ where: { active: true, program: "PURE_ACADEMY" }, select: { id: true } })) ??
    (await prisma.season.findFirst({ where: { active: true }, select: { id: true } }));
  if (!season) return new Set();
  const teams = await prisma.team.findMany({
    where: { seasonId: season.id, isTest: false },
    select: { coachId: true, assistantCoaches: { select: { coachId: true } } },
  });
  const ids = new Set<string>();
  for (const t of teams) {
    if (t.coachId) ids.add(t.coachId);
    for (const a of t.assistantCoaches) ids.add(a.coachId);
  }
  return ids;
}

export type LeagueCoachDay = { date: Date; day: string; delivered: boolean };

/**
 * The distinct LEAGUE / CHAMPIONSHIP days on the schedule (from fixtures), one
 * per calendar day (all that day's matches run at once at the host facility).
 * `delivered` = the day has passed. Every coach attends every league day, so
 * coach pay accrues one session per coach per day. Test-only fixtures excluded.
 * Optional date window (by Phoenix day) for a payout period.
 */
export async function leagueChampionshipDays(opts?: { now?: Date; fromDay?: string; toDay?: string }): Promise<LeagueCoachDay[]> {
  const now = opts?.now ?? new Date();
  const fixtures = await prisma.fixture.findMany({
    select: { scheduledAt: true, homeTeam: { select: { isTest: true } }, awayTeam: { select: { isTest: true } } },
  });
  const byDay = new Map<string, { date: Date; delivered: boolean }>();
  for (const f of fixtures) {
    if ((f.homeTeam?.isTest ?? false) && (f.awayTeam?.isTest ?? false)) continue;
    const day = phoenixDateInput(f.scheduledAt);
    if (opts?.fromDay && day < opts.fromDay) continue;
    if (opts?.toDay && day > opts.toDay) continue;
    const delivered = f.scheduledAt.getTime() <= now.getTime();
    const cur = byDay.get(day);
    if (!cur) byDay.set(day, { date: f.scheduledAt, delivered });
    else {
      if (f.scheduledAt < cur.date) cur.date = f.scheduledAt;
      cur.delivered = cur.delivered || delivered;
    }
  }
  return [...byDay.entries()].map(([day, v]) => ({ date: v.date, day, delivered: v.delivered })).sort((a, b) => a.day.localeCompare(b.day));
}

export type PracticeCoachSession = {
  coachId: string;
  sessionId: string;
  date: Date;
  startTime: string;
  endTime: string;
  status: string;
  teamId: string;
  teamName: string | null;
  role: string;                       // payable role: PRIMARY | ASSISTANT | SUBSTITUTE | BACKUP
  weekNumber: number | null;
  paidIfCancelled: boolean;
  coveringForCoachId: string | null;  // for a SUBSTITUTE row, that session's PRIMARY coach
};

// Practice week ordering: the planned weeks (1–6 in Fall, 1–8 in Spring) come first, then
// any make-up / added practice (no weekNumber) — so the per-team cap keeps the
// real weeks and only spends a leftover slot on a make-up when a planned week
// is missing (e.g. it was cancelled).
function practiceWeekKey(weekNumber: number | null, cap: number): number {
  return weekNumber != null && weekNumber >= 1 && weekNumber <= cap ? weekNumber : 999;
}

/**
 * Every team's PAYABLE practice sessions, CAPPED at the season's practice weeks
 * per team (six in Fall 2026, eight in Spring 2027) — no matter how many
 * make-up or extra practice rows exist (that's what kept a coach's total above
 * the flat $1,200/team). Sub-aware: only payable SessionCoach rows are returned,
 * so a covering substitute earns that week's session and the regular coach does
 * not. Each row also carries the session's status/endTime/paidIfCancelled so the
 * caller can apply its delivered-vs-scheduled rule. Test teams excluded.
 */
export async function teamPracticeCoachSessions(): Promise<PracticeCoachSession[]> {
  return (await Promise.all((await paySeasons()).map(practiceSessionsFor))).flat();
}

async function practiceSessionsFor(season: PaySeason): Promise<PracticeCoachSession[]> {
  const sessions = await prisma.session.findMany({
    where: { seasonId: season.id, type: "PRACTICE", teams: { some: { team: { isTest: false } } } },
    select: {
      id: true, date: true, startTime: true, endTime: true, status: true, weekNumber: true,
      teams: { select: { teamId: true, team: { select: { name: true, isTest: true, coachId: true } } } },
      coaches: { select: { coachId: true, role: true, payable: true, paidIfCancelled: true } },
    },
  });
  // Group by the session's (non-test) team.
  const byTeam = new Map<string, typeof sessions>();
  for (const s of sessions) {
    const tt = s.teams.find((t) => !t.team.isTest) ?? s.teams[0];
    if (!tt) continue;
    const arr = byTeam.get(tt.teamId) ?? [];
    arr.push(s);
    byTeam.set(tt.teamId, arr);
  }
  const out: PracticeCoachSession[] = [];
  for (const [teamId, list] of byTeam) {
    // Only sessions that will actually pay someone occupy a slot, so a make-up can
    // take the slot of the practice it replaces. A cancelled/rescheduled practice
    // counts ONLY when a coach is paid despite the cancellation (paidIfCancelled);
    // otherwise it's skipped and its make-up fills the week instead.
    const eligible = list.filter((s) => {
      const cancelled = s.status === "CANCELLED" || s.status === "RESCHEDULED";
      return cancelled
        ? s.coaches.some((c) => c.payable && c.paidIfCancelled)
        : s.coaches.some((c) => c.payable);
    });
    eligible.sort((a, b) => practiceWeekKey(a.weekNumber, season.practiceCap) - practiceWeekKey(b.weekNumber, season.practiceCap) || a.date.getTime() - b.date.getTime());
    const capped = eligible.slice(0, season.practiceCap);
    for (const s of capped) {
      const tt = s.teams.find((t) => t.teamId === teamId);
      const teamName = tt?.team.name ?? null;
      const headCoachId = tt?.team.coachId ?? null;
      const coveredId = headCoachId ?? s.coaches.find((c) => c.role === "PRIMARY")?.coachId ?? null;
      // The PRIMARY (paid) coaching slot on a practice belongs to the team's HEAD
      // coach. So any payable PRIMARY row — including a stale one left behind for a
      // coach who was replaced — is re-attributed to the CURRENT head, and pay
      // follows the team's real coach without hunting down old rows. If a substitute
      // covered the class, the sub is paid for it and the head is not. Assistants
      // keep their own coach + rate.
      const rolePriority = (r: string) => (r === "PRIMARY" ? 3 : r === "SUBSTITUTE" ? 2 : r === "BACKUP" ? 1 : 0);
      const hasPayableSub = s.coaches.some((c) => c.payable && c.role === "SUBSTITUTE");
      const bestByCoach = new Map<string, { role: string; paidIfCancelled: boolean }>();
      for (const c of s.coaches) {
        if (!c.payable) continue;
        const takesPrimarySlot = c.role === "PRIMARY" || c.coachId === headCoachId;
        let coachId = c.coachId;
        let role = c.role;
        if (takesPrimarySlot) {
          if (hasPayableSub) continue; // a sub covers the head's slot — don't double-pay
          role = "PRIMARY";
          if (headCoachId) coachId = headCoachId; // re-attribute the primary slot to the head
        }
        const prev = bestByCoach.get(coachId);
        const paidIfCancelled = (prev?.paidIfCancelled ?? false) || c.paidIfCancelled;
        if (!prev || rolePriority(role) > rolePriority(prev.role)) bestByCoach.set(coachId, { role, paidIfCancelled });
        else prev.paidIfCancelled = paidIfCancelled;
      }
      for (const [coachId, v] of bestByCoach) {
        out.push({
          coachId, sessionId: s.id, date: s.date, startTime: s.startTime, endTime: s.endTime,
          status: s.status, teamId, teamName, role: v.role, weekNumber: s.weekNumber,
          paidIfCancelled: v.paidIfCancelled,
          coveringForCoachId: v.role === "SUBSTITUTE" ? coveredId : null,
        });
      }
    }
  }
  return out;
}

export type LeagueChampCoachSession = {
  coachId: string;
  date: Date;
  day: string;                 // Phoenix "YYYY-MM-DD" (the league/championship week)
  startTime: string;           // representative start (evening league / morning champ)
  teamName: string;            // "<team> — ACP league night N" / "… — ACP Championship"
  role: "PRIMARY" | "ASSISTANT";
  weekNumber: number | null;
  kind: "league" | "championship";
};

/**
 * League & championship coaching sessions, attributed PER TEAM to that team's
 * coach(es) — the source of truth for "$1,200 per team for the season". Each
 * non-test team contributes, on top of its 6 practice weeks, one coaching
 * session for every league week (7–11) and the championship week (12) from the
 * season's 12-week calendar — so a team's head coach earns 12 sessions total.
 * Head coach earns PRIMARY; assistants earn ASSISTANT (priced by the caller).
 * Dates come from the season's edited calendar (falls back to the template), so
 * these land in the right P&L month/range. Not tied to Fixture rows, so every
 * team is covered whether or not its individual match is on the schedule yet.
 * Rotation seasons (Spring 2027 on) contribute nothing: their matches run in the
 * same weeks as practices and carry no separate pay unless that is agreed.
 */
export async function leagueChampionshipCoachSessions(): Promise<LeagueChampCoachSession[]> {
  const seasons = (await paySeasons()).filter((s) => s.paysMatches);
  return (await Promise.all(seasons.map(matchSessionsFor))).flat();
}

async function matchSessionsFor(season: PaySeason): Promise<LeagueChampCoachSession[]> {
  const weeks = getSeasonWeeks(season.calendar).filter((w) => w.kind === "league" || w.kind === "championship");
  if (!weeks.length) return [];
  const teams = await prisma.team.findMany({
    where: { seasonId: season.id, isTest: false },
    select: { name: true, coachId: true, assistantCoaches: { select: { coachId: true } } },
  });
  const out: LeagueChampCoachSession[] = [];
  let leagueIdx = 0;
  for (const w of weeks) {
    const isChamp = w.kind === "championship";
    if (!isChamp) leagueIdx += 1;
    const date = new Date(`${w.startISO}T12:00:00Z`);
    const startTime = isChamp ? "09:00" : "18:00";
    const label = isChamp ? "ACP Championship" : `ACP league night ${leagueIdx}`;
    for (const t of teams) {
      const teamName = `${t.name} — ${label}`;
      const kind: "league" | "championship" = isChamp ? "championship" : "league";
      if (t.coachId) out.push({ coachId: t.coachId, date, day: w.startISO, startTime, teamName, role: "PRIMARY", weekNumber: w.week, kind });
      for (const a of t.assistantCoaches) {
        // A coach who heads this team is never also paid as its assistant (a stale
        // assistant record left from a promotion to head).
        if (a.coachId === t.coachId) continue;
        out.push({ coachId: a.coachId, date, day: w.startISO, startTime, teamName, role: "ASSISTANT", weekNumber: w.week, kind });
      }
    }
  }
  return out;
}

/**
 * Every league/championship night derived from the fixtures on the schedule,
 * with its projected court + coach cost. One entry per host facility + date
 * (all that night's matches run at once). Test-only fixtures are excluded.
 */
export async function leagueNightsProjection(): Promise<LeagueNight[]> {
  const [rate, coachIds, fixtures] = await Promise.all([
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { coachPerSessionCents: true } }),
    activeCoachIds(),
    prisma.fixture.findMany({
      select: {
        scheduledAt: true, matchType: true,
        homeTeam: { select: { isTest: true } },
        awayTeam: { select: { isTest: true } },
        facility: { select: { id: true, name: true, courtCostDayCents: true, courtCostEveningCents: true, courtCostWeekendCents: true, newRateCents: true, newRateFrom: true } },
      },
    }),
  ]);
  const perCoachCents = rate?.coachPerSessionCents ?? COACH_PER_SESSION_CENTS;
  const coachCount = coachIds.size;
  const now = new Date();

  // Group concurrent matches into a night: same host facility + Phoenix date.
  type Night = { facilityId: string; facilityName: string; rates: FacilityRates; day: string; courts: number; matchCount: number; scheduledAt: Date };
  const byNight = new Map<string, Night>();
  for (const f of fixtures) {
    if (!f.facility) continue; // no host facility → can't price courts
    // Skip a fixture only when BOTH sides are test teams (a rehearsal match).
    if ((f.homeTeam?.isTest ?? false) && (f.awayTeam?.isTest ?? false)) continue;
    const day = phoenixDateInput(f.scheduledAt);
    const key = `${f.facility.id}::${day}`;
    const cur = byNight.get(key) ?? {
      facilityId: f.facility.id, facilityName: f.facility.name,
      rates: ratesOn({ ...f.facility, courtEveningStartsAt: null }, day),
      day, courts: 0, matchCount: 0, scheduledAt: f.scheduledAt,
    };
    cur.courts += courtsPerMatch(f.matchType); // concurrent → courts add up
    cur.matchCount += 1;
    byNight.set(key, cur);
  }

  const out: LeagueNight[] = [];
  for (const n of byNight.values()) {
    const f = n.rates;
    const hasRates = f.courtCostDayCents != null || f.courtCostEveningCents != null || f.courtCostWeekendCents != null;
    const dow = new Date(`${n.day}T12:00:00Z`).getUTCDay();
    const isWeekend = dow === 0 || dow === 6;
    let courtCents = 0;
    if (hasRates) {
      if (isWeekend && f.courtCostWeekendCents != null) {
        courtCents = Math.round(n.courts * LEAGUE_NIGHT_HOURS * f.courtCostWeekendCents);
      } else {
        // League nights are in the evening → evening rate (fall back to day rate).
        const eve = f.courtCostEveningCents ?? f.courtCostDayCents ?? 0;
        courtCents = Math.round(n.courts * LEAGUE_NIGHT_HOURS * eve);
      }
    }
    out.push({
      facilityId: n.facilityId, facilityName: n.facilityName, day: n.day,
      courts: n.courts, weekend: isWeekend && f.courtCostWeekendCents != null,
      courtCents, coachCents: coachCount * perCoachCents, coachCount, matchCount: n.matchCount,
      delivered: n.scheduledAt.getTime() <= now.getTime(),
    });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

/** Manual line items whose month falls within [fromMonth, toMonth] (inclusive). */
export async function entriesInMonthRange(fromMonth: string, toMonth: string): Promise<PnlEntryRow[]> {
  const rows = await prisma.pnlEntry.findMany({
    where: { month: { gte: fromMonth, lte: toMonth } },
    orderBy: [{ month: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((e) => ({ id: e.id, section: e.section, label: e.label, amountCents: e.amountCents, kind: e.kind, note: e.note, month: e.month }));
}

// The P&L view basis: booked = actuals (collected + delivered), forecast = the
// full projection for the range (maps to delivered/scheduled for coach & court).
export type PnlBasis = "booked" | "forecast";

export type PnlRange = {
  fromDay: string;
  toDay: string;
  months: string[];
  basis: PnlBasis;
  auto: {
    bookedCents: number; forecastPlayers: number; installmentCents: number; unpaidFeeCents: number; forecastLines: ForecastLine[];
    coachCostCents: number; coaches: CoachCost[];
    courtCostCents: number; courtCosts: CourtCost[];
  };
  revenue: PnlEntryRow[];   // manual revenue line items
  expenses: PnlEntryRow[];  // manual expense line items (court is auto, excluded here)
  totals: {
    // On the chosen basis: Revenue − Expenses = Net income; the Director earns
    // directorPct of net income; Net to PURE is the remainder.
    revenue: number; expenses: number; netIncome: number;
    directorPayCents: number; netToPureCents: number; directorPct: number;
  };
};

/** Default Director share of monthly net income when none is configured. */
export const DIRECTOR_PCT = 0.15;
const DIRECTOR_PCT_KEY = "directorPayPct";

/** The configured Director share of net income (0–1). Editable; falls back to
 *  DIRECTOR_PCT. Stored as a percent string (e.g. "15" or "12.5") in SiteContent. */
export async function getDirectorPct(): Promise<number> {
  const row = await prisma.siteContent.findUnique({ where: { key: DIRECTOR_PCT_KEY } }).catch(() => null);
  const pct = row ? parseFloat(row.value) : NaN;
  if (!Number.isFinite(pct) || pct < 0) return DIRECTOR_PCT;
  return Math.min(pct, 100) / 100;
}

/**
 * The full P&L for a date range on a chosen basis. Coach pay AND court fees are
 * auto and basis-aware: BOOKED = delivered practices only; FORECAST = every
 * scheduled practice in the range (from the schedule & facility rates). So a
 * forecast over Aug 26–Sep 30 pulls in all coach + court through Sep 30.
 */
export async function pnlRange(fromDay: string, toDay: string, basis: PnlBasis = "forecast"): Promise<PnlRange> {
  const fromMonth = fromDay.slice(0, 7);
  const toMonth = toDay.slice(0, 7);
  const cb: CourtCostBasis = basis === "booked" ? "delivered" : "scheduled";
  const [rev, coaches, courtCosts, entries, directorPct, leagueNights] = await Promise.all([
    revenueBetween(fromDay, toDay),
    coachCostByCoachBetween(fromDay, toDay, cb),
    courtCostByFacilityBetween(fromDay, toDay, cb),
    entriesInMonthRange(fromMonth, toMonth),
    getDirectorPct(),
    leagueNightsProjection(),
  ]);

  // Fold in league & championship COURT cost (fixtures, not practices) for the
  // range, basis-aware: booked = nights already played; forecast = every night on
  // the schedule. Court cost merges into its host facility's line. Coach pay for
  // league/championship is NOT added here — it's attributed per team to each
  // coach inside coachCostByCoachBetween above (12 sessions / $1,200 per team), so
  // adding it again here would double-count it.
  const nightsInRange = leagueNights.filter((n) => n.day >= fromDay && n.day <= toDay && (cb === "delivered" ? n.delivered : true));
  for (const n of nightsInRange) {
    if (n.courtCents > 0) {
      const existing = courtCosts.find((c) => c.facilityId === n.facilityId);
      const line: CourtCostLine = { day: n.day, courts: n.courts, dayHours: 0, eveningHours: LEAGUE_NIGHT_HOURS, weekend: n.weekend, cents: n.courtCents };
      if (existing) { existing.cents += n.courtCents; existing.lines.push(line); existing.lines.sort((a, b) => a.day.localeCompare(b.day)); }
      else courtCosts.push({ facilityId: n.facilityId, facilityName: n.facilityName, cents: n.courtCents, lines: [line], dayRateCents: null, eveningRateCents: null, weekendRateCents: null, eveningStartsAt: "17:00" });
    }
  }

  const coach = coaches.reduce((s, c) => s + c.cents, 0);
  const court = courtCosts.reduce((s, c) => s + c.cents, 0);
  const months: string[] = [];
  for (let m = fromMonth; m <= toMonth && months.length < 120; m = nextMonth(m)) months.push(m);
  if (months.length === 0) months.push(fromMonth);

  const revenue = entries.filter((e) => e.section === "REVENUE");
  // Court is auto — exclude any legacy pulled "Court rent —" lines to avoid
  // double-counting; all other expense lines stay editable.
  const expenses = entries.filter((e) => e.section === "EXPENSE" && !e.label.startsWith("Court rent — "));
  const sumForBasis = (rows: PnlEntryRow[]) => (basis === "booked" ? rows.filter((r) => r.kind === "ACTUAL") : rows).reduce((s, r) => s + r.amountCents, 0);

  const autoRevenue = basis === "booked" ? rev.bookedCents : rev.bookedCents + rev.forecastCents;
  const revenueTotal = autoRevenue + sumForBasis(revenue);
  const expenseTotal = coach + court + sumForBasis(expenses);
  const netIncome = revenueTotal - expenseTotal;
  const directorPayCents = Math.max(0, Math.round(netIncome * directorPct));
  const netToPureCents = netIncome - directorPayCents;

  return {
    fromDay, toDay, months, basis,
    auto: {
      bookedCents: rev.bookedCents, forecastPlayers: rev.forecastPlayers,
      installmentCents: rev.installmentCents, unpaidFeeCents: rev.unpaidFeeCents, forecastLines: rev.forecastLines,
      coachCostCents: coach, coaches, courtCostCents: court, courtCosts,
    },
    revenue, expenses,
    totals: { revenue: revenueTotal, expenses: expenseTotal, netIncome, directorPayCents, netToPureCents, directorPct },
  };
}

export type MonthPnl = {
  month: string;
  bookedRevenueCents: number; actualExpenseCents: number; bookedNetCents: number; bookedDirectorCents: number; bookedNetToPureCents: number;
  forecastRevenueCents: number; forecastExpenseCents: number; forecastNetCents: number; forecastDirectorCents: number; forecastNetToPureCents: number;
  // Forecast revenue split, so "why is it growing" is visible per month.
  installmentCents: number; unpaidFeeCents: number;
};

/**
 * The 5 statement figures per month across a season, on BOTH bases — a real
 * forecast. Booked = collected revenue + delivered coach pay + delivered court +
 * actual expense lines. Forecast = collected + scheduled revenue + coach pay AND
 * court fees for EVERY scheduled practice that month (from the season schedule &
 * facility rates) + all non-court expense lines. Court is auto-projected from the
 * schedule here (not the pulled ledger lines), so future months aren't $0.
 */
export async function pnlSeasonByMonth(months: string[]): Promise<MonthPnl[]> {
  if (months.length === 0) return [];
  const now = new Date();
  const [contribs, directorPct, allEntries, rate, coachRows, sessions, leagueNights, leagueCoachSessions, practiceSlots] = await Promise.all([
    revenueContributions(),
    getDirectorPct(),
    entriesInMonthRange(months[0], months[months.length - 1]),
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { coachPerSessionCents: true, assistantPct: true, proCoachPerSessionCents: true } }),
    prisma.coach.findMany({ select: { id: true, seasonPayCents: true } }),
    prisma.session.findMany({
      where: { type: "PRACTICE", teams: { some: { team: { isTest: false } } } },
      select: {
        date: true, startTime: true, endTime: true, status: true, courtCount: true,
        coaches: { select: { coachId: true, role: true, payable: true } },
        facility: { select: { courtCostDayCents: true, courtCostEveningCents: true, courtCostWeekendCents: true, courtEveningStartsAt: true, newRateCents: true, newRateFrom: true } },
      },
    }),
    leagueNightsProjection(),
    leagueChampionshipCoachSessions(),
    teamPracticeCoachSessions(),
  ]);
  const defaultPer = rate?.coachPerSessionCents ?? COACH_PER_SESSION_CENTS;
  const assistantPct = rate?.assistantPct ?? 0.5;
  const proPer = rate?.proCoachPerSessionCents ?? null;
  const seasonPayById = new Map(coachRows.map((c) => [c.id, c.seasonPayCents]));
  const baseFor = (id: string) => seasonPayPerSession(seasonPayById.get(id), defaultPer);

  // COURT cost each practice contributes (every scheduled practice uses a court,
  // so court is not capped). COACH pay is taken from the capped per-team practice
  // slots below, so make-ups / extra practices don't inflate a team past its six.
  const sessionCourt = (s: (typeof sessions)[number]) => (s.facility ? courtCostOfSession(s, s.facility) : 0);

  const sumKind = (rows: PnlEntryRow[], kind: string) => rows.filter((r) => r.kind === kind).reduce((s, r) => s + r.amountCents, 0);
  const sumAll = (rows: PnlEntryRow[]) => rows.reduce((s, r) => s + r.amountCents, 0);
  const out: MonthPnl[] = [];
  for (const m of months) {
    const mStart = `${m}-01`, mEnd = `${m}-31`;
    let booked = 0, forecastRev = 0, installment = 0, unpaid = 0;
    for (const c of contribs) {
      if (c.day < mStart || c.day > mEnd) continue;
      if (c.bucket === "booked") booked += c.cents;
      else if (c.kind === "installment") installment += c.cents;
      else unpaid += c.cents;
      forecastRev += c.cents;
    }
    // Court for this month, split delivered (booked) vs scheduled (forecast).
    let coachDelivered = 0, coachScheduled = 0, courtDelivered = 0, courtScheduled = 0;
    for (const s of sessions) {
      const day = phoenixDateInput(s.date);
      if (day < mStart || day > mEnd) continue;
      if (s.status === "CANCELLED") continue;
      const court = sessionCourt(s);
      courtScheduled += court;
      if (isSessionComplete({ date: s.date, endTime: s.endTime, status: s.status }, now)) courtDelivered += court;
    }
    // Practice COACH pay, capped at six sessions per team (make-ups / extras don't
    // add), credited to the payable coach of the week (a covering sub, not the
    // regular coach). Split delivered vs scheduled the same way.
    for (const s of practiceSlots) {
      const day = phoenixDateInput(s.date);
      if (day < mStart || day > mEnd) continue;
      const complete = s.paidIfCancelled || isSessionComplete({ date: s.date, endTime: s.endTime, status: s.status }, now);
      if (s.status === "CANCELLED" && !s.paidIfCancelled) continue;
      const cents = coachSessionPayCents(s.role, baseFor(s.coachId), assistantPct, proPer);
      coachScheduled += cents;
      if (complete) coachDelivered += cents;
    }
    // League & championship COURT cost (fixtures) in this month, split delivered
    // (played) vs scheduled (all on the books). Coach pay is handled per team just
    // below — not from n.coachCents — so it isn't double-counted.
    for (const n of leagueNights) {
      if (n.day < mStart || n.day > mEnd) continue;
      courtScheduled += n.courtCents;
      if (n.delivered) courtDelivered += n.courtCents;
    }
    // League & championship COACH pay, one session per team for its coach(es), so
    // each team totals 12 sessions ($1,200) for the season. Priced by role.
    for (const ls of leagueCoachSessions) {
      if (ls.day < mStart || ls.day > mEnd) continue;
      const cents = coachSessionPayCents(ls.role, baseFor(ls.coachId), assistantPct, proPer);
      coachScheduled += cents;
      if (ls.date.getTime() <= now.getTime()) coachDelivered += cents;
    }
    const revLines = allEntries.filter((e) => e.month === m && e.section === "REVENUE");
    // Court rent is auto-projected above, so drop pulled "Court rent —" lines to
    // avoid double-counting; keep all other expense lines (rent, supplies, etc.).
    const expLines = allEntries.filter((e) => e.month === m && e.section === "EXPENSE" && !e.label.startsWith("Court rent — "));

    const bookedRevenue = booked + sumKind(revLines, "ACTUAL");
    const forecastRevenue = forecastRev + sumAll(revLines);
    const actualExpense = coachDelivered + courtDelivered + sumKind(expLines, "ACTUAL");
    const forecastExpense = coachScheduled + courtScheduled + sumAll(expLines);
    const bookedNet = bookedRevenue - actualExpense;
    const forecastNet = forecastRevenue - forecastExpense;
    const bookedDirector = Math.max(0, Math.round(bookedNet * directorPct));
    const forecastDirector = Math.max(0, Math.round(forecastNet * directorPct));
    out.push({
      month: m,
      bookedRevenueCents: bookedRevenue, actualExpenseCents: actualExpense, bookedNetCents: bookedNet, bookedDirectorCents: bookedDirector, bookedNetToPureCents: bookedNet - bookedDirector,
      forecastRevenueCents: forecastRevenue, forecastExpenseCents: forecastExpense, forecastNetCents: forecastNet, forecastDirectorCents: forecastDirector, forecastNetToPureCents: forecastNet - forecastDirector,
      installmentCents: installment, unpaidFeeCents: unpaid,
    });
  }
  return out;
}
