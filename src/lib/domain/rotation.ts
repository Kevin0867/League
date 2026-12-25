// The ACP rotation match (Spring 2027 on), as published at purepickleball.com/acp.
// Each team submits four players numbered 1–4. Three rounds run on two courts, so
// every player partners each teammate once; each round's pair meets the pair
// holding the same numbers on the other team. Six games, side-out scoring to 11,
// win by 2. Most games wins the match; 3–3 is a tie. Two courts, two hours.

export const ROTATION_TYPE = "ROTATION_6";
export const ROTATION_COURTS = 2;
export const ROTATION_MINUTES = 120;
export const ROTATION_GAMES = 6;
export const SQUAD_SIZE = 4;
/// A player must have played this many regular-season matches to play in the
/// championships.
export const MIN_MATCHES_FOR_CHAMPIONSHIP = 3;

export type RotationSlot = { line: number; round: number; court: number; players: [number, number] };

export const ROTATION_SLOTS: RotationSlot[] = [
  { line: 1, round: 1, court: 1, players: [1, 2] },
  { line: 2, round: 1, court: 2, players: [3, 4] },
  { line: 3, round: 2, court: 1, players: [1, 3] },
  { line: 4, round: 2, court: 2, players: [2, 4] },
  { line: 5, round: 3, court: 1, players: [1, 4] },
  { line: 6, round: 3, court: 2, players: [2, 3] },
];

export const rotationLabel = (s: RotationSlot) => `Round ${s.round} · Court ${s.court}`;

/// Scoring stored on every rotation fixture.
export const ROTATION_SCORING = { serveType: "SIDE_OUT", pointsTo: 11, winByTwo: true, freezeAt: null, gamesToWin: 1 } as const;

/// Why a game score can't be right, or null if it's a finished game to `to`,
/// win by 2: the winner reaches at least 11, by 2, and only passes 11 to win by
/// exactly 2.
export function gameScoreError(home: number, away: number, to = 11): string | null {
  if (![home, away].every((n) => Number.isInteger(n) && n >= 0)) return "scores must be whole numbers";
  const hi = Math.max(home, away);
  const lo = Math.min(home, away);
  if (hi < to) return `the winner needs at least ${to}`;
  if (hi - lo < 2) return "a game is won by 2";
  if (hi > to && hi - lo !== 2) return `past ${to}, a game ends as soon as someone leads by 2`;
  return null;
}

type LinePlayers = {
  lineNumber: number;
  homePlayer1Id: string | null; homePlayer2Id: string | null;
  awayPlayer1Id: string | null; awayPlayer2Id: string | null;
};

/// The four players a side submitted, in number order, read back off round 1
/// (1&2 on court 1, 3&4 on court 2). Null where a number isn't filled.
export function rotationLineup(lines: LinePlayers[], side: "HOME" | "AWAY"): (string | null)[] {
  const pair = (n: number): (string | null)[] => {
    const l = lines.find((x) => x.lineNumber === n);
    return side === "HOME" ? [l?.homePlayer1Id ?? null, l?.homePlayer2Id ?? null] : [l?.awayPlayer1Id ?? null, l?.awayPlayer2Id ?? null];
  };
  return [...pair(1), ...pair(2)];
}

/// The player ids each line gets for one side's numbered line-up.
export function rotationPairs(four: (string | null)[]): Map<number, [string | null, string | null]> {
  return new Map(ROTATION_SLOTS.map((s) => [s.line, [four[s.players[0] - 1] ?? null, four[s.players[1] - 1] ?? null]]));
}

/// Players an Academy team is planned for unless it says otherwise.
export const ACADEMY_TEAM_SIZE = 8;

/// How many 4-player ACP teams an Academy team of this planned size enters: two
/// for a full team of 8, one for a smaller one. From the plan, not today's roster,
/// so matches can be booked before anyone has signed up.
export function squadsForCapacity(capacity: number | null | undefined): 1 | 2 {
  return (capacity && capacity > 0 ? capacity : ACADEMY_TEAM_SIZE) >= SQUAD_SIZE * 2 ? 2 : 1;
}

/// Split a roster into `count` squads by rating: with two, the top four are Team A
/// and everyone else is Team B. Ties keep their order; a player with no rating
/// ranks last. Works for any roster size, including none.
export function splitSquads<T extends { rating: number | null }>(players: T[], count: number): T[][] {
  const ranked = [...players].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
  if (count < 2) return [ranked];
  return [ranked.slice(0, SQUAD_SIZE), ranked.slice(SQUAD_SIZE)];
}

/// How many matches each player has toward championship eligibility: every completed
/// one they appeared in, for any team (a substitute's matches count, and so do those
/// from before a move between Teams A and B), plus any the other team forfeited when
/// they were in the line-up, ready to play. Pass one season's matches.
export function matchesPlayedByPlayer(
  fixtures: { status: string; forfeitedById?: string | null; homeTeamId: string | null; awayTeamId: string | null; lines: LinePlayers[] }[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of fixtures) {
    if (f.status !== "COMPLETED" && !(f.status === "FORFEITED" && f.forfeitedById)) continue;
    const played = new Set<string>();
    for (const l of f.lines) {
      if (f.status === "COMPLETED" || f.forfeitedById !== f.homeTeamId) for (const id of [l.homePlayer1Id, l.homePlayer2Id]) if (id) played.add(id);
      if (f.status === "COMPLETED" || f.forfeitedById !== f.awayTeamId) for (const id of [l.awayPlayer1Id, l.awayPlayer2Id]) if (id) played.add(id);
    }
    for (const id of played) out.set(id, (out.get(id) ?? 0) + 1);
  }
  return out;
}
