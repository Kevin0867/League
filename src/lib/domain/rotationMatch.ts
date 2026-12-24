import "server-only";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { deriveDivisionCode, teamDisplayName } from "@/lib/domain/teamName";
import { homeAwaySchedule } from "@/lib/domain/fixtures";
import { groupTeamsIntoBrackets } from "@/lib/domain/bracketGroups";
import { addMinutesHHMM, isCourtTimeFree, toMin } from "@/lib/domain/courtHold";
import { dateInWeek, leagueWeeks, seasonWeeks, type SeasonDates } from "@/lib/domain/seasonCalendar";
import {
  ROTATION_COURTS, ROTATION_MINUTES, ROTATION_SCORING, ROTATION_SLOTS, ROTATION_TYPE,
  SQUAD_SIZE, rotationLabel, rotationPairs, splitSquads,
} from "@/lib/domain/rotation";

// Database work behind the Spring 2027 ACP format: drawing 4-player squads from
// the 8-player Academy teams, scheduling their home-and-away matches, and keeping
// each match's six lines in step with the submitted line-ups.

/** Teams this person runs on match night: the ones they coach, and any outside
 *  team they are the contact (captain) for. */
export async function matchTeamIdsForPerson(personId: string | null | undefined): Promise<string[]> {
  if (!personId) return [];
  const teams = await prisma.team.findMany({
    where: { OR: [{ teamContactId: personId }, { coach: { personId } }, { assistantCoaches: { some: { coach: { personId } } } }] },
    select: { id: true },
  });
  return teams.map((t) => t.id);
}

/** Make sure a rotation match has its six lines (three rounds × two courts). */
export async function ensureRotationLines(fixtureId: string): Promise<void> {
  await prisma.lineMatchup.createMany({
    data: ROTATION_SLOTS.map((s) => ({ fixtureId, lineNumber: s.line, isCounting: true, category: "OPEN", rank: s.line, label: rotationLabel(s) })),
    skipDuplicates: true,
  });
}

/** Write one side's four numbered players into the six lines. */
export async function writeRotationLineup(fixtureId: string, side: "HOME" | "AWAY", four: (string | null)[]): Promise<void> {
  await ensureRotationLines(fixtureId);
  await prisma.$transaction(
    [...rotationPairs(four)].map(([lineNumber, [a, b]]) =>
      prisma.lineMatchup.update({
        where: { fixtureId_lineNumber: { fixtureId, lineNumber } },
        data: side === "HOME" ? { homePlayer1Id: a, homePlayer2Id: b } : { awayPlayer1Id: a, awayPlayer2Id: b },
      })
    )
  );
}

export type SquadSync = { teamsRead: number; created: number; added: number; removed: number; short: string[]; tooFew: string[] };

/**
 * Create the ACP squads for a rotation season from its Academy season's teams:
 * two balanced 4-player squads from a full team of 8, one from a team of 4–7.
 * Safe to run again after rosters change — players who joined go to the smaller
 * squad, players who left come off, and nobody already placed is moved, except
 * when a team first reaches 8 and its single squad is split in two.
 */
