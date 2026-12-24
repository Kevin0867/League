// The canonical PURE Academy / ACP season plan (§ season calendar). One source
// of truth for both the human-facing Season Calendar page and the scheduling
// generators, so a practice or league match never lands on a dark week.
//
// The 2026 season runs 12 weeks from the week of Sept 14. Two weekends are dark:
// Thanksgiving week (Nov 23–29) — no academy activity of any kind — and the
// Dec 5–6 weekend during the final league week.

export const SEASON_YEAR = 2026;

/// A division runs only with at least this many teams; short divisions are
/// consolidated with an adjacent band rather than cancelled.
export const DIVISION_MIN_TEAMS = 4;

export type WeekKind = "practice" | "league" | "break" | "championship";

export type WeekPlan = {
  /// Week number in the season, or null for the Thanksgiving break row.
  week: number | null;
  /// Inclusive date range (ISO, UTC) for the week.
  startISO: string;
  endISO: string;
  focus: string;
  milestone?: string;
  kind: WeekKind;
  /// Practices run this week too. Fall separated practice weeks from league
  /// weeks, so it is left off there and only `kind: "practice"` weeks practice.
  practice?: boolean;
};

export const SEASON_WEEKS: WeekPlan[] = [
  { week: 1, startISO: "2026-09-14", endISO: "2026-09-20", focus: "Foundations and team formation — practices from Monday Sept 14, by team", milestone: "Baseline evaluation", kind: "practice" },
  { week: 2, startISO: "2026-09-21", endISO: "2026-09-27", focus: "Movement and court positioning", kind: "practice" },
  { week: 3, startISO: "2026-09-28", endISO: "2026-10-04", focus: "Dinking and the soft game", kind: "practice" },
  { week: 4, startISO: "2026-10-05", endISO: "2026-10-11", focus: "Third-shot strategy", milestone: "ACP divisions confirmed", kind: "practice" },
  { week: 5, startISO: "2026-10-12", endISO: "2026-10-18", focus: "Transition game", kind: "practice" },
  { week: 6, startISO: "2026-10-19", endISO: "2026-10-25", focus: "Mid-season evaluation and development reset", milestone: "Mid-season evaluation", kind: "practice" },
  { week: 7, startISO: "2026-10-26", endISO: "2026-11-01", focus: "ACP league night 1 — 4 courts, 2 hours, 16 players, 2 coaches", milestone: "League play begins", kind: "league" },
  { week: 8, startISO: "2026-11-02", endISO: "2026-11-08", focus: "ACP league night 2", milestone: "Standings published", kind: "league" },
  { week: 9, startISO: "2026-11-09", endISO: "2026-11-15", focus: "ACP league night 3", kind: "league" },
  { week: 10, startISO: "2026-11-16", endISO: "2026-11-22", focus: "ACP league night 4", kind: "league" },
  { week: null, startISO: "2026-11-23", endISO: "2026-11-29", focus: "Thanksgiving break — no academy activity of any kind. No practices, no ACP league matches, no makeup sessions.", kind: "break" },
  { week: 11, startISO: "2026-11-30", endISO: "2026-12-06", focus: "ACP league night 5 — final regular-season standings. No matches the weekend of Dec 5–6.", milestone: "Championship seedings confirmed", kind: "league" },
  { week: 12, startISO: "2026-12-07", endISO: "2026-12-13", focus: "ACP Championships — division events Mon Dec 7 to Fri Dec 11; Sat Dec 12 and Sun Dec 13 held in reserve", milestone: "Championship • Final evaluation • Winter invitations", kind: "championship" },
];

