// Standings computation (§12). The method isn't finalized (matches won, lines
// won, games won, or points differential), so we store results at game level
// and compute standings here — any method can be swapped in without re-entry.
// Forfeits are recorded 3–0 in the standings but NEVER submitted to DUPR.

import { ROTATION_GAMES, ROTATION_TYPE } from "./rotation";

export type GameResult = { homeScore: number; awayScore: number; isCounting: boolean };
export type LineResult = { lineNumber: number; games: GameResult[]; isCounting: boolean };

export type FixtureResult = {
  homeTeamId: string | null;
  awayTeamId: string | null;
  status: string; // SCHEDULED | COMPLETED | FORFEITED ...
  forfeitedById: string | null;
  /// ROTATION_6 matches forfeit as six games, not three lines.
  matchType?: string | null;
  lines: LineResult[];
};

export type TeamStanding = {
  teamId: string;
  played: number;
  matchesWon: number;
  matchesLost: number;
  /// Level on lines/games (3–3 in a rotation match). Fall ranking ignores it.
  matchesTied: number;
  linesWon: number;
  linesLost: number;
  gamesWon: number;
  gamesLost: number;
  /// Points scored / conceded across COUNTING lines only (the top three). Line 4
  /// is an exhibition — played and scored, but excluded from every tally here.
  pointsFor: number;
  pointsAgainst: number;
  /// Games actually played and scored — a forfeit's games aren't, so they stay
  /// out of the average point differential.
  gamesScored: number;
  forfeits: number;
  points: number; // matches won (default method) — tiebreakers layered on
};

/// Winner of a line = whoever won more games in it. Works for a single game to
/// 11 (1–0) and for a best-of-three (2–1 / 2–0) alike.
function winnerOfLine(line: LineResult): "HOME" | "AWAY" | null {
  let h = 0;
  let a = 0;
  for (const g of line.games) {
    if (g.homeScore > g.awayScore) h++;
    else if (g.awayScore > g.homeScore) a++;
  }
  if (h > a) return "HOME";
  if (a > h) return "AWAY";
  return null;
}

export function blankStanding(teamId: string): TeamStanding {
  return {
    teamId, played: 0, matchesWon: 0, matchesLost: 0, matchesTied: 0, linesWon: 0, linesLost: 0,
    gamesWon: 0, gamesLost: 0, pointsFor: 0, pointsAgainst: 0, gamesScored: 0, forfeits: 0, points: 0,
  };
}

/// Point differential across counting lines (positive = scored more than
/// conceded). The primary strength-of-result tiebreaker below matches won.
export function pointDiff(s: TeamStanding): number {
  return s.pointsFor - s.pointsAgainst;
}

export function computeStandings(fixtures: FixtureResult[]): TeamStanding[] {
  const table = new Map<string, TeamStanding>();
  const get = (id: string) => {
    if (!table.has(id)) table.set(id, blankStanding(id));
    return table.get(id)!;
  };

  for (const fx of fixtures) {
    if (!fx.homeTeamId || !fx.awayTeamId) continue;
    const home = get(fx.homeTeamId);
    const away = get(fx.awayTeamId);

    if (fx.status === "FORFEITED") {
      // 3–0 to the non-forfeiting team; excluded from DUPR upstream.
      const loser = fx.forfeitedById;
      const winnerTeam = loser === fx.homeTeamId ? away : home;
      const loserTeam = loser === fx.homeTeamId ? home : away;
      winnerTeam.played++; loserTeam.played++;
      winnerTeam.matchesWon++; loserTeam.matchesLost++;
      const lines = fx.matchType === ROTATION_TYPE ? ROTATION_GAMES : 3;
      winnerTeam.linesWon += lines; loserTeam.linesLost += lines;
      if (fx.matchType === ROTATION_TYPE) { winnerTeam.gamesWon += lines; loserTeam.gamesLost += lines; }
      winnerTeam.points += 1;
      loserTeam.forfeits++;
      continue;
    }
    if (fx.status !== "COMPLETED") continue;

    home.played++; away.played++;
    let homeLines = 0;
    let awayLines = 0;
    for (const line of fx.lines) {
      // Line 4 is an exhibition — played and scored, but it counts toward
      // NOTHING: not the match result, not games, not point differential.
      if (!line.isCounting) continue;
      for (const g of line.games) {
        home.gamesScored++; away.gamesScored++;
        home.pointsFor += g.homeScore; home.pointsAgainst += g.awayScore;
        away.pointsFor += g.awayScore; away.pointsAgainst += g.homeScore;
        if (g.homeScore > g.awayScore) { home.gamesWon++; away.gamesLost++; }
        else if (g.awayScore > g.homeScore) { away.gamesWon++; home.gamesLost++; }
      }
      const w = winnerOfLine(line);
      if (w === "HOME") { home.linesWon++; away.linesLost++; homeLines++; }
      else if (w === "AWAY") { away.linesWon++; home.linesLost++; awayLines++; }
    }
    if (homeLines > awayLines) { home.matchesWon++; away.matchesLost++; home.points += 1; }
    else if (awayLines > homeLines) { away.matchesWon++; home.matchesLost++; away.points += 1; }
    else if (homeLines) { home.matchesTied++; away.matchesTied++; }
  }

  return [...table.values()].sort(
    (a, b) =>
      b.points - a.points ||
      (b.linesWon - b.linesLost) - (a.linesWon - a.linesLost) ||
      pointDiff(b) - pointDiff(a) ||
      b.linesWon - a.linesWon
  );
}

