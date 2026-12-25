import { NextResponse } from "next/server";
import { fixtureWhen, formatDate, phoenixTodayInput } from "@/lib/time";
import { CONFIRM_HOURS, finalizeProposedScores } from "@/lib/domain/scoreConfirm";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { actorFromForm } from "@/lib/auth";
import { can } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { appUrl } from "@/lib/stripe";
import { dispatchMessage } from "@/lib/messaging";
import { notifyLeagueOffice } from "@/lib/domain/leagueOffice";
import { roundRobin, leagueWeekDates, LEAGUE_WEEKS } from "@/lib/domain/fixtures";
import { groupTeamsIntoBrackets } from "@/lib/domain/bracketGroups";
import { deriveDivisionCode } from "@/lib/domain/teamName";
import { defaultMatchFormat, isRotation, leagueStartDate, leagueWeeks, seasonWeeks, FIRST_LEAGUE_WEEK } from "@/lib/domain/seasonCalendar";
import { ROTATION_COURTS, ROTATION_MINUTES, ROTATION_SCORING, ROTATION_SLOTS, ROTATION_TYPE, gameScoreError, rotationLabel, rotationLineup } from "@/lib/domain/rotation";
import { ensureRotationLines, generateRotationFixtures, captainChoices, clearStaleCaptains, matchTeamIdsForPerson, rebalanceSquads, runnerTeamIds, syncSquads, writeRotationLineup } from "@/lib/domain/rotationMatch";
import { addMatchSub, lineupProblem, removeMatchSub, reviewMatchSub, setLeagueSuspension, subsForFixtures } from "@/lib/domain/matchSubs";
import { addMinutesHHMM, isCourtTimeFree } from "@/lib/domain/courtHold";
import { teamConfirmation, shouldEscalate, minConfirmedPlayers } from "@/lib/domain/availability";
import { validateLineup, type LineupPair } from "@/lib/domain/lineup";
import { matchTypeConfig, isCountingLine } from "@/lib/domain/matchType";
import { scoringFromForm, scoringFormatOf, maxGames } from "@/lib/domain/scoringFormat";
import { lineTemplate } from "@/lib/domain/lineCategory";

// League mutations as a native-form-POST route handler with ticket auth. Route
// handlers 303-redirect to a fresh GET (which carries the session cookie), so
// unlike a server action they don't re-render inline under the cookieless POST
// and bounce through the console layout's auth. Handles all seven league ops.
export const dynamic = "force-dynamic";
// Generating a Spring schedule checks every match against the courts.
export const maxDuration = 300;

// [id] ops redirect back to the fixture page; top-level ops to the league index.
const FIXTURE_OPS = new Set(["submitLineup", "submitLineups", "setRotationLineup", "addSub", "removeSub", "reviewSub", "enterScores", "acceptScores", "disputeScores", "setScoringFormat", "applyLineTemplate", "addLine", "removeLine", "setLinePairs", "recordForfeit", "undoForfeit", "submitToDupr", "markDuprEntered"]);

// Most-recent pair a team fielded at a category+rank this season — used to carry
// a pairing forward to the next match (they stay together for the tournament,
// but a player can be swapped by editing the line).
async function lastPairFor(
  teamId: string | null,
  seasonId: string | null,
  category: string,
  rank: number
): Promise<[string | null, string | null]> {
  if (!teamId || !seasonId) return [null, null];
  const line = await prisma.lineMatchup.findFirst({
    where: {
      category,
      rank,
      fixture: { seasonId, OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }] },
    },
    include: { fixture: { select: { homeTeamId: true } } },
    orderBy: { fixture: { scheduledAt: "desc" } },
  });
  if (!line) return [null, null];
  return line.fixture.homeTeamId === teamId
    ? [line.homePlayer1Id, line.homePlayer2Id]
    : [line.awayPlayer1Id, line.awayPlayer2Id];
}

/** Why a rotation match can't use its venue's courts, or null. An admin can tick
 *  "schedule anyway" (force) to override. */
async function rotationCourtClash(form: FormData, facilityId: string | null, day: string, time: string, fixtureId?: string): Promise<string | null> {
  if (!facilityId || !/^\d{4}-\d{2}-\d{2}$/.test(day) || form.get("force") === "1") return null;
  const free = await isCourtTimeFree(facilityId, day, time, addMinutesHHMM(time, ROTATION_MINUTES), ROTATION_COURTS, null, { fixtureId });
  return free.ok ? null : `Not scheduled: ${free.reason ?? "the courts are taken"} at that location and time. Pick another, or tick "Schedule anyway".`;
}

