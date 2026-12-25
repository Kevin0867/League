import "server-only";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { deriveDivisionCode, teamDisplayName } from "@/lib/domain/teamName";
import { homeAwaySchedule } from "@/lib/domain/fixtures";
import { groupTeamsIntoBrackets } from "@/lib/domain/bracketGroups";
import { addMinutesHHMM, isCourtTimeFree, toMin } from "@/lib/domain/courtHold";
import { dateInWeek, leagueWeeks, seasonWeeks, type SeasonDates } from "@/lib/domain/seasonCalendar";
import {
  ACADEMY_TEAM_SIZE, ROTATION_COURTS, ROTATION_MINUTES, ROTATION_SCORING, ROTATION_SLOTS, ROTATION_TYPE,
  rotationLabel, rotationPairs, splitSquads, squadsForCapacity,
} from "@/lib/domain/rotation";

// Database work behind the Spring 2027 ACP format: drawing 4-player squads from
// the 8-player Academy teams, scheduling their home-and-away matches, and keeping
// each match's six lines in step with the submitted line-ups.

/** Teams whose matches this person runs — line-ups, scores, accepting or disputing
 *  the other team's: the ones they captain (Team.teamContact) or coach. */
export async function runnerTeamIds(personId: string | null | undefined): Promise<string[]> {
  if (!personId) return [];
  const teams = await prisma.team.findMany({
    where: { OR: [{ teamContactId: personId }, { coach: { personId } }, { assistantCoaches: { some: { coach: { personId } } } }] },
    select: { id: true },
  });
  return teams.map((t) => t.id);
}

export type CaptainChoice = { id: string; name: string };

/** Who can captain each team. League matches have no coach or staff there, so a
 *  captain is an adult: a player, or the parent of a player under 18. */
export async function captainChoices(teamIds: string[]): Promise<Map<string, CaptainChoice[]>> {
  const adult = { select: { id: true, firstName: true, lastName: true } } as const;
  const members = await prisma.teamMember.findMany({
    where: { teamId: { in: teamIds } },
    select: { teamId: true, person: { select: { id: true, firstName: true, lastName: true, isMinor: true, coach: { select: { id: true } }, guardian: adult } } },
    orderBy: { person: { firstName: "asc" } },
  });
  const out = new Map<string, CaptainChoice[]>(teamIds.map((id) => [id, []]));
  for (const { teamId, person: p } of members) {
    const list = out.get(teamId)!;
    const pick = p.isMinor
      ? p.guardian && { id: p.guardian.id, name: `${p.guardian.firstName} ${p.guardian.lastName} (${p.firstName}'s parent)` }
      : p.coach ? null : { id: p.id, name: `${p.firstName} ${p.lastName}` };
    if (pick && !list.some((c) => c.id === pick.id)) list.push(pick);
  }
  return out;
}

/** Take the captaincy off anyone no longer on their squad (moved between A and B,
 *  or left). Returns the squads that lost their captain. */
export async function clearStaleCaptains(acpSeasonId: string): Promise<string[]> {
  const squads = await prisma.team.findMany({ where: { seasonId: acpSeasonId, origin: "ACP_SQUAD", teamContactId: { not: null } }, select: { id: true, name: true, teamContactId: true } });
  if (!squads.length) return [];
  const choices = await captainChoices(squads.map((s) => s.id));
  const stale = squads.filter((s) => !choices.get(s.id)!.some((c) => c.id === s.teamContactId));
  if (stale.length) await prisma.team.updateMany({ where: { id: { in: stale.map((s) => s.id) } }, data: { teamContactId: null } });
  return stale.map((s) => s.name);
}

/** Teams this person can follow matches for: the ones they run, and — in a rotation
 *  season — every ACP team they or a child of theirs plays on. */