/// Average point differential per game played.
export const avgDiff = (s: TeamStanding): number => (s.gamesScored ? pointDiff(s) / s.gamesScored : 0);
/// Share of games won, 0–1.
export const gameWinPct = (s: TeamStanding): number => (s.gamesWon + s.gamesLost ? s.gamesWon / (s.gamesWon + s.gamesLost) : 0);

/**
 * Rank one division the way purepickleball.com/acp publishes it: total games won
 * (or share of games won when teams have played unequal numbers), then
 * head-to-head games where every tied team has met the others equally often, then
 * average point differential per game. Teams still level after that are returned
 * in `review` — the Commissioner decides, not the software.
 */
export function rankRotation<T extends TeamStanding>(rows: T[], fixtures: FixtureResult[]): { rows: T[]; review: Set<string> } {
  const review = new Set<string>();
  const EPS = 1e-9;
  const total = (s: TeamStanding) => s.gamesWon + s.gamesLost;
  const equalGames = new Set(rows.map(total)).size <= 1;
  const primary = (s: TeamStanding) => (equalGames ? s.gamesWon : gameWinPct(s));

  const cluster = (list: T[], score: (s: T) => number): T[][] => {
    const sorted = [...list].sort((a, b) => score(b) - score(a));
    const out: T[][] = [];
    for (const r of sorted) {
      const last = out[out.length - 1];
      if (last && Math.abs(score(last[0]) - score(r)) < EPS) last.push(r);
      else out.push([r]);
    }
    return out;
  };

  const headToHead = (tied: T[]): Map<string, number> | null => {
    const ids = new Set(tied.map((t) => t.teamId));
    const won = new Map(tied.map((t) => [t.teamId, 0]));
    const met = new Map<string, number>();
    for (const f of fixtures) {
      const { homeTeamId: h, awayTeamId: a } = f;
      if (!h || !a || !ids.has(h) || !ids.has(a) || f.status !== "COMPLETED") continue;
      const k = [h, a].sort().join("|");
      for (const l of f.lines) for (const g of l.games) {
        if (!l.isCounting || g.homeScore === g.awayScore) continue;
        met.set(k, (met.get(k) ?? 0) + 1);
        const w = g.homeScore > g.awayScore ? h : a;
        won.set(w, won.get(w)! + 1);
      }
    }
    const counts = new Set(met.values());
    const comparable = met.size === (tied.length * (tied.length - 1)) / 2 && counts.size === 1;
    return comparable ? won : null;
  };

  const ranked: T[] = [];
  for (const byGames of cluster(rows, primary)) {
    if (byGames.length === 1) { ranked.push(byGames[0]); continue; }
    const h2h = headToHead(byGames);
    for (const byH2h of h2h ? cluster(byGames, (r) => h2h.get(r.teamId)!) : [byGames]) {
      for (const byDiff of cluster(byH2h, avgDiff)) {
        // Teams that haven't played yet are level because nothing has happened.
        const played = byDiff.filter((r) => r.played > 0);
        if (played.length > 1) played.forEach((r) => review.add(r.teamId));
        ranked.push(...byDiff);
      }
    }
  }
  return { rows: ranked, review };
}
