// The flat league leaderboard — the single ladder behind the console League hub
// and the public standings page. Built on the same computeStandings() the
// championship bracket seeds from, so the ladder a coach sees and the seeds a
// bracket draws never diverge. Ranked over the explicit league roster
// (LeagueTeam), not grouped by division.
import { prisma } from "@/lib/db";
import { blankStanding, computeStandings, pointDiff, rankRotation, type FixtureResult, type TeamStanding } from "@/lib/domain/standings";
import { teamDisplayName, teamSlug } from "@/lib/domain/teamName";
import { isRotation } from "@/lib/domain/seasonCalendar";
import { bracketKeyForTeam, bracketLabel, bracketSortKey } from "@/lib/domain/bracketGroups";

/// `review` = level with another team on every published tie-breaker, so the
/// Commissioner decides. Only a rotation season sets it.
export type LeagueStandingRow = TeamStanding & { teamName: string; teamSlug: string; review?: boolean };

/// Rank rows by the season's own method: rotation seasons use the published
/// games-won order, line-based seasons keep the Fall order.
function rankBySeason(rows: LeagueStandingRow[], fixtures: FixtureResult[], rotation: boolean): LeagueStandingRow[] {
  const byName = [...rows].sort((a, b) => a.teamName.localeCompare(b.teamName));
  if (!rotation) return byName.sort(rankRows);
  const { rows: ranked, review } = rankRotation(byName, fixtures);
  return ranked.map((r) => ({ ...r, review: review.has(r.teamId) }));
}

// Ranking: match points, then line differential, then point differential across
// counting lines, then lines won, then name. Line 4 never enters any of these
// (computeStandings drops it).
function rankRows(a: LeagueStandingRow, b: LeagueStandingRow): number {
  return (
    b.points - a.points ||
    (b.linesWon - b.linesLost) - (a.linesWon - a.linesLost) ||
    pointDiff(b) - pointDiff(a) ||
    b.linesWon - a.linesWon ||
    a.teamName.localeCompare(b.teamName)
  );
}

/// Flat league leaderboard over the explicit league roster (LeagueTeam).
/// Whichever published teams an admin added play a single round-robin and share
/// one leaderboard. Teams with no games yet appear at the bottom, 0 across.
export async function leagueStandingsFlat(seasonId: string): Promise<LeagueStandingRow[]> {
  const [season, entries, fixtures] = await Promise.all([
    prisma.season.findUnique({ where: { id: seasonId }, select: { matchFormat: true } }),
    prisma.leagueTeam.findMany({
      where: { seasonId },
      include: {
        team: { select: { id: true, name: true, club: true, market: true, divisionCode: true, color: true } },
      },
    }),
    prisma.fixture.findMany({
      where: { seasonId },
      include: { lines: { include: { games: true } } },
    }),
  ]);

  // Names are ALWAYS rendered from the stored parts (§6), never the legacy
  // concatenated `name` string, so any part change propagates here at once.
  const identity = new Map(
    entries.map((e) => [
      e.team.id,
      { name: teamDisplayName(e.team) || e.team.name, slug: teamSlug(e.team) },
    ])
  );

  const fixtureResults: FixtureResult[] = fixtures.map((f) => ({
    homeTeamId: f.homeTeamId,
    awayTeamId: f.awayTeamId,
    status: f.status,
    forfeitedById: f.forfeitedById,
    matchType: f.matchType,
    lines: f.lines.map((l) => ({
      lineNumber: l.lineNumber,
      isCounting: l.isCounting,
      games: l.games.map((g) => ({ homeScore: g.homeScore, awayScore: g.awayScore, isCounting: l.isCounting })),
    })),
  }));

  const standings = computeStandings(fixtureResults);
  const ranked = new Map(standings.map((s) => [s.teamId, s]));

  const rows = entries
    .map((e) => ({
      ...(ranked.get(e.team.id) ?? blankStanding(e.team.id)),
      teamName: identity.get(e.team.id)?.name ?? "—",
      teamSlug: identity.get(e.team.id)?.slug ?? "",
    }));
  return rankBySeason(rows, fixtureResults, isRotation(season));
}

export type LeagueDivisionStandings = { key: string; label: string; rows: LeagueStandingRow[] };

/// The league leaderboard SPLIT BY BRACKET (gender + level) — each group is its
/// own competition (all 3.0 women ranked together, etc.), matching how fixtures
/// are generated. Groups are ordered Men's → Women's → youth → Unassigned.
export async function leagueStandingsByDivision(seasonId: string): Promise<LeagueDivisionStandings[]> {
  const [season, entries, fixtures] = await Promise.all([
    prisma.season.findUnique({ where: { id: seasonId }, select: { matchFormat: true } }),
    prisma.leagueTeam.findMany({
      where: { seasonId },
      include: {
        team: { select: { id: true, name: true, club: true, market: true, divisionCode: true, color: true, gender: true, levelBand: true, division: { select: { name: true } } } },
      },
    }),
    prisma.fixture.findMany({ where: { seasonId }, include: { lines: { include: { games: true } } } }),
  ]);

  const identity = new Map(entries.map((e) => [e.team.id, { name: teamDisplayName(e.team) || e.team.name, slug: teamSlug(e.team) }]));
  const keyByTeam = new Map(entries.map((e) => [e.team.id, bracketKeyForTeam(e.team)]));

  const fixtureResults: FixtureResult[] = fixtures.map((f) => ({
    homeTeamId: f.homeTeamId,
    awayTeamId: f.awayTeamId,
    status: f.status,
    forfeitedById: f.forfeitedById,
    matchType: f.matchType,
    lines: f.lines.map((l) => ({
      lineNumber: l.lineNumber,
      isCounting: l.isCounting,
      games: l.games.map((g) => ({ homeScore: g.homeScore, awayScore: g.awayScore, isCounting: l.isCounting })),
    })),
  }));
  const ranked = new Map(computeStandings(fixtureResults).map((s) => [s.teamId, s]));

  const groups = new Map<string, LeagueStandingRow[]>();
  for (const e of entries) {
    const key = keyByTeam.get(e.team.id) ?? "UNASSIGNED";
    const row: LeagueStandingRow = {
      ...(ranked.get(e.team.id) ?? blankStanding(e.team.id)),
      teamName: identity.get(e.team.id)?.name ?? "—",
      teamSlug: identity.get(e.team.id)?.slug ?? "",
    };
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(row);
  }

  return [...groups.entries()]
    .map(([key, rows]) => ({ key, label: bracketLabel(key), rows: rankBySeason(rows, fixtureResults, isRotation(season)) }))
    .sort((a, b) => {
      const ka = bracketSortKey(a.key), kb = bracketSortKey(b.key);
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
    });
}