export async function matchTeamIdsForPerson(personId: string | null | undefined): Promise<string[]> {
  if (!personId) return [];
  const teams = await prisma.team.findMany({
    where: {
      OR: [
        { teamContactId: personId },
        { coach: { personId } },
        { assistantCoaches: { some: { coach: { personId } } } },
        {
          season: { program: "ACP", matchFormat: "ROTATION" },
          members: { some: { OR: [{ personId }, { person: { guardianId: personId } }] } },
        },
      ],
    },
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

export type SquadSync = { teamsRead: number; created: number; added: number; removed: number; filling: string[] };

/** The Academy season played alongside an ACP rotation season. */
async function academySeasonFor(acp: { isTest: boolean; startDate: Date; endDate: Date }) {
  return prisma.season.findFirst({
    where: { program: "PURE_ACADEMY", isTest: acp.isTest, matchFormat: "ROTATION", startDate: { lte: acp.endDate }, endDate: { gte: acp.startDate } },
    orderBy: { startDate: "desc" },
    select: { id: true },
  });
}

/**
 * Keep a rotation season's ACP squads in step with its Academy teams. A team
 * planned for 8 gets two squads, A and B, even before anyone has signed up, so
 * their matches can be booked first; players then land on the smaller squad as
 * they join, and come off when they leave. Nobody already placed is moved, except
 * off a squad that has been taken out of the league. Coaches follow the Academy
 * team. Safe to run any time; `create: false` only updates teams already drawn.
 */
export async function syncSquads(acpSeasonId: string, actorId: string | null, { create = true } = {}): Promise<SquadSync | null> {
  const acp = await prisma.season.findUnique({ where: { id: acpSeasonId }, include: { divisions: true } });
  if (!acp) return null;
  const academy = await academySeasonFor(acp);
  const out: SquadSync = { teamsRead: 0, created: 0, added: 0, removed: 0, filling: [] };
  if (!academy) return out;

  const [parents, allSquads] = await Promise.all([
    prisma.team.findMany({
      where: { seasonId: academy.id, origin: "PURE_ACADEMY", isTest: acp.isTest },
      include: {
        members: { include: { person: { select: { duprRating: true, coach: { select: { id: true } } } } }, orderBy: { joinedAt: "asc" } },
        assistantCoaches: true,
        division: { select: { name: true } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.team.findMany({
      where: { seasonId: acp.id, origin: "ACP_SQUAD" },
      include: { members: true, assistantCoaches: true, leagueEntries: { where: { seasonId: acp.id } } },
      orderBy: [{ createdAt: "asc" }, { name: "asc" }],
    }),
  ]);
  out.teamsRead = parents.length;
  const divisionByName = new Map(acp.divisions.map((d) => [d.name, d.id]));

  for (const p of parents) {
    // A coach filling an Academy place never plays in ACP matches.
    const roster = p.members.filter((m) => m.roleOnTeam !== "ASSISTANT" && !m.person.coach).map((m) => ({ id: m.personId, role: m.roleOnTeam, rating: m.person.duprRating }));
    const roleOf = new Map(roster.map((r) => [r.id, r.role]));
    const planned = p.capacity && p.capacity > 0 ? p.capacity : ACADEMY_TEAM_SIZE;
    if (roster.length < planned) out.filling.push(`${p.name} (${roster.length} of ${planned})`);
    const squads = allSquads.filter((s) => s.parentTeamId === p.id);

    if (!squads.length) {
      if (!create) continue;
      const split = splitSquads(roster, squadsForCapacity(p.capacity));
      for (let i = 0; i < split.length; i++) {
        const parts = {
          club: p.club, market: p.market,
          divisionCode: p.divisionCode ?? deriveDivisionCode(p.division?.name, p.levelBand),
          color: [p.color, "AB"[i]].filter(Boolean).join(" "),
        };
        const squad = await prisma.team.create({
          data: {
            ...parts, name: teamDisplayName(parts), seasonId: acp.id, origin: "ACP_SQUAD", parentTeamId: p.id, isTest: p.isTest,
            divisionId: (p.division && divisionByName.get(p.division.name)) ?? null,
            levelBand: p.levelBand, gender: p.gender, coachId: p.coachId, facilityId: p.facilityId,
            members: { create: split[i].map((x) => ({ personId: x.id, roleOnTeam: x.role })) },
            assistantCoaches: { create: p.assistantCoaches.map((a) => ({ coachId: a.coachId })) },
            leagueEntries: { create: { seasonId: acp.id } },
          },
        });
        out.created++;
        await audit({ actorId, entityType: "Team", entityId: squad.id, action: "acp.squad.create", summary: `Created ${squad.name} from ${p.name} (${split[i].length} players)` });
      }
      continue;
    }

    // Coaches follow the Academy team. The venue is only filled in when blank: a
    // squad may play its home matches somewhere other than where it practises.
    const coaches = p.assistantCoaches.map((a) => a.coachId).sort().join();
    for (const s of squads) {
      if (s.coachId !== p.coachId || (!s.facilityId && p.facilityId)) {
        await prisma.team.update({ where: { id: s.id }, data: { coachId: p.coachId, facilityId: s.facilityId ?? p.facilityId } });
      }
      if (s.assistantCoaches.map((a) => a.coachId).sort().join() !== coaches) {
        await prisma.teamCoach.deleteMany({ where: { teamId: s.id } });
        await prisma.teamCoach.createMany({ data: p.assistantCoaches.map((a) => ({ teamId: s.id, coachId: a.coachId })), skipDuplicates: true });
      }
    }

    const active = squads.filter((s) => s.leagueEntries.length > 0);
    if (!active.length) continue;
    const known = new Set(squads.flatMap((s) => s.members.map((m) => m.personId)));
    // Keep one place per rostered player, on a squad that's in the league.
    const placed = new Set<string>();
    const size = new Map(active.map((s) => [s.id, 0]));
    const drop: string[] = [];
    for (const s of squads) for (const m of s.members) {
      if (!roleOf.has(m.personId)) { drop.push(m.id); out.removed++; continue; }
      if (!size.has(s.id) || placed.has(m.personId)) { drop.push(m.id); continue; }
      placed.add(m.personId);
      size.set(s.id, size.get(s.id)! + 1);
    }
    if (drop.length) await prisma.teamMember.deleteMany({ where: { id: { in: drop } } });
    for (const m of roster) {
      if (placed.has(m.id)) continue;
      const smallest = [...size].reduce((x, y) => (y[1] < x[1] ? y : x))[0];
      await prisma.teamMember.create({ data: { teamId: smallest, personId: m.id, roleOnTeam: m.role } });
      size.set(smallest, size.get(smallest)! + 1);
      if (!known.has(m.id)) out.added++;
    }
  }
  await clearStaleCaptains(acpSeasonId);
  return out;
}

/** Bring every upcoming rotation season's squads up to date. Runs on a timer, so
 *  a player who signs up or moves team reaches the right ACP team by itself. */
export async function syncAllSquads(): Promise<void> {
  const seasons = await prisma.season.findMany({
    where: { program: "ACP", matchFormat: "ROTATION", endDate: { gte: new Date() }, teams: { some: { origin: "ACP_SQUAD" } } },
    select: { id: true },
  });
  for (const s of seasons) await syncSquads(s.id, null, { create: false });
}

/**
 * Put every Academy team's top four players, by rating, on squad A and the rest on
 * squad B. Players join in sign-up order, so this is run once rosters are in and
 * coaches have seen them play. Skips a team as soon as either squad has a line-up
 * in. `unrated` names teams with a player who has no rating to rank by.
 */
export async function rebalanceSquads(acpSeasonId: string): Promise<{ balanced: number; locked: string[]; unrated: string[]; captainless: string[] }> {
  const squads = await prisma.team.findMany({
    where: { seasonId: acpSeasonId, origin: "ACP_SQUAD", leagueEntries: { some: { seasonId: acpSeasonId } } },
    include: { members: { include: { person: { select: { duprRating: true } } } } },
    orderBy: { name: "asc" },
  });
  const used = await prisma.fixture.findMany({
    where: { seasonId: acpSeasonId, lines: { some: { OR: [{ homePlayer1Id: { not: null } }, { awayPlayer1Id: { not: null } }] } } },
    select: { homeTeamId: true, awayTeamId: true, lines: { select: { homePlayer1Id: true, awayPlayer1Id: true } } },
  });
  const started = new Set(used.flatMap((f) => [f.lines.some((l) => l.homePlayer1Id) ? f.homeTeamId : null, f.lines.some((l) => l.awayPlayer1Id) ? f.awayTeamId : null]));
  const res = { balanced: 0, locked: [] as string[], unrated: [] as string[], captainless: [] as string[] };
  for (const parentId of new Set(squads.map((s) => s.parentTeamId))) {
    const pair = squads.filter((s) => s.parentTeamId === parentId);
    if (!parentId || pair.length !== 2) continue;
    if (pair.some((s) => started.has(s.id))) { res.locked.push(...pair.map((s) => s.name)); continue; }
    if (pair.some((s) => s.members.some((m) => m.person.duprRating == null))) res.unrated.push(pair[0].name.replace(/ A$/, ""));
    const split = splitSquads(pair.flatMap((s) => s.members.map((m) => ({ id: m.id, teamId: s.id, rating: m.person.duprRating }))), 2);
    await prisma.$transaction(split.flatMap((list, i) => list.filter((m) => m.teamId !== pair[i].id).map((m) => prisma.teamMember.update({ where: { id: m.id }, data: { teamId: pair[i].id } }))));
    res.balanced++;
  }
  res.captainless = await clearStaleCaptains(acpSeasonId);
  return res;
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