export async function syncSquads(acpSeasonId: string, actorId: string): Promise<SquadSync | null> {
  const acp = await prisma.season.findUnique({ where: { id: acpSeasonId }, include: { divisions: true } });
  if (!acp) return null;
  const academy = await prisma.season.findFirst({
    where: { program: "PURE_ACADEMY", isTest: acp.isTest, matchFormat: "ROTATION", startDate: { lte: acp.endDate }, endDate: { gte: acp.startDate } },
    orderBy: { startDate: "desc" },
    select: { id: true },
  });
  const out: SquadSync = { teamsRead: 0, created: 0, added: 0, removed: 0, short: [], tooFew: [] };
  if (!academy) return out;

  const parents = await prisma.team.findMany({
    where: { seasonId: academy.id, origin: "PURE_ACADEMY", isTest: acp.isTest },
    include: {
      members: { include: { person: { select: { duprRating: true } } }, orderBy: { joinedAt: "asc" } },
      assistantCoaches: true,
      division: { select: { name: true } },
    },
    orderBy: { name: "asc" },
  });
  out.teamsRead = parents.length;
  const divisionByName = new Map(acp.divisions.map((d) => [d.name, d.id]));

  for (const p of parents) {
    const roster = p.members.filter((m) => m.roleOnTeam !== "ASSISTANT").map((m) => ({ id: m.personId, role: m.roleOnTeam, rating: m.person.duprRating }));
    const roleOf = new Map(roster.map((r) => [r.id, r.role]));
    if (roster.length < SQUAD_SIZE) out.tooFew.push(p.name);
    else if (roster.length < SQUAD_SIZE * 2) out.short.push(p.name);

    const newSquad = async (letter: string, people: { id: string }[]) => {
      const parts = {
        club: p.club, market: p.market,
        divisionCode: p.divisionCode ?? deriveDivisionCode(p.division?.name, p.levelBand),
        color: [p.color, letter].filter(Boolean).join(" "),
      };
      const squad = await prisma.team.create({
        data: {
          ...parts, name: teamDisplayName(parts), seasonId: acp.id, origin: "ACP_SQUAD", parentTeamId: p.id, isTest: p.isTest,
          divisionId: (p.division && divisionByName.get(p.division.name)) ?? null,
          levelBand: p.levelBand, gender: p.gender, coachId: p.coachId, teamContactId: p.teamContactId, facilityId: p.facilityId,
          members: { create: people.map((x) => ({ personId: x.id, roleOnTeam: roleOf.get(x.id) ?? "PLAYER" })) },
          assistantCoaches: { create: p.assistantCoaches.map((a) => ({ coachId: a.coachId })) },
          leagueEntries: { create: { seasonId: acp.id } },
        },
      });
      out.created++;
      await audit({ actorId, entityType: "Team", entityId: squad.id, action: "acp.squad.create", summary: `Created ${squad.name} from ${p.name} (${people.length} players)` });
    };

    const squads = await prisma.team.findMany({ where: { parentTeamId: p.id, seasonId: acp.id }, include: { members: true }, orderBy: { createdAt: "asc" } });
    if (!squads.length) {
      const split = splitSquads(roster);
      for (let i = 0; i < split.length; i++) await newSquad(["A", "B"][i], split[i]);
      continue;
    }

    // Already drawn — bring the squads back in line with the Academy roster.
    const onSquad = new Set(squads.flatMap((s) => s.members.map((m) => m.personId)));
    const gone = [...onSquad].filter((id) => !roleOf.has(id));
    if (gone.length) {
      const r = await prisma.teamMember.deleteMany({ where: { teamId: { in: squads.map((s) => s.id) }, personId: { in: gone } } });
      out.removed += r.count;
    }
    const missing = roster.filter((r) => !onSquad.has(r.id));
    out.added += missing.length;
    if (squads.length === 1 && roster.length >= SQUAD_SIZE * 2) {
      const [a, b] = splitSquads(roster);
      await prisma.teamMember.deleteMany({ where: { teamId: squads[0].id } });
      await prisma.teamMember.createMany({ data: a.map((x) => ({ teamId: squads[0].id, personId: x.id, roleOnTeam: x.role })) });
      await newSquad("B", b);
      continue;
    }
    const size = new Map(squads.map((s) => [s.id, s.members.filter((m) => roleOf.has(m.personId)).length]));
    for (const m of missing) {
      const smallest = [...size].sort((x, y) => x[1] - y[1])[0][0];
      await prisma.teamMember.create({ data: { teamId: smallest, personId: m.id, roleOnTeam: m.role } });
      size.set(smallest, size.get(smallest)! + 1);
    }
  }
  return out;
}

export type RotationScheduleResult = {
  created: number; brackets: number; skipped: string[]; byes: string[];
  moved: number; noCourt: number; fewCourtMatches: number; fewCourts: string[]; noFacility: number;
};

/**
 * Five weeks of home-and-away matches for every bracket in a rotation season, at
 * the home team's venue. When its courts are taken at the chosen time the match
 * moves 2, then 4, hours later (then 2 earlier) the same day; if nothing is free
 * the match is still created with the location left open, and counted so an admin
 * can place it.
 */
