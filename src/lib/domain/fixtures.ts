// Fixture generation (§14). Round-robin across five league weeks from the week
// of October 26. No matches the weekend of December 5–6, and Thanksgiving week
// is dark. Minimum four teams per division (consolidate adjacent bands where a
// division is short — surfaced as a warning here, enacted by staff).
import { isSeasonDark } from "./seasonCalendar";

const LEAGUE_WEEKS = 5;

export type RRPair = { homeId: string | null; awayId: string | null };

/**
 * Circle-method round robin. Returns one array of pairings per round. With an
 * odd number of teams a bye (null) rotates through.
 */
export function roundRobin(teamIds: string[]): RRPair[][] {
  const ids = [...teamIds];
  if (ids.length % 2 === 1) ids.push("BYE");
  const n = ids.length;
  const rounds: RRPair[][] = [];
  const arr = [...ids];

  for (let r = 0; r < n - 1; r++) {
    const pairs: RRPair[] = [];
    for (let i = 0; i < n / 2; i++) {
      const a = arr[i];
      const b = arr[n - 1 - i];
      const homeId = a === "BYE" ? null : a;
      const awayId = b === "BYE" ? null : b;
      // Alternate home/away by round for fairness.
      if (r % 2 === 0) pairs.push({ homeId, awayId });
      else pairs.push({ homeId: awayId, awayId: homeId });
    }
    rounds.push(pairs);
    // Rotate all but the first element.
    arr.splice(1, 0, arr.pop()!);
  }
  return rounds;
}

function isSameDay(a: Date, b: Date) {
  return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate();
}

/**
 * Produce up to five weekly league dates starting from `start`, skipping
 * blackout dates and the Dec 5–6 weekend. Rescheduled fixtures also may not land
 * on those dates — the same guard is reused when rebooking.
 */
export function leagueWeekDates(start: Date, blackouts: Date[], count = LEAGUE_WEEKS): Date[] {
  const dates: Date[] = [];
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate(), 12, 0, 0));
  let guard = 0;
  while (dates.length < count && guard++ < 60) {
    const blocked = blackouts.some((b) => isSameDay(b, cursor)) || isSeasonDark(cursor);
    if (!blocked) dates.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 7);
  }
  return dates;
}

export function divisionMeetsMinimum(teamCount: number): boolean {
  return teamCount >= 4;
}

/**
 * A home-and-away schedule: one match a week per team for `weeks` weeks. Teams
 * meet everyone once before any rematch, a rematch swaps the home side, and home
 * matches come out even (a team is never more than one home match ahead or
 * behind). With an odd number of teams one sits out each week.
 */
export function homeAwaySchedule(teamIds: string[], weeks: number): { homeId: string; awayId: string }[][] {
  if (teamIds.length < 2) return [];
  const base = roundRobin(teamIds);
  const rounds = Array.from({ length: weeks }, (_, w) =>
    base[w % base.length].filter((p): p is { homeId: string; awayId: string } => !!p.homeId && !!p.awayId)
  );

  // Each pair's meetings alternate home sides, so only a pair that meets an odd
  // number of times tips anyone's balance: `first` hosts one extra.
  type Pair = { first: string; second: string; meetings: number };
  const pairs = new Map<string, Pair>();
  const keyOf = (a: string, b: string) => [a, b].sort().join("|");
  for (const round of rounds) for (const p of round) {
    const k = keyOf(p.homeId, p.awayId);
    const cur = pairs.get(k);
    if (cur) cur.meetings++;
    else pairs.set(k, { first: p.homeId, second: p.awayId, meetings: 1 });
  }
  const odd = [...pairs.values()].filter((p) => p.meetings % 2 === 1);
  const diff = new Map(teamIds.map((id) => [id, 0]));
  for (const p of odd) {
    diff.set(p.first, diff.get(p.first)! + 1);
    diff.set(p.second, diff.get(p.second)! - 1);
  }
  // Move a surplus home match along a chain of pairs to a team that is short.
  for (let guard = 0; guard < 500; guard++) {
    const over = teamIds.find((id) => diff.get(id)! >= 2);
    const under = over ? undefined : teamIds.find((id) => diff.get(id)! <= -2);
    const start = over ?? under;
    if (!start) break;
    const via = new Map<string, Pair>();
    const seen = new Set([start]);
    const queue = [start];
    let end: string | null = null;
    while (queue.length && !end) {
      const at = queue.shift()!;
      for (const p of odd) {
        const next = over ? (p.first === at ? p.second : null) : p.second === at ? p.first : null;
        if (!next || seen.has(next)) continue;
        seen.add(next);
        via.set(next, p);
        if (over ? diff.get(next)! < 0 : diff.get(next)! > 0) { end = next; break; }
        queue.push(next);
      }
    }
    if (!end) break;
    for (let at = end; at !== start; ) {
      const p = via.get(at)!;
      const prev = p.first === at ? p.second : p.first;
      [p.first, p.second] = [p.second, p.first];
      at = prev;
    }
    diff.set(start, diff.get(start)! + (over ? -2 : 2));
    diff.set(end, diff.get(end)! + (over ? 2 : -2));
  }

  const met = new Map<string, number>();
  return rounds.map((round) => round.map((m) => {
    const k = keyOf(m.homeId, m.awayId);
    const p = pairs.get(k)!;
    const n = met.get(k) ?? 0;
    met.set(k, n + 1);
    return n % 2 === 0 ? { homeId: p.first, awayId: p.second } : { homeId: p.second, awayId: p.first };
  }));
}

export { LEAGUE_WEEKS };