export async function POST(req: Request) {
  const origin = new URL(req.url).origin;
  const formData = await req.formData();
  const op = String(formData.get("op") ?? "");
  const fixtureId = String(formData.get("fixtureId") ?? "");

  // Coaches submit from /console/league (the role-branched coach view) and pass
  // returnTo so their redirects land back there instead of the admin match page.
  const returnToRaw = String(formData.get("returnTo") ?? "").trim();
  const returnTo = returnToRaw.startsWith("/") && !returnToRaw.startsWith("//") ? returnToRaw : "";
  const basePath = returnTo || (FIXTURE_OPS.has(op) ? `/console/league/${fixtureId}` : "/console/league");
  // The League page shows the live season unless told otherwise, so an action on
  // another one (setting Spring up while Fall is live) returns to that season.
  let viewing = "";
  const back = (qs: string) => NextResponse.redirect(new URL(`${basePath}${qs}${viewing}`, origin), 303);

  const actor = await actorFromForm(formData);
  if (!actor) return back("?err=auth");
  if (basePath === "/console/league") {
    const sid = String(formData.get("seasonId") ?? "") || (fixtureId ? (await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { seasonId: true } }))?.seasonId : "");
    const shown = sid ? await prisma.season.findUnique({ where: { id: sid }, select: { active: true } }) : null;
    if (shown && !shown.active) viewing = `&season=${sid}`;
  }
  const schedulingAdmin = can(actor.roles, "manageScheduling");
  // Match notices from a player or coach go out as the office: a message sent in
  // someone's name carries their email address as the reply-to.
  const noticeSender = schedulingAdmin ? actor.userId : null;

  // A team's captain or coach may submit their OWN team's line-up and scores (as a
  // proposal), accept or dispute the OPPONENT'S proposal, and name the captain.
  // Anyone on a team with no captain yet may name one. Nothing else: everything
  // else stays behind the scheduling-admin gate.
  const COACH_OPS = new Set(["enterScores", "acceptScores", "disputeScores", "setRotationLineup", "addSub", "removeSub"]);
  if (!schedulingAdmin && op === "setCaptain") {
    const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { personId: true } });
    const teamId = String(formData.get("teamId") ?? "");
    const [follows, runs, team] = await Promise.all([
      matchTeamIdsForPerson(user?.personId), runnerTeamIds(user?.personId),
      prisma.team.findUnique({ where: { id: teamId }, select: { teamContactId: true } }),
    ]);
    if (!team || !follows.includes(teamId)) return back("?err=notyours");
    if (team.teamContactId && !runs.includes(teamId)) return back("?err=captainset");
  } else if (!schedulingAdmin) {
    if (!COACH_OPS.has(op) || !fixtureId) return back("?err=auth");
    const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { personId: true } });
    const [follows, runs] = await Promise.all([matchTeamIdsForPerson(user?.personId), runnerTeamIds(user?.personId)]);
    const mine = new Set(runs);
    if (!follows.length) return back("?err=auth");
    const fx = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { homeTeamId: true, awayTeamId: true, scoreProposedById: true, status: true, scoreStatus: true } });
    if (!fx) return back("?err=nofixture");
    // One coach can run both sides — an Academy team's two squads can meet.
    const sides = [fx.homeTeamId, fx.awayTeamId].filter((id): id is string => !!id);
    const myTeams = sides.filter((id) => mine.has(id));
    if (!myTeams.length) return back(sides.some((id) => follows.includes(id)) ? "?err=captainonly" : "?err=notyours");
    if (op === "enterScores") {
      if (["COMPLETED", "FORFEITED"].includes(fx.status)) return back("?err=final");
      if (fx.scoreStatus === "PROPOSED" && !myTeams.includes(fx.scoreProposedById ?? "")) return back("?err=answerfirst");
      const chosen = String(formData.get("enteredBy") ?? "");
      formData.set("enteredBy", myTeams.includes(chosen) ? chosen : myTeams[0]); // always as their own team
    } else if (op === "setRotationLineup" || op === "addSub" || op === "removeSub") {
      if (!myTeams.includes(String(formData.get("teamId") ?? ""))) return back("?err=notyours");
      if (["COMPLETED", "FORFEITED"].includes(fx.status) || ["PROPOSED", "UNFINISHED"].includes(fx.scoreStatus)) return back("?err=lineuplocked");
    } else {
      // accept/dispute only the opponent's pending proposal
      if (!fx.scoreProposedById || !myTeams.some((id) => id !== fx.scoreProposedById)) return back("?err=notyours");
    }
  }

  switch (op) {
    // ---- Top-level ops (src/app/console/league/actions.ts) --------------------

    // Edit a single fixture: reschedule, change hub, or set status.
    case "editFixture": {
      const id = String(formData.get("fixtureId") ?? "");
      if (!id) return back("?err=nofixture");
      const dateStr = String(formData.get("scheduledAt") ?? "").trim();
      const timeStr = String(formData.get("scheduledTime") ?? "").trim() || "18:00";
      const facilityId = String(formData.get("facilityId") ?? "").trim() || null;
      const status = String(formData.get("status") ?? "").trim();
      const homeTeamId = String(formData.get("homeTeamId") ?? "").trim() || null;
      const awayTeamId = String(formData.get("awayTeamId") ?? "").trim() || null;
      const matchType = String(formData.get("matchType") ?? "").trim();
      const courts = String(formData.get("courtAllocation") ?? "").trim();
      const scheduledAt = dateStr ? new Date(`${dateStr}T${timeStr}`) : null;
      const before = await prisma.fixture.findUnique({ where: { id }, select: { matchType: true, homeTeamId: true, awayTeamId: true, scheduledAt: true, facilityId: true, status: true } });
      if (!before) return back("?err=nofixture");
      const rotation = before.matchType === ROTATION_TYPE;
      if (homeTeamId && homeTeamId === awayTeamId) return back("?err=matchsame");
      if (rotation && scheduledAt && !isNaN(scheduledAt.getTime()) && (scheduledAt.getTime() !== before.scheduledAt.getTime() || facilityId !== before.facilityId)) {
        const clash = await rotationCourtClash(formData, facilityId, dateStr, timeStr, id);
        if (clash) return back(`?err=courts&msg=${encodeURIComponent(clash)}`);
      }
      // A line-up belongs to the team that submitted it.
      if (rotation && before.status !== "COMPLETED") {
        if (homeTeamId !== before.homeTeamId) await prisma.lineMatchup.updateMany({ where: { fixtureId: id }, data: { homePlayer1Id: null, homePlayer2Id: null } });
        await prisma.matchSub.deleteMany({ where: { fixtureId: id, teamId: { notIn: [homeTeamId, awayTeamId].filter((x): x is string => !!x) } } });
        if (awayTeamId !== before.awayTeamId) await prisma.lineMatchup.updateMany({ where: { fixtureId: id }, data: { awayPlayer1Id: null, awayPlayer2Id: null } });
      }
      await prisma.fixture.update({
        where: { id },
        data: {
          ...(scheduledAt && !isNaN(scheduledAt.getTime()) ? { scheduledAt } : {}),
          facilityId,
          homeTeamId,
          awayTeamId,
          ...(matchType && !rotation ? { matchType } : {}),
          ...(courts ? { courtAllocation: courts } : {}),
          ...(status ? { status } : {}),
        },
      });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: id, action: "fixture.update", summary: "Edited fixture" });
      return back("?ok=editFixture");
    }

    // Create a new ACP league (season) and make it the active one. Other ACP
    // seasons are deactivated so the League page shows this new league.
    case "createLeague": {
      const name = String(formData.get("name") ?? "").trim();
      const startStr = String(formData.get("startDate") ?? "").trim();
      const endStr = String(formData.get("endDate") ?? "").trim();
      if (!name || !startStr || !endStr) return back("?err=leaguefields");
      const startDate = new Date(startStr);
      const endDate = new Date(endStr);
      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime()) || endDate < startDate) return back("?err=leaguedates");

      await prisma.season.updateMany({ where: { program: "ACP", active: true }, data: { active: false } });
      const season = await prisma.season.create({
        data: { name, program: "ACP", startDate, endDate, active: true, matchFormat: defaultMatchFormat(startDate) },
      });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: season.id, action: "league.create", summary: `Created ACP league ${name}` });
      return back("?ok=createLeague");
    }

    // Schedule a single match slot: lock in a date, time, and location now, with
    // teams optional — assign them here later by editing the row. Teams and the
    // match type default to TBD/standard so a location + time can be secured
    // before the pairing is known. Feeds the same fixtures/leaderboard.
    case "addMatch": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=noseason");
      const homeTeamId = String(formData.get("homeTeamId") ?? "").trim() || null;
      const awayTeamId = String(formData.get("awayTeamId") ?? "").trim() || null;
      if (homeTeamId && awayTeamId && homeTeamId === awayTeamId) return back("?err=matchsame");
      const dateStr = String(formData.get("scheduledAt") ?? "").trim();
      const timeStr = String(formData.get("scheduledTime") ?? "").trim() || "18:00";
      if (!dateStr) return back("?err=matchdate");
      const scheduledAt = new Date(`${dateStr}T${timeStr}`);
      if (isNaN(scheduledAt.getTime())) return back("?err=matchdate");
      const facilityId = String(formData.get("facilityId") ?? "").trim() || null;
      const matchType = String(formData.get("matchType") ?? "TEAM_3").trim() || "TEAM_3";
      const courts = String(formData.get("courtAllocation") ?? "").trim() || null;
      const fmt = scoringFromForm((k) => (formData.get(k) as string | null));
      const season = await prisma.season.findUnique({ where: { id: seasonId } });
      if (!season) return back("?err=noseason");

      // Rotation seasons have one match format, and number a match by the league
      // week its date falls in (0 = outside the published league weeks).
      if (isRotation(season)) {
        const clash = await rotationCourtClash(formData, facilityId, dateStr, timeStr);
        if (clash) return back(`?err=courts&msg=${encodeURIComponent(clash)}`);
        const fixture = await prisma.fixture.create({
          data: {
            seasonId, scheduledAt, facilityId, homeTeamId, awayTeamId, status: "SCHEDULED",
            weekNumber: leagueWeeks(seasonWeeks(season)).findIndex((w) => dateStr >= w.startISO && dateStr <= w.endISO) + 1,
            matchType: ROTATION_TYPE, courtAllocation: courts ?? `${ROTATION_COURTS} courts`, ...ROTATION_SCORING,
          },
        });
        await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixture.id, action: "fixture.add", summary: homeTeamId && awayTeamId ? "Scheduled a match" : "Reserved a match slot (teams TBD)" });
        return back("?ok=addMatch");
      }

      const agg = await prisma.fixture.aggregate({ where: { seasonId }, _max: { weekNumber: true } });
      const weekNumber = (agg._max.weekNumber ?? 0) + 1;

      const fixture = await prisma.fixture.create({
        data: {
          seasonId, weekNumber, scheduledAt, facilityId, homeTeamId, awayTeamId, matchType, courtAllocation: courts, status: "SCHEDULED",
          serveType: fmt.serveType, pointsTo: fmt.pointsTo, winByTwo: fmt.winByTwo, freezeAt: fmt.freezeAt, gamesToWin: fmt.gamesToWin,
        },
      });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixture.id, action: "fixture.add", summary: homeTeamId && awayTeamId ? "Scheduled a match" : "Reserved a match slot (teams TBD)" });
      return back("?ok=addMatch");
    }

    // Clear all fixtures for a season so they can be regenerated.
    case "clearFixtures": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=noseason");
      const fx = await prisma.fixture.findMany({ where: { seasonId }, select: { id: true } });
      const ids = fx.map((f) => f.id);
      if (ids.length) {
        await prisma.availabilityConfirmation.deleteMany({ where: { fixtureId: { in: ids } } });
        await prisma.fixture.deleteMany({ where: { id: { in: ids } } });
      }
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "fixture.clear", summary: `Cleared ${ids.length} fixtures` });
      return back("?ok=clearFixtures");
    }

    // Add a team to the active league's roster (LeagueTeam). Any team can join —
    // it does NOT need to be published or fully set up; day/time/facility can be
    // arranged here or on the team afterward.
    case "addLeagueTeam": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const teamId = String(formData.get("teamId") ?? "").trim();
      if (!seasonId) return back("?err=noseason");
      if (!teamId) return back("?err=noteam");
      const team = await prisma.team.findUnique({ where: { id: teamId }, select: { id: true, name: true } });
      if (!team) return back("?err=noteam");
      await prisma.leagueTeam.upsert({
        where: { seasonId_teamId: { seasonId, teamId } },
        create: { seasonId, teamId },
        update: {},
      });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "league.addTeam", summary: `Added ${team.name} to the league` });
      revalidatePath("/console/league");
      return back("?ok=addLeagueTeam");
    }

    // Add every team not already in the league — the one-click "pull them all in".
    case "addAllLeagueTeams": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=noseason");
      const inLeague = (await prisma.leagueTeam.findMany({ where: { seasonId }, select: { teamId: true } })).map((r) => r.teamId);
      const season = await prisma.season.findUnique({ where: { id: seasonId }, select: { matchFormat: true } });
      const teams = await prisma.team.findMany({
        where: {
          ...(inLeague.length ? { id: { notIn: inLeague } } : {}),
          // A rotation league is played by that season's 4-player teams, not by
          // Academy teams of eight or an earlier season's rosters.
          ...(isRotation(season) ? { seasonId, origin: { not: "PURE_ACADEMY" }, isTest: false } : {}),
        },
        select: { id: true },
      });
      if (teams.length) {
        await prisma.leagueTeam.createMany({ data: teams.map((t) => ({ seasonId, teamId: t.id })), skipDuplicates: true });
      }
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "league.addAllTeams", summary: `Added ${teams.length} team(s) to the league` });
      revalidatePath("/console/league");
      return back(`?ok=addLeagueTeam&n=${teams.length}`);
    }

    // Remove a team from the league roster. Its fixtures stay for the record;
    // clear & regenerate to rebuild the round-robin without it.
    case "removeLeagueTeam": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const teamId = String(formData.get("teamId") ?? "").trim();
      if (!seasonId) return back("?err=noseason");
      if (!teamId) return back("?err=noteam");
      await prisma.leagueTeam.deleteMany({ where: { seasonId, teamId } });
      await syncSquads(seasonId, actor.userId, { create: false }); // its players join the other squad
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "league.removeTeam", summary: `Removed a team from the league` });
      revalidatePath("/console/league");
      return back("?ok=removeLeagueTeam");
    }

    // Move a team to a different bracket (gender + level). The bracket is the
    // team's divisionCode, so this sets divisionCode (and derives gender for
    // consistency), then links a matching Division if one exists this season.
    // Clearing (empty/UNASSIGNED) removes the code so the team is "Unassigned".
    case "setTeamBracket": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const teamId = String(formData.get("teamId") ?? "").trim();
      const raw = String(formData.get("bracketCode") ?? "").trim().toUpperCase();
      if (!teamId) return back("?err=noteam");
      const clearing = raw === "" || raw === "UNASSIGNED";
      const valid = clearing || /^(ELE|MID|HS)$/.test(raw) || /^[WM]\d\.\d\+?$/.test(raw);
      if (!valid) return back("?err=badbracket");
      // Only teams actually in this league can be rebracketed here.
      const inLeague = await prisma.leagueTeam.findFirst({ where: { seasonId, teamId }, select: { teamId: true } });
      if (!inLeague) return back("?err=noteam");

      const gender = clearing ? undefined : raw.startsWith("W") ? "FEMALE" : raw.startsWith("M") ? "MALE" : undefined;
      // Best-effort: link an existing Division whose derived code matches.
      let divisionId: string | undefined;
      if (!clearing) {
        const divs = await prisma.division.findMany({ where: { seasonId }, select: { id: true, name: true } });
        const match = divs.find((d) => (deriveDivisionCode(d.name) ?? "").toUpperCase() === raw);
        if (match) divisionId = match.id;
      }
      await prisma.team.update({
        where: { id: teamId },
        data: {
          divisionCode: clearing ? null : raw,
          ...(gender ? { gender } : {}),
          ...(divisionId ? { divisionId } : {}),
        },
      });
      await audit({ actorId: actor.userId, entityType: "Team", entityId: teamId, action: "league.setBracket", summary: `Set bracket to ${clearing ? "Unassigned" : raw}` });
      revalidatePath("/console/league");
      revalidatePath("/console/teams");
      return back("?ok=setBracket");
    }

    case "generateFixtures": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const season = seasonId
        ? await prisma.season.findUnique({ where: { id: seasonId } })
        : await prisma.season.findFirst({ where: { active: true, program: "ACP" } });
      if (!season) return back("?err=noseason");

      // Don't regenerate over existing fixtures — clear first.
      const existing = await prisma.fixture.count({ where: { seasonId: season.id } });
      if (existing > 0) return back("?err=hasfixtures");

      if (isRotation(season)) {
        const day = String(formData.get("matchDay") ?? "").trim();
        const time = String(formData.get("matchTime") ?? "").trim();
        if (!/^(MON|TUE|WED|THU|FRI|SAT|SUN)$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return back("?err=matchslot");
        const r = await generateRotationFixtures(season, { day, time });
        if (!r.brackets) return back("?err=fewteams");
        const notes = [
          r.skipped.length ? `Skipped (needs 2+ teams): ${r.skipped.join(", ")}.` : "",
          r.byes.length ? `Odd number of teams, so one sits out each week: ${r.byes.join(", ")}.` : "",
          r.moved ? `${r.moved} moved to another time that day because courts or players were busy.` : "",
          r.noCourt ? `${r.noCourt} still need a location — no two courts were free that day.` : "",
          r.fewCourts.length ? `${r.fewCourtMatches} need a location because the home venue is listed with fewer than ${ROTATION_COURTS} courts in Facilities: ${r.fewCourts.join(", ")}.` : "",
          r.noFacility ? `${r.noFacility} have no location because the home team has no facility set.` : "",
        ].filter(Boolean).join(" ");
        await audit({ actorId: actor.userId, entityType: "Season", entityId: season.id, action: "GENERATE_FIXTURES", summary: `Generated ${r.created} home-and-away matches across ${r.brackets} bracket(s), ${day} ${time}. ${notes}`.trim() });
        revalidatePath("/console/league");
        revalidatePath("/schedule");
        revalidatePath("/standings");
        return back(`?ok=generateRotation&n=${r.created}&msg=${encodeURIComponent(notes)}`);
      }

      // The roster is the explicit league membership (LeagueTeam). Teams compete
      // ONLY within their own gender + skill-level bracket (women vs women, men vs
      // men, HS vs HS; 3.0 women vs 3.0 women), so we build a SEPARATE round-robin
      // per bracket group rather than one flat ladder across everyone.
      const entries = await prisma.leagueTeam.findMany({
        where: { seasonId: season.id },
        include: { team: { select: { id: true, facilityId: true, divisionCode: true, gender: true, levelBand: true, division: { select: { name: true } } } } },
      });
      const groups = groupTeamsIntoBrackets(entries.map((e) => e.team));
      const playableGroups = groups.filter((g) => g.teams.length >= 2);
      if (playableGroups.length === 0) return back("?err=fewteams");

      const blackouts = (await prisma.blackoutDate.findMany({ where: { facilityId: null } })).map((b) => b.date);
      // League nights are dated from the week of Oct 26 (season week 7), not the
      // practice-season start, and numbered as season weeks 7–11 (§2.6).
      const dates = leagueWeekDates(leagueStartDate(), blackouts, LEAGUE_WEEKS);
      const hub = await prisma.facility.findFirst({ where: { acpLeagueOption: true } });
      const facilityOf = new Map(entries.map((e) => [e.team.id, e.team.facilityId]));

      let createdFixtures = 0;
      // Every bracket plays its own round-robin, all on the shared league nights
      // (different courts). Each group's round r lands on league week r.
      for (const g of playableGroups) {
        const rounds = roundRobin(g.teams.map((t) => t.id)).slice(0, LEAGUE_WEEKS);
        for (let r = 0; r < rounds.length; r++) {
          const when = dates[r] ?? dates[dates.length - 1];
          for (const pair of rounds[r]) {
            if (!pair.homeId || !pair.awayId) continue; // skip byes
            await prisma.fixture.create({
              data: {
                seasonId: season.id,
                weekNumber: r + FIRST_LEAGUE_WEEK,
                scheduledAt: when,
                facilityId: hub?.id ?? facilityOf.get(pair.homeId) ?? null,
                homeTeamId: pair.homeId,
                awayTeamId: pair.awayId,
                status: "SCHEDULED",
                courtAllocation: "Courts 1–4",
              },
            });
            createdFixtures++;
          }
        }
      }

      const skipped = groups.filter((g) => g.teams.length < 2);
      await audit({
        actorId: actor.userId,
        entityType: "Season",
        entityId: season.id,
        action: "GENERATE_FIXTURES",
        summary: `Generated ${createdFixtures} fixtures across ${playableGroups.length} bracket(s): ${playableGroups.map((g) => `${g.label} (${g.teams.length})`).join(", ")}${skipped.length ? ` — skipped ${skipped.map((g) => g.label).join(", ")} (needs 2+ teams)` : ""}`,
      });

      revalidatePath("/console/league");
      revalidatePath("/schedule");
      revalidatePath("/standings");
      return back(`?ok=generateFixtures&brackets=${playableGroups.length}${skipped.length ? `&skipped=${encodeURIComponent(skipped.map((g) => g.label).join(", "))}` : ""}`);
    }

    // Draw the 4-player ACP squads from this season's Academy teams, or bring
    // squads already drawn back in line with the Academy rosters.
    case "syncSquads": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const season = seasonId ? await prisma.season.findUnique({ where: { id: seasonId }, select: { matchFormat: true } }) : null;
      if (!season || !isRotation(season)) return back("?err=noseason");
      const r = await syncSquads(seasonId, actor.userId);
      if (!r || !r.teamsRead) return back("?err=noacademy");
      const notes = [
        `${r.created} ACP team${r.created === 1 ? "" : "s"} created from ${r.teamsRead} Academy team${r.teamsRead === 1 ? "" : "s"}.`,
        r.added || r.removed ? `${r.added} player${r.added === 1 ? "" : "s"} added and ${r.removed} removed to match the Academy rosters.` : "",
        r.filling.length ? `Still filling: ${r.filling.slice(0, 12).join(", ")}${r.filling.length > 12 ? ` and ${r.filling.length - 12} more` : ""}.` : "",
      ].filter(Boolean).join(" ");
      revalidatePath("/console/league");
      revalidatePath("/console/teams");
      return back(`?ok=syncSquads&msg=${encodeURIComponent(notes)}`);
    }

    // Name (or change) the adult who runs an ACP team's matches.
    case "setCaptain": {
      const teamId = String(formData.get("teamId") ?? "");
      const captainId = String(formData.get("captainId") ?? "");
      const team = await prisma.team.findFirst({
        where: { id: teamId, season: { program: "ACP", matchFormat: "ROTATION" } },
        select: { id: true, name: true, seasonId: true, teamContactId: true },
      });
      if (!team) return back("?err=noteam");
      const pick = (await captainChoices([teamId])).get(teamId)!.find((c) => c.id === captainId);
      if (!pick) return back("?err=captainwho");
      if (team.teamContactId !== captainId) {
        await prisma.team.update({ where: { id: teamId }, data: { teamContactId: captainId } });
        await audit({ actorId: actor.userId, entityType: "Team", entityId: teamId, action: "acp.captain.set", summary: `${pick.name} named captain of ${team.name}` });
        const me = await prisma.user.findUnique({ where: { id: actor.userId }, select: { personId: true } });
        if (me?.personId !== captainId) {
          await dispatchMessage({
            senderId: noticeSender, seasonId: team.seasonId, audienceType: "SINGLE_PERSON", audienceRef: captainId,
            channels: ["IN_APP", "EMAIL"], triggerType: "MATCH_NOTICE",
            subject: `You're the captain of ${team.name}`,
            body: `You've been named captain of ${team.name} in Arizona Club Pickleball. Coaches and PURE staff aren't at league matches, so you're the adult in charge: you set the line-up, enter the scores, and accept or dispute the other team's. Everything is under Matches in your portal: ${appUrl()}/portal/matches. If you can't do it, you can name someone else there.`,
          });
        }
      }
      revalidatePath("/console/league");
      return back("?ok=setCaptain");
    }

    case "rebalanceSquads": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=noseason");
      const r = await rebalanceSquads(seasonId);
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "acp.squad.rebalance", summary: `Set Team A to the top four by DUPR for ${r.balanced} Academy team(s)` });
      revalidatePath("/console/league");
      const msg = [
        `Done for ${r.balanced} Academy team${r.balanced === 1 ? "" : "s"}.`,
        r.unrated.length ? `Check these by hand, because a player there has no DUPR rating and ranks last: ${r.unrated.join(", ")}.` : "",
        r.captainless.length ? `Name a new captain for: ${r.captainless.join(", ")}.` : "",
        r.locked.length ? `Left alone because a line-up is already in: ${r.locked.join(", ")}.` : "",
      ].filter(Boolean).join(" ");
      return back(`?ok=rebalanceSquads&msg=${encodeURIComponent(msg)}`);
    }

    // Move one player between an Academy team's A and B squads (a coach's call can
    // override the ratings). Silent: the family is already on the Academy team, so
    // there is nothing to bill or announce.
    case "moveSquadPlayer": {
      const personId = String(formData.get("personId") ?? "");
      const from = await prisma.team.findUnique({ where: { id: String(formData.get("fromTeamId") ?? "") }, select: { id: true, name: true, parentTeamId: true, seasonId: true } });
      const to = from?.parentTeamId ? await prisma.team.findFirst({ where: { parentTeamId: from.parentTeamId, seasonId: from.seasonId, id: { not: from.id } }, select: { id: true, name: true } }) : null;
      if (!from || !to) return back("?err=noteam");
      const moved = await prisma.teamMember.updateMany({ where: { teamId: from.id, personId }, data: { teamId: to.id } });
      if (!moved.count) return back("?err=notonroster");
      await clearStaleCaptains(from.seasonId);
      await audit({ actorId: actor.userId, entityType: "Team", entityId: to.id, action: "acp.squad.move", summary: `Moved a player from ${from.name} to ${to.name}` });
      revalidatePath("/console/league");
      return back("?ok=moveSquadPlayer");
    }

    case "sendMatchNotice": {
      const fixture = await prisma.fixture.findUnique({
        where: { id: fixtureId },
        include: { homeTeam: true, awayTeam: true, facility: true },
      });
      if (!fixture) return back("?err=nofixture");

      const detail = `${fixture.homeTeam?.name} vs ${fixture.awayTeam?.name} on ${fixtureWhen(fixture)} at ${fixture.facility?.name ?? (fixture.matchType === ROTATION_TYPE ? "a location to be confirmed" : "the hub venue")} (${fixture.courtAllocation ?? "courts TBA"}). Please confirm availability in your portal.`;

      for (const teamId of [fixture.homeTeamId, fixture.awayTeamId].filter(Boolean) as string[]) {
        await dispatchMessage({
          senderId: actor.userId,
          seasonId: fixture.seasonId,
          audienceType: "TEAM",
          audienceRef: teamId,
          channels: ["IN_APP", "EMAIL"],
          triggerType: "MATCH_NOTICE",
          subject: "Match details — please confirm availability",
          body: detail,
        });
      }
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "MATCH_NOTICE", summary: "Sent 7-day match notice" });
      revalidatePath("/console/league");
      return back("?ok=sendMatchNotice");
    }

    case "sendEscalationAlert": {
      const now = new Date();

      const fixture = await prisma.fixture.findUnique({
        where: { id: fixtureId },
        include: {
          homeTeam: { include: { members: true } },
          awayTeam: { include: { members: true } },
          confirmations: true,
        },
      });
      if (!fixture) return back("?err=nofixture");

      const atRisk: string[] = [];
      const subs = await subsForFixtures([fixtureId]);
      for (const team of [fixture.homeTeam, fixture.awayTeam]) {
        if (!team) continue;
        const statuses = team.members.map(
          (m) => fixture.confirmations.find((c) => c.personId === m.personId)?.status ?? "UNCONFIRMED"
        );
        for (const s of subs) if (s.teamId === team.id && s.state === "CLEARED") statuses.push("PLAYING");
        const tc = teamConfirmation(team.id, team.name, team.members.length, statuses, fixture.matchType);
        if (shouldEscalate(fixture.scheduledAt, now, tc)) {
          atRisk.push(`${team.name} (${tc.confirmedPlaying}/${minConfirmedPlayers(fixture.matchType)} confirmed)`);
        }
      }

      if (atRisk.length === 0) {
        return back("?err=norisk"); // nothing to escalate
      }

      await notifyLeagueOffice({
        subject: "48-hour availability alert", seasonId: fixture.seasonId, fixtureId, senderId: actor.userId, text: true,
        body: `48-hour alert: ${atRisk.join("; ")} short of the minimum confirmed players for the fixture on ${formatDate(fixture.scheduledAt)}. Courts may need to be released.`,
      });
      // Also notify each at-risk team's contact/coach.
      for (const teamId of [fixture.homeTeamId, fixture.awayTeamId].filter(Boolean) as string[]) {
        await dispatchMessage({
          senderId: actor.userId, seasonId: fixture.seasonId,
          audienceType: "TEAM", audienceRef: teamId,
          channels: ["IN_APP", "SMS"], triggerType: "AVAILABILITY_ESCALATION",
          subject: "Confirm availability now", body: "We're short of confirmed players 48 hours out. Please mark Playing/Not playing in your portal immediately.",
        });
      }

      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "ESCALATE", summary: `48-hour alert: ${atRisk.join("; ")}` });
      revalidatePath("/console/league");
      return back("?ok=sendEscalationAlert");
    }

    // ---- Fixture ops (src/app/console/league/[id]/actions.ts) -----------------

    case "submitLineup": {
      const teamId = String(formData.get("teamId") ?? "");

      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId } });
      const team = await prisma.team.findUnique({ where: { id: teamId } });
      if (!fixture || !team) return back("?err=notfound");

      const pairs: LineupPair[] = [];
      for (let line = 1; line <= 4; line++) {
        const a = String(formData.get(`line${line}_a`) ?? "");
        const b = String(formData.get(`line${line}_b`) ?? "");
        if (!a || !b) continue;
        if (a === b) return back("?err=selfpair");
        const [pa, pb] = await Promise.all([
          prisma.person.findUnique({ where: { id: a }, select: { duprRating: true } }),
          prisma.person.findUnique({ where: { id: b }, select: { duprRating: true } }),
        ]);
        pairs.push({
          lineNumber: line,
          playerAId: a,
          playerBId: b,
          combinedDupr: (pa?.duprRating ?? 0) + (pb?.duprRating ?? 0),
        });
      }

      if (pairs.length < 3) return back("?err=minlines");

      // Reject a player used on two lines.
      const used = pairs.flatMap((p) => [p.playerAId, p.playerBId]);
      if (new Set(used).size !== used.length) return back("?err=dupplayer");

      const check = validateLineup(pairs, team.origin);
      if (!check.ok) return back(`?err=lineup&msg=${encodeURIComponent(check.error ?? "")}`);

      // Replace this team's pairings for this week.
      await prisma.pairing.deleteMany({ where: { teamId, weekNumber: fixture.weekNumber } });
      for (const p of pairs) {
        await prisma.pairing.create({
          data: {
            teamId,
            weekNumber: fixture.weekNumber,
            rank: p.lineNumber,
            playerAId: p.playerAId,
            playerBId: p.playerBId,
            combinedDupr: p.combinedDupr,
          },
        });
      }

      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "LINEUP", summary: `Line-up submitted for ${team.name} (${pairs.length} lines)` });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=submitLineup");
    }

    // Submit BOTH teams' line-ups from one combined form. Each team is validated
    // and rebuilt independently, and a team with no line inputs is left exactly
    // as it was — so saving one team's line-up never disturbs the other's.
    case "submitLineups": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId } });
      if (!fixture) return back("?err=nofixture");
      const teamIds = formData.getAll("teamId").map(String).filter(Boolean);

      const prepared: { teamId: string; pairs: LineupPair[] }[] = [];
      for (const teamId of teamIds) {
        const team = await prisma.team.findUnique({ where: { id: teamId } });
        if (!team) continue;

        const pairs: LineupPair[] = [];
        let partial = false;
        for (let line = 1; line <= 4; line++) {
          const a = String(formData.get(`lu_${teamId}_${line}_a`) ?? "");
          const b = String(formData.get(`lu_${teamId}_${line}_b`) ?? "");
          if (!a && !b) continue;
          if (!a || !b) { partial = true; continue; }
          if (a === b) return back("?err=selfpair");
          const [pa, pb] = await Promise.all([
            prisma.person.findUnique({ where: { id: a }, select: { duprRating: true } }),
            prisma.person.findUnique({ where: { id: b }, select: { duprRating: true } }),
          ]);
          pairs.push({ lineNumber: line, playerAId: a, playerBId: b, combinedDupr: (pa?.duprRating ?? 0) + (pb?.duprRating ?? 0) });
        }

        // No input for this team at all → leave its existing line-up untouched.
        if (pairs.length === 0 && !partial) continue;
        if (pairs.length < 3) return back("?err=minlines");
        const used = pairs.flatMap((p) => [p.playerAId, p.playerBId]);
        if (new Set(used).size !== used.length) return back("?err=dupplayer");
        const check = validateLineup(pairs, team.origin);
        if (!check.ok) return back(`?err=lineup&msg=${encodeURIComponent(check.error ?? "")}`);
        prepared.push({ teamId, pairs });
      }

      // Apply only the teams that were actually submitted.
      for (const { teamId, pairs } of prepared) {
        await prisma.pairing.deleteMany({ where: { teamId, weekNumber: fixture.weekNumber } });
        for (const p of pairs) {
          await prisma.pairing.create({
            data: { teamId, weekNumber: fixture.weekNumber, rank: p.lineNumber, playerAId: p.playerAId, playerBId: p.playerBId, combinedDupr: p.combinedDupr },
          });
        }
      }
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "LINEUP", summary: `Line-ups saved for ${prepared.length} team(s)` });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=submitLineup");
    }

    // One side's four numbered players for a rotation match. The rotation itself
    // is fixed, so four names fill all six games.
    case "setRotationLineup": {
      const teamId = String(formData.get("teamId") ?? "");
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { matchType: true, homeTeamId: true, awayTeamId: true, forfeitedById: true, scoreStatus: true, lines: true } });
      if (!fixture || fixture.matchType !== ROTATION_TYPE) return back("?err=nofixture");
      if (fixture.forfeitedById && fixture.forfeitedById === teamId) return back("?err=lineuplocked");
      const side = teamId === fixture.homeTeamId ? "HOME" : teamId === fixture.awayTeamId ? "AWAY" : null;
      if (!teamId || !side) return back("?err=noteam");
      const four = [1, 2, 3, 4].map((n) => String(formData.get(`p${n}`) ?? "").trim());
      if (four.some((id) => !id)) return back("?err=fourplayers");
      if (new Set(four).size !== 4) return back("?err=dupplayer");
      // Rostered players or cleared substitutes. Coaches can't play in ACP matches,
      // even when they fill in at practice, and neither can a suspended player.
      const problem = await lineupProblem(fixtureId, teamId, four, rotationLineup(fixture.lines, side === "HOME" ? "AWAY" : "HOME"), schedulingAdmin && fixture.scoreStatus !== "NONE");
      if (problem) return back(`?err=${problem}`);
      await writeRotationLineup(fixtureId, side, four);
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "LINEUP", summary: `${side === "HOME" ? "Home" : "Away"} line-up set (players 1–4)` });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=setRotationLineup");
    }

    // A captain, coach or Admin certifies a substitute for one match. Free, and
    // cleared on the spot when the rules are met; otherwise the Commissioner decides.
    case "addSub": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { matchType: true, status: true, scoreStatus: true } });
      if (!fixture || fixture.matchType !== ROTATION_TYPE) return back("?err=nofixture");
      // Once scores are in, only the office can add one, to record who really played.
      if (!schedulingAdmin && (fixture.scoreStatus !== "NONE" || ["COMPLETED", "FORFEITED"].includes(fixture.status))) return back("?err=lineuplocked");
      if (formData.get("certify") !== "1") return back("?err=subcertify");
      const text = (k: string) => String(formData.get(k) ?? "").trim();
      const subId = text("subId"), email = text("email").toLowerCase(), rating = text("rating") ? Number(text("rating")) : null;
      const replaces = text("replacesId");
      if (!replaces) return back("?err=subfor");
      if (rating !== null && !(rating >= 1 && rating <= 8)) return back("?err=subrating");
      const typed = { firstName: text("firstName"), lastName: text("lastName"), email, phone: text("phone") || null, isMinor: formData.get("isMinor") === "1" };
      if (subId && typed.firstName) return back("?err=subone");
      if (!subId && (!typed.firstName || !typed.lastName || !/.+@.+\..+/.test(email))) return back("?err=subwho");
      const r = await addMatchSub({
        fixtureId, teamId: String(formData.get("teamId") ?? ""), actorId: actor.userId, personId: subId || null, typed: subId ? null : typed,
        replacesId: replaces === "OPEN" ? null : replaces, rating,
      });
      if ("err" in r) return back(`?err=${r.err}`);
      revalidatePath(`/console/league/${fixtureId}`);
      return back(`?ok=${r.state === "CLEARED" ? (r.lineup ? "sublined" : "subcleared") : r.state === "WAIVER" ? "subwaiver" : "subreview"}`);
    }

    case "removeSub": {
      const user = schedulingAdmin ? null : await prisma.user.findUnique({ where: { id: actor.userId }, select: { personId: true } });
      const why = await removeMatchSub(String(formData.get("subId") ?? ""), fixtureId, schedulingAdmin ? null : await runnerTeamIds(user?.personId), actor.userId);
      if (why) return back(`?err=${why}`);
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=removeSub");
    }

    // The Commissioner's decision on a substitute (any Admin can record it).
    case "reviewSub": {
      const why = await reviewMatchSub(String(formData.get("subId") ?? ""), fixtureId, String(formData.get("decision") ?? ""), String(formData.get("note") ?? "").trim().slice(0, 300) || null, actor.userId);
      if (why) return back(`?err=${why}`);
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=reviewSub");
    }

    // Suspend a player from ACP matches, or lift it.
    case "setSuspension": {
      const on = formData.get("on") === "1";
      const why = await setLeagueSuspension(String(formData.get("personId") ?? ""), on, String(formData.get("note") ?? "").trim().slice(0, 300) || null, actor.userId);
      if (why) return back("?err=suspendwho");
      revalidatePath("/console/league");
      return back(on ? "?ok=suspended" : "?ok=unsuspended");
    }

    // Enter line-by-line scores. Who is entering decides what happens:
    //   • "OFFICIAL" (admin authority) → scores are final: match COMPLETED,
    //     scoreStatus ACCEPTED, DUPR queued. Admins can enter or overwrite any
    //     time, which is how a dispute gets resolved.
    //   • a team id → the scores are a PROPOSAL awaiting the OTHER team's
    //     acceptance. The match stays SCHEDULED (out of the standings) until the
    //     opponent accepts. The opponent is notified to accept or dispute.
    case "enterScores": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, include: { homeTeam: true, awayTeam: true } });
      if (!fixture) return back("?err=nofixture");
      const cfg = matchTypeConfig(fixture.matchType);
      const gameCount = maxGames(scoringFormatOf(fixture));
      const enteredBy = String(formData.get("enteredBy") ?? "OFFICIAL").trim();
      const proposal = enteredBy !== "OFFICIAL" && (enteredBy === fixture.homeTeamId || enteredBy === fixture.awayTeamId);

      // A rotation match is six finished games to 11, win by 2, unless it was marked
      // as stopped early: then only the completed games are entered. Checked before
      // anything is saved.
      let partial = false;
      if (fixture.matchType === ROTATION_TYPE) {
        // Unanswered scores become final by themselves, so a team can't enter any
        // before the day the match is played.
        if (proposal && fixture.scheduledAt.toISOString().slice(0, 10) > phoenixTodayInput()) return back("?err=tooearly");
        const stopped = formData.get("unfinished") === "1";
        let finished = 0;
        for (const slot of ROTATION_SLOTS) {
          const raw = [formData.get(`l${slot.line}_g1_h`), formData.get(`l${slot.line}_g1_a`)].map((v) => String(v ?? "").trim());
          if (stopped && raw.every((v) => v === "")) continue;
          finished++;
          if (raw.some((v) => v === "")) return back("?err=sixgames");
          const why = gameScoreError(Number(raw[0]), Number(raw[1]), fixture.pointsTo);
          if (why) return back(`?err=badscore&msg=${encodeURIComponent(`${rotationLabel(slot)} (${raw[0]}–${raw[1]}): ${why}.`)}`);
        }
        if (!finished) return back("?err=nogames");
        partial = finished < ROTATION_SLOTS.length;
        await ensureRotationLines(fixtureId);
        if (proposal) {
          const side = enteredBy === fixture.homeTeamId ? "HOME" : "AWAY";
          const saved = await prisma.lineMatchup.findMany({ where: { fixtureId } });
          if (rotationLineup(saved, side).some((id) => !id)) return back("?err=lineupfirst");
        }
      }

      // Score into the fixture's set of lines. When lines have been set up
      // (categorized: Men's #1, Women's #1 …) we update their games in place so
      // category + pairs are preserved. When none exist yet, we materialize
      // generic lines from the match type — the legacy path — so older or
      // quickly-scheduled fixtures still work.
      let lines = await prisma.lineMatchup.findMany({ where: { fixtureId }, select: { id: true, lineNumber: true, isCounting: true } });
      if (lines.length === 0) {
        for (let line = 1; line <= cfg.lines; line++) {
          const created = await prisma.lineMatchup.create({
            data: { fixtureId, lineNumber: line, isCounting: isCountingLine(line, cfg), category: "OPEN", rank: line },
          });
          lines.push({ id: created.id, lineNumber: created.lineNumber, isCounting: created.isCounting });
        }
      }

      for (const line of lines) {
        const games: { g: number; h: number; a: number }[] = [];
        for (let g = 1; g <= gameCount; g++) {
          const hRaw = formData.get(`l${line.lineNumber}_g${g}_h`);
          const aRaw = formData.get(`l${line.lineNumber}_g${g}_a`);
          if (hRaw === null || aRaw === null || String(hRaw) === "" || String(aRaw) === "") continue;
          games.push({ g, h: Number(hRaw), a: Number(aRaw) });
        }

        let hWon = 0;
        let aWon = 0;
        for (const gm of games) {
          if (gm.h > gm.a) hWon++;
          else if (gm.a > gm.h) aWon++;
        }
        const lineWinner = games.length === 0 ? null : hWon > aWon ? "HOME" : aWon > hWon ? "AWAY" : null;

        // Replace this line's games; keep the line row (category + pairs intact).
        await prisma.gameScore.deleteMany({ where: { lineId: line.id } });
        await prisma.lineMatchup.update({ where: { id: line.id }, data: { lineWinner } });
        for (const gm of games) {
          await prisma.gameScore.create({ data: { lineId: line.id, gameNumber: gm.g, homeScore: gm.h, awayScore: gm.a } });
        }
      }

      // Stopped early: keep the completed games, but nothing counts yet. The office
      // sets a day to finish, or enters the completed games as the official result.
      if (proposal && partial) {
        const already = fixture.scoreStatus === "UNFINISHED";
        await prisma.fixture.update({
          where: { id: fixtureId },
          data: { status: "SCHEDULED", scoreStatus: "UNFINISHED", scoreProposedById: null, scoreProposedAt: null, scoreAcceptedAt: null, scoreNote: null },
        });
        if (!already) {
          const label = `${fixture.homeTeam?.name ?? "Home"} vs ${fixture.awayTeam?.name ?? "Away"} on ${formatDate(fixture.scheduledAt)}`;
          for (const teamId of [fixture.homeTeamId, fixture.awayTeamId].filter((x): x is string => !!x)) {
            await dispatchMessage({
              senderId: noticeSender, seasonId: fixture.seasonId, audienceType: "TEAM", audienceRef: teamId,
              channels: ["IN_APP", "EMAIL"], triggerType: "MATCH_NOTICE", subject: "Your match wasn't finished",
              body: `${label} couldn't be finished. The completed games are saved, and PURE will arrange a day to play the rest. If that isn't possible, only the completed games will count. If a saved score is wrong, contact the office.`,
            });
          }
          await notifyLeagueOffice({ subject: "Unfinished match to reschedule", seasonId: fixture.seasonId, fixtureId, senderId: noticeSender, body: `${label} couldn't be finished. Set a new day for the remaining games, or count only the completed ones.` });
        }
        await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "SCORE_UNFINISHED", summary: "Match stopped early; completed games saved" });
        revalidatePath(`/console/league/${fixtureId}`);
        revalidatePath("/console/league");
        return back("?ok=unfinished");
      }

      if (proposal) {
        const proposingName = enteredBy === fixture.homeTeamId ? fixture.homeTeam?.name : fixture.awayTeam?.name;
        const opponentId = enteredBy === fixture.homeTeamId ? fixture.awayTeamId : fixture.homeTeamId;
        await prisma.fixture.update({
          where: { id: fixtureId },
          data: { status: "SCHEDULED", scoreStatus: "PROPOSED", scoreProposedById: enteredBy, scoreProposedAt: new Date(), scoreAcceptedAt: null, scoreNote: null },
        });
        // Ask the opposing team to accept or dispute the entered scores.
        if (opponentId) {
          await dispatchMessage({
            senderId: noticeSender, seasonId: fixture.seasonId,
            audienceType: "TEAM", audienceRef: opponentId,
            channels: ["IN_APP", "EMAIL"], triggerType: "MATCH_NOTICE",
            subject: "Scores submitted — please review",
            body: `${proposingName ?? "The other team"} submitted scores for your match on ${formatDate(fixture.scheduledAt)}. ${fixture.matchType === ROTATION_TYPE ? "Your captain should accept them, or dispute them if they're wrong." : "Please review and accept, or flag a dispute."}${fixture.matchType === ROTATION_TYPE ? ` If nobody answers within ${CONFIRM_HOURS} hours, the result becomes final. Open Matches in your portal: ${appUrl()}/portal/matches` : ""}`,
          });
        }
        await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "SCORE_PROPOSED", summary: `Scores proposed by ${proposingName ?? "a team"} — awaiting acceptance` });
        revalidatePath(`/console/league/${fixtureId}`);
        revalidatePath("/console/league");
        return back("?ok=proposeScores");
      }

      // Official entry → final.
      await prisma.fixture.update({
        where: { id: fixtureId },
        data: { status: "COMPLETED", scoreStatus: "ACCEPTED", scoreProposedById: null, scoreAcceptedAt: new Date(), scoreNote: null },
      });

      // Queue DUPR submission (§12) — pending, unless already excluded by forfeit.
      await prisma.duprSubmission.upsert({
        where: { fixtureId },
        create: { fixtureId, status: "PENDING" },
        update: { status: "PENDING", lastError: null },
      });

      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "SCORE", summary: partial ? "Official result from the completed games only; match can't be finished" : "Scores entered (official); match completed" });
      revalidatePath(`/console/league/${fixtureId}`);
      revalidatePath("/standings");
      revalidatePath("/console/league");
      return back("?ok=enterScores");
    }

    // The opposing team (or an admin on their behalf) accepts proposed scores.
    // The match becomes final and enters the standings; DUPR is queued.
    case "acceptScores": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { scoreStatus: true } });
      if (!fixture) return back("?err=nofixture");
      if (fixture.scoreStatus !== "PROPOSED" || !(await finalizeProposedScores(fixtureId, { senderId: noticeSender }))) return back("?err=noproposal");
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "SCORE_ACCEPTED", summary: "Proposed scores accepted; match completed" });
      revalidatePath(`/console/league/${fixtureId}`);
      revalidatePath("/standings");
      revalidatePath("/console/league");
      return back("?ok=acceptScores");
    }

    // The opposing team flags the proposed scores as wrong. The match reopens
    // (out of the standings) with the dispute note; an admin resolves it by
    // entering official scores.
    case "disputeScores": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, include: { homeTeam: true, awayTeam: true } });
      if (!fixture) return back("?err=nofixture");
      if (fixture.scoreStatus !== "PROPOSED") return back("?err=noproposal");
      const note = String(formData.get("scoreNote") ?? "").trim() || null;
      await prisma.fixture.update({
        where: { id: fixtureId },
        data: { status: "SCHEDULED", scoreStatus: "DISPUTED", scoreNote: note },
      });
      // Notify the proposing team + admins that the scores are contested.
      if (fixture.scoreProposedById) {
        await dispatchMessage({
          senderId: noticeSender, seasonId: fixture.seasonId,
          audienceType: "TEAM", audienceRef: fixture.scoreProposedById,
          channels: ["IN_APP", "EMAIL"], triggerType: "MATCH_NOTICE",
          subject: "Scores disputed",
          body: `The submitted scores for the match on ${formatDate(fixture.scheduledAt)} were disputed${note ? `: “${note}”` : ""}. An admin will confirm the official result.`,
        });
      }
      await notifyLeagueOffice({ subject: "Score dispute to resolve", seasonId: fixture.seasonId, fixtureId, senderId: noticeSender, body: `The scores for ${fixture.homeTeam?.name ?? "Home"} vs ${fixture.awayTeam?.name ?? "Away"} on ${formatDate(fixture.scheduledAt)} were disputed${note ? `: “${note}”` : ""}. The match needs an official result.` });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "SCORE_DISPUTED", summary: `Proposed scores disputed${note ? `: ${note}` : ""}` });
      revalidatePath(`/console/league/${fixtureId}`);
      revalidatePath("/console/league");
      return back("?ok=disputeScores");
    }

    // Set the scoring format for a fixture (serve type, points-to, win-by-2,
    // rally freeze, games-to-win) from the match page.
    case "setScoringFormat": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { id: true, matchType: true } });
      if (!fixture) return back("?err=nofixture");
      if (fixture.matchType === ROTATION_TYPE) return back("?err=fixedformat");
      const fmt = scoringFromForm((k) => (formData.get(k) as string | null));
      await prisma.fixture.update({
        where: { id: fixtureId },
        data: { serveType: fmt.serveType, pointsTo: fmt.pointsTo, winByTwo: fmt.winByTwo, freezeAt: fmt.freezeAt, gamesToWin: fmt.gamesToWin },
      });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "fixture.scoringFormat", summary: "Updated scoring format" });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=setScoringFormat");
    }

    // Create a set of categorized lines from a template (Club standard, MLP …),
    // carrying each team's last pairing forward where one exists. Skips any
    // category+rank already present so it's safe to re-apply.
    case "applyLineTemplate": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { id: true, seasonId: true, homeTeamId: true, awayTeamId: true } });
      if (!fixture) return back("?err=nofixture");
      const items = lineTemplate(String(formData.get("templateKey") ?? ""));
      if (!items.length) return back("?err=notemplate");
      const existing = await prisma.lineMatchup.findMany({ where: { fixtureId }, select: { lineNumber: true, category: true, rank: true } });
      const have = new Set(existing.map((l) => `${l.category}#${l.rank}`));
      let nextLine = existing.reduce((m, l) => Math.max(m, l.lineNumber), 0);
      let created = 0;
      for (const it of items) {
        if (have.has(`${it.category}#${it.rank}`)) continue;
        const [h1, h2] = await lastPairFor(fixture.homeTeamId, fixture.seasonId, it.category, it.rank);
        const [a1, a2] = await lastPairFor(fixture.awayTeamId, fixture.seasonId, it.category, it.rank);
        nextLine += 1;
        await prisma.lineMatchup.create({
          data: {
            fixtureId, lineNumber: nextLine, isCounting: it.isCounting ?? true,
            category: it.category, rank: it.rank, label: it.label ?? null,
            homePlayer1Id: h1, homePlayer2Id: h2, awayPlayer1Id: a1, awayPlayer2Id: a2,
          },
        });
        created += 1;
      }
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "line.template", summary: `Applied line template (+${created})` });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=applyLineTemplate");
    }

    // Add one categorized line (carrying forward each team's last pairing).
    case "addLine": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { id: true, seasonId: true, homeTeamId: true, awayTeamId: true } });
      if (!fixture) return back("?err=nofixture");
      const category = String(formData.get("category") ?? "OPEN").trim() || "OPEN";
      const rank = Math.max(1, parseInt(String(formData.get("rank") ?? "1"), 10) || 1);
      const label = String(formData.get("label") ?? "").trim() || null;
      const dupe = await prisma.lineMatchup.findFirst({ where: { fixtureId, category, rank }, select: { id: true } });
      if (dupe) return back("?err=dupline");
      const agg = await prisma.lineMatchup.aggregate({ where: { fixtureId }, _max: { lineNumber: true } });
      const [h1, h2] = await lastPairFor(fixture.homeTeamId, fixture.seasonId, category, rank);
      const [a1, a2] = await lastPairFor(fixture.awayTeamId, fixture.seasonId, category, rank);
      await prisma.lineMatchup.create({
        data: {
          fixtureId, lineNumber: (agg._max.lineNumber ?? 0) + 1, isCounting: true,
          category, rank, label,
          homePlayer1Id: h1, homePlayer2Id: h2, awayPlayer1Id: a1, awayPlayer2Id: a2,
        },
      });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "line.add", summary: `Added line ${category} #${rank}` });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=addLine");
    }

    case "removeLine": {
      const lineId = String(formData.get("lineId") ?? "");
      await prisma.lineMatchup.deleteMany({ where: { id: lineId, fixtureId } });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "line.remove", summary: "Removed a line" });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=removeLine");
    }

    // Assign the two players each side fields for a line. A blank clears that
    // slot; swapping a player out is just re-picking one dropdown.
    case "setLinePairs": {
      const lineId = String(formData.get("lineId") ?? "");
      const line = await prisma.lineMatchup.findFirst({ where: { id: lineId, fixtureId }, select: { id: true } });
      if (!line) return back("?err=noline");
      const pick = (k: string) => String(formData.get(k) ?? "").trim() || null;
      await prisma.lineMatchup.update({
        where: { id: lineId },
        data: {
          homePlayer1Id: pick("homePlayer1Id"), homePlayer2Id: pick("homePlayer2Id"),
          awayPlayer1Id: pick("awayPlayer1Id"), awayPlayer2Id: pick("awayPlayer2Id"),
        },
      });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "line.pairs", summary: "Set line pairs" });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=setLinePairs");
    }

    case "recordForfeit": {
      const forfeitingTeamId = String(formData.get("forfeitingTeamId") ?? "");
      if (!forfeitingTeamId) return back("?err=noteam");

      const fixture = await prisma.fixture.findUnique({
        where: { id: fixtureId },
        include: { homeTeam: true, awayTeam: true },
      });
      if (!fixture) return back("?err=nofixture");
      if (![fixture.homeTeamId, fixture.awayTeamId].includes(forfeitingTeamId)) return back("?err=noteam");

      // Only the first submission counts: a second forfeit ends a team's season, so
      // a double click must never record two.
      const claimed = await prisma.fixture.updateMany({
        where: { id: fixtureId, status: { not: "FORFEITED" } },
        data: { status: "FORFEITED", forfeitedById: forfeitingTeamId },
      });
      if (!claimed.count) return back("?err=alreadyforfeit");

      // Exclude from DUPR by rule — no games were played (§12).
      await prisma.duprSubmission.upsert({
        where: { fixtureId },
        create: { fixtureId, status: "EXCLUDED", lastError: "Forfeit — excluded from DUPR by rule" },
        update: { status: "EXCLUDED", lastError: "Forfeit — excluded from DUPR by rule" },
      });

      // Forfeit counter; two forfeits ends championship eligibility.
      const team = await prisma.team.update({
        where: { id: forfeitingTeamId },
        data: { forfeitCount: { increment: 1 } },
      });
      if (team.forfeitCount >= 2 && team.champEligible) {
        await prisma.team.update({ where: { id: forfeitingTeamId }, data: { champEligible: false } });
      }

      // Notify both teams + contacts + the league office (§13).
      for (const teamId of [fixture.homeTeamId, fixture.awayTeamId].filter(Boolean) as string[]) {
        await dispatchMessage({
          senderId: actor.userId, seasonId: fixture.seasonId,
          audienceType: "TEAM", audienceRef: teamId,
          channels: ["IN_APP", "EMAIL"], triggerType: "FORFEIT_RECORDED",
          subject: "Forfeit recorded",
          body: `The fixture on ${formatDate(fixture.scheduledAt)} was recorded as a forfeit (${fixture.matchType === ROTATION_TYPE ? "6–0" : "3–0"}). ${team.forfeitCount >= 2 ? `${team.name} has now forfeited ${team.forfeitCount} matches, which ends its Championship eligibility unless PURE makes an exception.` : ""}`,
        });
      }
      await notifyLeagueOffice({ subject: "Forfeit recorded", seasonId: fixture.seasonId, fixtureId, senderId: actor.userId, body: `${team.name} forfeited ${fixture.homeTeam?.name ?? "Home"} vs ${fixture.awayTeam?.name ?? "Away"} on ${formatDate(fixture.scheduledAt)}. That's ${team.forfeitCount} this season${team.forfeitCount >= 2 ? ", so the team is out of the championships unless you approve an exception" : ""}.` });

      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "FORFEIT", summary: `Forfeit by team ${forfeitingTeamId}; forfeitCount now ${team.forfeitCount}` });
      revalidatePath(`/console/league/${fixtureId}`);
      revalidatePath("/standings");
      revalidatePath("/console/league");
      return back("?ok=recordForfeit");
    }

    // Take back a forfeit recorded by mistake. The match reopens (or its agreed
    // scores stand again) and the team's count and eligibility go back.
    case "undoForfeit": {
      const fixture = await prisma.fixture.findUnique({ where: { id: fixtureId }, select: { status: true, forfeitedById: true, scoreStatus: true, homeTeamId: true, awayTeamId: true, seasonId: true, scheduledAt: true } });
      if (!fixture) return back("?err=nofixture");
      const claimed = await prisma.fixture.updateMany({
        where: { id: fixtureId, status: "FORFEITED" },
        data: { status: fixture.scoreStatus === "ACCEPTED" ? "COMPLETED" : "SCHEDULED", forfeitedById: null },
      });
      if (!claimed.count) return back("?err=notforfeit");
      await prisma.duprSubmission.deleteMany({ where: { fixtureId, status: "EXCLUDED" } });
      if (fixture.scoreStatus === "ACCEPTED") await prisma.duprSubmission.create({ data: { fixtureId, status: "PENDING" } });
      let left = 0;
      if (fixture.forfeitedById) {
        await prisma.team.updateMany({ where: { id: fixture.forfeitedById, forfeitCount: { gt: 0 } }, data: { forfeitCount: { decrement: 1 } } });
        left = (await prisma.team.findUnique({ where: { id: fixture.forfeitedById }, select: { forfeitCount: true } }))?.forfeitCount ?? 0;
        if (left < 2) await prisma.team.update({ where: { id: fixture.forfeitedById }, data: { champEligible: true } });
      }
      for (const teamId of [fixture.homeTeamId, fixture.awayTeamId].filter((x): x is string => !!x)) {
        await dispatchMessage({
          senderId: actor.userId, seasonId: fixture.seasonId, audienceType: "TEAM", audienceRef: teamId,
          channels: ["IN_APP", "EMAIL"], triggerType: "FORFEIT_RECORDED", subject: "Forfeit removed",
          body: `The forfeit recorded for the match on ${formatDate(fixture.scheduledAt)} has been removed and no longer counts.`,
        });
      }
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "FORFEIT_UNDONE", summary: `Forfeit removed; the team now has ${left}` });
      revalidatePath(`/console/league/${fixtureId}`);
      revalidatePath("/standings");
      revalidatePath("/console/league");
      return back("?ok=undoForfeit");
    }

    case "submitToDupr": {
      const fixture = await prisma.fixture.findUnique({
        where: { id: fixtureId },
        include: { lines: true, duprSubmission: true },
      });
      if (!fixture) return back("?err=nofixture");
      if (fixture.status === "FORFEITED") return back("?err=forfeited");

      // Reconcile identities: every player on a line must have a verified DUPR
      // account. Rotation matches name players on the lines; Fall used pairings.
      let players: { firstName: string; lastName: string; duprId: string | null; duprVerified: boolean }[];
      if (fixture.matchType === ROTATION_TYPE) {
        const ids = [...rotationLineup(fixture.lines, "HOME"), ...rotationLineup(fixture.lines, "AWAY")];
        if (ids.some((id) => !id)) return back("?err=bothlineups");
        players = await prisma.person.findMany({ where: { id: { in: ids as string[] } } });
      } else {
        const pairings = await prisma.pairing.findMany({
          where: { teamId: { in: [fixture.homeTeamId, fixture.awayTeamId].filter(Boolean) as string[] }, weekNumber: fixture.weekNumber },
          include: { playerA: true, playerB: true },
        });
        players = pairings.flatMap((p) => [p.playerA, p.playerB]);
      }
      const unverified = players.filter((pl) => !pl.duprId || !pl.duprVerified);

      const attempts = (fixture.duprSubmission?.attempts ?? 0) + 1;

      if (unverified.length > 0) {
        await prisma.duprSubmission.upsert({
          where: { fixtureId },
          create: { fixtureId, status: "REJECTED", attempts, lastError: `Unverified DUPR: ${unverified.map((u) => `${u.firstName} ${u.lastName}`).join(", ")}` },
          update: { status: "REJECTED", attempts, lastError: `Unverified DUPR: ${unverified.map((u) => `${u.firstName} ${u.lastName}`).join(", ")}` },
        });
        await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "DUPR_REJECTED", summary: `Rejected: ${unverified.length} unverified player(s)` });
        revalidatePath(`/console/league/${fixtureId}`);
        return back("?ok=submitToDupr");
      }

      // Nothing is sent from here: there is no DUPR connection. READY means every
      // account is verified, so the result is safe to enter in DUPR by hand.
      await prisma.duprSubmission.upsert({
        where: { fixtureId },
        create: { fixtureId, status: "READY", attempts },
        update: { status: "READY", attempts, submittedAt: null, lastError: null },
      });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "DUPR_READY", summary: "DUPR accounts verified — ready to enter in DUPR" });
      revalidatePath(`/console/league/${fixtureId}`);
      revalidatePath("/console/league");
      return back("?ok=submitToDupr");
    }

    // An admin entered this result in DUPR themselves.
    case "markDuprEntered": {
      const sub = await prisma.duprSubmission.findUnique({ where: { fixtureId } });
      if (sub?.status !== "READY") return back("?err=duprnotready");
      await prisma.duprSubmission.update({ where: { fixtureId }, data: { status: "SUBMITTED", submittedAt: new Date(), lastError: null } });
      await audit({ actorId: actor.userId, entityType: "Fixture", entityId: fixtureId, action: "DUPR_ENTERED", summary: "Marked as entered in DUPR" });
      revalidatePath(`/console/league/${fixtureId}`);
      return back("?ok=markDuprEntered");
    }

    default:
      return back("?err=op");
  }
}