export async function generateRotationFixtures(
  season: SeasonDates & { id: string },
  opts: { day: string; time: string },
): Promise<RotationScheduleResult> {
  const weeks = leagueWeeks(seasonWeeks(season));
  const entries = await prisma.leagueTeam.findMany({
    where: { seasonId: season.id },
    include: { team: { select: { id: true, name: true, facilityId: true, parentTeamId: true, divisionCode: true, gender: true, levelBand: true, division: { select: { name: true } } } } },
    orderBy: { team: { name: "asc" } },
  });
  const teamById = new Map(entries.map((e) => [e.team.id, e.team]));
  const groups = groupTeamsIntoBrackets(entries.map((e) => e.team));
  const playable = groups.filter((g) => g.teams.length >= 2);

  const [facilities, parents, closed] = await Promise.all([
    prisma.facility.findMany({ select: { id: true, name: true, courtCount: true } }),
    prisma.team.findMany({
      where: { id: { in: entries.map((e) => e.team.parentTeamId).filter((x): x is string => !!x) } },
      select: { id: true, dayOfWeek: true, startTime: true },
    }),
    prisma.blackoutDate.findMany({ where: { facilityId: null }, select: { date: true } }),
  ]);
  const facilityById = new Map(facilities.map((f) => [f.id, f]));
  const practiceOf = new Map(parents.map((p) => [p.id, p]));
  const closedDays = new Set(closed.map((c) => c.date.toISOString().slice(0, 10)));

  // A squad can't play while its own Academy team practises.
  const practising = (teamId: string, start: string) => {
    const pr = practiceOf.get(teamById.get(teamId)?.parentTeamId ?? "");
    if (!pr?.startTime || pr.dayOfWeek !== opts.day) return false;
    return toMin(start) < toMin(pr.startTime) + 120 && toMin(pr.startTime) < toMin(start) + ROTATION_MINUTES;
  };
  const base = toMin(opts.time);
  const starts = [0, 120, 240, -120].filter((d) => base + d >= 7 * 60 && base + d + ROTATION_MINUTES <= 22 * 60).map((d) => addMinutesHHMM(opts.time, d));

  const res: RotationScheduleResult = {
    created: 0, brackets: playable.length, skipped: groups.filter((g) => g.teams.length < 2).map((g) => g.label),
    byes: playable.filter((g) => g.teams.length % 2 === 1).map((g) => g.label), moved: 0, noCourt: 0, fewCourtMatches: 0, fewCourts: [], noFacility: 0,
  };
  const tooFew = new Set<string>();

  for (const g of playable) {
    const rounds = homeAwaySchedule(g.teams.map((t) => t.id), weeks.length);
    for (let w = 0; w < rounds.length; w++) {
      const date = dateInWeek(weeks[w], opts.day);
      if (!date) continue;
      const day = date.toISOString().slice(0, 10);
      for (const m of rounds[w]) {
        const facility = facilityById.get(teamById.get(m.homeId)?.facilityId ?? "");
        let start = opts.time;
        let facilityId: string | null = null;
        if (!facility) res.noFacility++;
        else if (facility.courtCount < ROTATION_COURTS) { tooFew.add(facility.name); res.fewCourtMatches++; }
        else {
          for (const s of closedDays.has(day) ? [] : starts) {
            if (practising(m.homeId, s) || practising(m.awayId, s)) continue;
            const free = await isCourtTimeFree(facility.id, day, s, addMinutesHHMM(s, ROTATION_MINUTES), ROTATION_COURTS);
            if (!free.ok) continue;
            facilityId = facility.id;
            start = s;
            break;
          }
          if (!facilityId) res.noCourt++;
          else if (start !== opts.time) res.moved++;
        }
        await prisma.fixture.create({
          data: {
            seasonId: season.id, weekNumber: w + 1, scheduledAt: new Date(`${day}T${start}:00Z`), facilityId,
            homeTeamId: m.homeId, awayTeamId: m.awayId, status: "SCHEDULED", courtAllocation: `${ROTATION_COURTS} courts`,
            matchType: ROTATION_TYPE, ...ROTATION_SCORING,
          },
        });
        res.created++;
      }
    }
  }
  res.fewCourts = [...tooFew];
  return res;
}