/// Spring 2027, as published at purepickleball.com/academy and /acp: eight active
/// weeks with a break Mar 8–14. Every active week has a practice; ACP matches run
/// alongside in weeks 3–7 and championships in week 8. `kind` marks the week's ACP
/// activity where there is one; `practice` says the week also has a practice.
export const SPRING_2027_WEEKS: WeekPlan[] = [
  { week: 1, startISO: "2027-02-01", endISO: "2027-02-07", focus: "Practice", milestone: "Season opens", kind: "practice", practice: true },
  { week: 2, startISO: "2027-02-08", endISO: "2027-02-14", focus: "Practice", kind: "practice", practice: true },
  { week: 3, startISO: "2027-02-15", endISO: "2027-02-21", focus: "Practice + ACP match 1", milestone: "ACP League Week 1", kind: "league", practice: true },
  { week: 4, startISO: "2027-02-22", endISO: "2027-02-28", focus: "Practice + ACP match 2", kind: "league", practice: true },
  { week: 5, startISO: "2027-03-01", endISO: "2027-03-07", focus: "Practice + ACP match 3", kind: "league", practice: true },
  { week: null, startISO: "2027-03-08", endISO: "2027-03-14", focus: "Break — no practices or matches", kind: "break" },
  { week: 6, startISO: "2027-03-15", endISO: "2027-03-21", focus: "Practice + ACP match 4", kind: "league", practice: true },
  { week: 7, startISO: "2027-03-22", endISO: "2027-03-28", focus: "Practice + ACP match 5", kind: "league", practice: true },
  { week: 8, startISO: "2027-03-29", endISO: "2027-04-04", focus: "Practice + ACP championships (qualifying teams)", milestone: "ACP Championships", kind: "championship", practice: true },
];

/// The season dates behind the published Spring calendar.
export const SPRING_2027 = { startISO: "2027-02-01", endISO: "2027-04-04", name: "Spring 2027" };

/// How a season's ACP matches are played. LINES = Fall 2026 (doubles lines plus
/// an exhibition). ROTATION = Spring 2027 on (four numbered players, six games).
export type MatchFormat = "LINES" | "ROTATION";
export const isRotation = (s: { matchFormat?: string | null } | null | undefined): boolean => s?.matchFormat === "ROTATION";

/// The format a newly created season gets, from its start date.
export function defaultMatchFormat(start: Date): MatchFormat {
  return start.getTime() >= Date.UTC(2027, 0, 1) ? "ROTATION" : "LINES";
}

/// The season fields the week helpers read.
export type SeasonDates = { calendar?: unknown; startDate?: Date | null; endDate?: Date | null };

const PUBLISHED_CALENDARS = [SEASON_WEEKS, SPRING_2027_WEEKS];
const DAY_MS = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/// A season's weeks: its own saved calendar, else the published calendar its
/// dates fall in, else plain 7-day weeks from its start and end dates. Never
/// another season's weeks. With no season at all, the Fall template.
export function seasonWeeks(season: SeasonDates | null | undefined): WeekPlan[] {
  if (Array.isArray(season?.calendar) && season.calendar.length > 0) return getSeasonWeeks(season.calendar);
  if (season?.startDate && season?.endDate) {
    const start = isoDay(season.startDate);
    const end = isoDay(season.endDate);
    const published = PUBLISHED_CALENDARS.find((w) => start <= w[w.length - 1].endISO && end >= w[0].startISO);
    if (published) return published;
    if (end >= start) {
      const t0 = Date.parse(`${start}T00:00:00Z`);
      const days = Math.round((Date.parse(`${end}T00:00:00Z`) - t0) / DAY_MS) + 1;
      return Array.from({ length: Math.max(1, Math.ceil(days / 7)) }, (_, i) => ({
        week: i + 1,
        startISO: isoDay(new Date(t0 + i * 7 * DAY_MS)),
        endISO: isoDay(new Date(t0 + (i * 7 + 6) * DAY_MS)),
        focus: "Practice",
        kind: "practice" as const,
        practice: true,
      }));
    }
  }
  return SEASON_WEEKS;
}

/// Weeks a team practices, and weeks it plays an ACP match.
export const practiceWeeks = (weeks: WeekPlan[]) => weeks.filter((w) => w.kind !== "break" && (w.practice ?? w.kind === "practice"));
export const leagueWeeks = (weeks: WeekPlan[]) => weeks.filter((w) => w.kind === "league");

/// The date a weekday falls on inside a week (noon UTC), or null if the week
/// doesn't contain it. "MON".."SUN".
export function dateInWeek(w: WeekPlan, dayOfWeek: string): Date | null {
  const target = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"].indexOf(dayOfWeek);
  if (target < 0) return null;
  const end = Date.parse(`${w.endISO}T12:00:00Z`);
  for (let t = Date.parse(`${w.startISO}T12:00:00Z`); t <= end; t += DAY_MS) {
    if (new Date(t).getUTCDay() === target) return new Date(t);
  }
  return null;
}

/// Season structure: practice weeks 1–6, then ACP league weeks 7–11 (§2.6).
export const PRACTICE_WEEKS = 6;
export const FIRST_LEAGUE_WEEK = PRACTICE_WEEKS + 1; // 7

/// Present a fixture's stored week as its SEASON week. Fixtures store the league
/// round (1..5); the season numbers those rounds 7..11 (they follow the six
/// practice weeks). Values already in league range pass through unchanged.
/// Rotation fixtures (Spring 2027 on) are numbered by ACP league week, 1–5, and
/// are shown that way.
export function leagueWeekLabel(fixtureWeek: number, matchType?: string | null): number {
  if (matchType === "ROTATION_6") return fixtureWeek;
  return fixtureWeek >= FIRST_LEAGUE_WEEK ? fixtureWeek : fixtureWeek + PRACTICE_WEEKS;
}

/// "Week 7" for Fall, "League week 1" for a rotation match — whose season week
/// has a different number.
export function leagueWeekText(fixtureWeek: number, matchType?: string | null): string {
  return `${matchType === "ROTATION_6" ? "League week" : "Week"} ${leagueWeekLabel(fixtureWeek, matchType)}`;
}

/// The anchor date for league night 1 — the week of Oct 26 (season week 7),
/// taken from the template so fixtures are dated from the league start, not the
/// practice-season start.
export function leagueStartDate(): Date {
  const w = SEASON_WEEKS.find((x) => x.kind === "league");
  return new Date(`${w?.startISO ?? "2026-10-26"}T12:00:00Z`);
}

/// The weeks to show for a season: its stored, edited calendar if it has one,
/// otherwise the standard template. Accepts the raw Season.calendar JSON value.
export function getSeasonWeeks(calendar: unknown): WeekPlan[] {
  if (!Array.isArray(calendar)) return SEASON_WEEKS;
  const kinds: WeekKind[] = ["practice", "league", "break", "championship"];
  const rows = calendar
    .filter((w): w is Record<string, unknown> => !!w && typeof w === "object")
    .filter((w) => typeof w.startISO === "string" && typeof w.endISO === "string")
    .map((w) => ({
      week: typeof w.week === "number" ? w.week : null,
      startISO: String(w.startISO),
      endISO: String(w.endISO),
      focus: String(w.focus ?? ""),
      milestone: w.milestone ? String(w.milestone) : undefined,
      kind: kinds.includes(w.kind as WeekKind) ? (w.kind as WeekKind) : "practice",
      ...(typeof w.practice === "boolean" ? { practice: w.practice } : {}),
    }));
  return rows.length ? rows : SEASON_WEEKS;
}

/// Dark days when nothing may be scheduled: the whole Thanksgiving week and the
/// Dec 5–6 weekend. Compared on the stored (UTC) calendar date.
export function isSeasonDark(d: Date): boolean {
  const y = d.getUTCFullYear();
  if (y !== SEASON_YEAR) return false;
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  if (m === 10 && day >= 23 && day <= 29) return true; // Thanksgiving week, Nov 23–29
  if (m === 11 && (day === 5 || day === 6)) return true; // Dec 5–6 weekend
  return false;
}

/// Status of a week relative to `now` — for the "you are here" highlight.
export type WeekStatus = "past" | "current" | "upcoming";
export function weekStatus(w: WeekPlan, now: Date): WeekStatus {
  const start = new Date(`${w.startISO}T00:00:00Z`).getTime();
  const end = new Date(`${w.endISO}T23:59:59Z`).getTime();
  const t = now.getTime();
  if (t < start) return "upcoming";
  if (t > end) return "past";
  return "current";
}
