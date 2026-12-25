import "server-only";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { appUrl } from "@/lib/stripe";
import { fixtureWhen } from "@/lib/time";
import { dispatchMessage } from "@/lib/messaging";
import { notifyLeagueOffice } from "@/lib/domain/leagueOffice";
import { signWaiverToken } from "@/lib/domain/waiverRenewal";
import { rotationLineup } from "@/lib/domain/rotation";
import { writeRotationLineup } from "@/lib/domain/rotationMatch";
import { issueText, rangeText, subIssues, subRange, subState, type SubRange, type SubState } from "@/lib/domain/subRules";

// Database side of substitutes in ACP matches. The rules are in subRules.ts.

const PERSON = {
  id: true, firstName: true, lastName: true, isMinor: true, duprRating: true, waiverSignedAt: true, leagueSuspendedAt: true, guardianId: true,
  guardian: { select: { waiverSignedAt: true } },
} as const;
const TEAM = {
  id: true, name: true, seasonId: true, parentTeamId: true, divisionCode: true, teamContactId: true,
  division: { select: { divisionType: true, minRating: true, maxRating: true, name: true } },
} as const;

type SubPerson = { id: string; firstName: string; lastName: string; isMinor: boolean; duprRating: number | null; waiverSignedAt: Date | null; leagueSuspendedAt: Date | null; guardianId: string | null; guardian: { waiverSignedAt: Date | null } | null };

/** Signed means the player's own record, and a child's parent, both have one. */
const waiverSigned = (p: SubPerson) => !!p.waiverSignedAt && (!p.guardianId || !!p.guardian?.waiverSignedAt);

export type MatchSubView = {
  id: string; fixtureId: string; teamId: string; personId: string; person: { firstName: string; lastName: string }; name: string;
  replacesId: string | null; replacesName: string | null; certifiedRating: number | null; ratingOnFile: number | null; certifiedBy: string | null;
  status: string; note: string | null; ratingReview: string | null; reasons: string[];
} & SubState;

/** Each team's rating range. A squad with no division of its own uses its Academy team's. */
async function rangesFor(teamIds: string[]): Promise<Map<string, SubRange>> {
  const teams = await prisma.team.findMany({ where: { id: { in: teamIds } }, select: TEAM });
  const parentIds = teams.filter((t) => !t.division && t.parentTeamId).map((t) => t.parentTeamId!);
  const parents = new Map((parentIds.length ? await prisma.team.findMany({ where: { id: { in: parentIds } }, select: TEAM }) : []).map((t) => [t.id, t]));
  return new Map(teams.map((t) => [t.id, subRange(t.division ?? parents.get(t.parentTeamId ?? "")?.division, t.divisionCode)]));
}

/** The substitutes on these matches, with where each one stands right now. */
export async function subsForFixtures(fixtureIds: string[]): Promise<MatchSubView[]> {
  if (!fixtureIds.length) return [];
  const rows = await prisma.matchSub.findMany({ where: { fixtureId: { in: fixtureIds } }, include: { person: { select: PERSON } }, orderBy: { createdAt: "asc" } });
  if (!rows.length) return [];
  const [ranges, replaced, certifiers] = await Promise.all([
    rangesFor([...new Set(rows.map((r) => r.teamId))]),
    prisma.person.findMany({ where: { id: { in: rows.map((r) => r.replacesId).filter((x): x is string => !!x) } }, select: { id: true, firstName: true, lastName: true } }),
    prisma.user.findMany({ where: { id: { in: rows.map((r) => r.certifiedById).filter((x): x is string => !!x) } }, select: { id: true, person: { select: { firstName: true, lastName: true } } } }),
  ]);
  const full = (p: { firstName: string; lastName: string } | null | undefined) => (p ? `${p.firstName} ${p.lastName}` : null);
  const replacedName = new Map(replaced.map((p) => [p.id, full(p)]));
  const certifier = new Map(certifiers.map((u) => [u.id, full(u.person)]));
  return rows.map((r) => {
    const range = ranges.get(r.teamId) ?? { kind: "UNSET" as const };
    const st = subState(r.status, subIssues({ rating: r.certifiedRating, waiverSigned: waiverSigned(r.person), suspended: !!r.person.leagueSuspendedAt, isMinor: r.person.isMinor }, range));
    return {
      id: r.id, fixtureId: r.fixtureId, teamId: r.teamId, personId: r.personId, person: r.person, name: full(r.person)!,
      replacesId: r.replacesId, replacesName: replacedName.get(r.replacesId ?? "") ?? null, certifiedRating: r.certifiedRating, ratingOnFile: r.person.duprRating,
      certifiedBy: certifier.get(r.certifiedById ?? "") ?? null, status: r.status, note: r.note, ratingReview: r.ratingReview,
      reasons: st.open.map((i) => issueText(i, r.certifiedRating, range)), ...st,
    };
  });
}

export type SubSetup = { divisionName: string | null; needsRating: boolean; rangeLabel: string; mates: { id: string; name: string }[] };

/** What the "add a substitute" form needs for each team: its division's range, and
 *  the Academy team's other squad, who can sub for each other. */
export async function subSetup(teamIds: string[]): Promise<Map<string, SubSetup>> {
  const [teams, ranges] = await Promise.all([prisma.team.findMany({ where: { id: { in: teamIds } }, select: TEAM }), rangesFor(teamIds)]);
  const parentIds = teams.map((t) => t.parentTeamId).filter((x): x is string => !!x);
  const squads = parentIds.length
    ? await prisma.team.findMany({
        where: { parentTeamId: { in: parentIds }, seasonId: { in: teams.map((t) => t.seasonId) }, origin: "ACP_SQUAD" },
        select: { id: true, parentTeamId: true, seasonId: true, members: { select: { person: { select: { id: true, firstName: true, lastName: true, coach: { select: { id: true } } } } }, orderBy: { person: { firstName: "asc" } } } },
      })
    : [];
  return new Map(teams.map((t) => {
    const range = ranges.get(t.id)!;
    return [t.id, {
      divisionName: t.division?.name ?? null, needsRating: range.kind !== "SCHOOL", rangeLabel: rangeText(range),
      mates: !t.parentTeamId ? [] : squads.filter((s) => s.id !== t.id && s.parentTeamId === t.parentTeamId && s.seasonId === t.seasonId)
        .flatMap((s) => s.members.filter((m) => !m.person.coach).map((m) => ({ id: m.person.id, name: `${m.person.firstName} ${m.person.lastName}` }))),
    }];
  }));
}

/** The person a captain typed in: the one already on file with that name and email
 *  (their own or a parent's), or a new record that still needs a waiver. */
async function findOrCreateSub(p: { firstName: string; lastName: string; email: string; phone: string | null; isMinor: boolean }): Promise<string> {
  const same = { equals: p.email, mode: "insensitive" as const };
  const found = await prisma.person.findFirst({
    where: {
      firstName: { equals: p.firstName, mode: "insensitive" }, lastName: { equals: p.lastName, mode: "insensitive" },
      OR: [{ email: same }, { email2: same }, { email3: same }, { guardian: { email: same } }],
    },
    orderBy: { waiverSignedAt: { sort: "desc", nulls: "last" } },
    select: { id: true },
  });
  return found?.id ?? (await prisma.person.create({ data: p, select: { id: true } })).id;
}

const scoresIn = (f: { status: string; scoreStatus: string }) => ["COMPLETED", "FORFEITED"].includes(f.status) || f.scoreStatus !== "NONE";

/** Swap one player for another in a side's submitted line-up, if they're in it and
 *  no scores have been entered. */
async function swapInLineup(fixtureId: string, teamId: string, out: string | null, into: string | null): Promise<boolean> {
  if (!out) return false;
  const f = await prisma.fixture.findUnique({ where: { id: fixtureId }, include: { lines: true } });
  if (!f || scoresIn(f)) return false;
  const side = teamId === f.homeTeamId ? "HOME" : "AWAY";
  const four = rotationLineup(f.lines, side);
  if (!four.includes(out) || (into && four.includes(into))) return false;
  await writeRotationLineup(fixtureId, side, four.map((id) => (id === out ? into : id)));
  return true;
}

type MatchInfo = { id: string; seasonId: string; scheduledAt: Date; matchType: string; homeTeamId: string | null; awayTeamId: string | null; homeTeam: { name: string } | null; awayTeam: { name: string } | null; facility: { name: string } | null };
const MATCH = { id: true, seasonId: true, scheduledAt: true, matchType: true, homeTeamId: true, awayTeamId: true, homeTeam: { select: { name: true } }, awayTeam: { select: { name: true } }, facility: { select: { name: true } } } as const;
const matchName = (f: MatchInfo) => `${f.homeTeam?.name ?? "Home"} vs ${f.awayTeam?.name ?? "Away"} on ${fixtureWhen(f)}`;

async function tell(personId: string | null | undefined, f: MatchInfo, subject: string, body: string): Promise<void> {
  if (!personId) return;
  await dispatchMessage({ senderId: null, seasonId: f.seasonId, audienceType: "SINGLE_PERSON", audienceRef: personId, channels: ["IN_APP", "EMAIL"], triggerType: "MATCH_NOTICE", subject, body })
    .catch((e) => console.error("match sub notice failed", e));
}

/** Let the sub know where they stand. */
async function tellSub(sub: MatchSubView, f: MatchInfo): Promise<void> {
  const team = (sub.teamId === f.homeTeamId ? f.homeTeam : f.awayTeam)?.name ?? "an ACP team";
  const where = `${matchName(f)}${f.facility ? `, at ${f.facility.name}` : ""}`;
  if (sub.state === "CLEARED") return tell(sub.personId, f, `You're subbing for ${team}`, `${sub.person.firstName} is cleared to play as a substitute for ${team}: ${where}. There's no charge. Questions go to the team's captain.`);
  if (sub.state === "DECLINED") return tell(sub.personId, f, `Not subbing for ${team}`, `${sub.person.firstName} won't be playing as a substitute for ${team} in ${where}. Questions? Contact team@purepickleball.com.`);
  const link = sub.open.includes("WAIVER")
    ? ` The participation waiver has to be signed first: ${appUrl()}/waiver/sign?token=${encodeURIComponent(await signWaiverToken((await prisma.person.findUnique({ where: { id: sub.personId }, select: { guardianId: true } }))?.guardianId ?? sub.personId))}`
    : "";
  const review = sub.state === "REVIEW" ? " The Commissioner also has to approve this before the match." : "";
  return tell(sub.personId, f, `You've been asked to sub for ${team}`, `${sub.person.firstName} has been asked to play as a substitute for ${team}: ${where}. There's no charge.${link}${review}`);
}

export type AddSubInput = {
  fixtureId: string; teamId: string; actorId: string;
  personId: string | null; typed: { firstName: string; lastName: string; email: string; phone: string | null; isMinor: boolean } | null;
  replacesId: string | null; rating: number | null;
};

/** Record a captain- or coach-certified substitute. Returns an error code, or where
 *  the sub now stands. The caller has already checked who is asking. */
export async function addMatchSub(x: AddSubInput): Promise<{ err: string } | { state: SubState["state"]; lineup: boolean }> {
  const f = await prisma.fixture.findUnique({ where: { id: x.fixtureId }, include: { homeTeam: { select: { name: true } }, awayTeam: { select: { name: true } }, facility: { select: { name: true } }, lines: true } });
  if (!f) return { err: "nofixture" };
  const side = x.teamId === f.homeTeamId ? "HOME" : x.teamId === f.awayTeamId ? "AWAY" : null;
  if (!side) return { err: "noteam" };
  const roster = new Set((await prisma.teamMember.findMany({ where: { teamId: x.teamId }, select: { personId: true } })).map((m) => m.personId));
  if (x.replacesId && !roster.has(x.replacesId)) return { err: "notonroster" };
  if (x.personId) {
    // Picked from the other squad: never accept an id that isn't on that list.
    if (!(await subSetup([x.teamId])).get(x.teamId)?.mates.some((m) => m.id === x.personId)) return { err: "subwho" };
  } else if (!x.typed) return { err: "subwho" };

  const personId = x.personId ?? (await findOrCreateSub(x.typed!));
  if (roster.has(personId)) return { err: "subonteam" };
  if (await prisma.coach.count({ where: { personId } })) return { err: "coachplayer" };
  const others = await prisma.matchSub.findMany({ where: { fixtureId: x.fixtureId, status: { not: "DECLINED" } } });
  if (rotationLineup(f.lines, side === "HOME" ? "AWAY" : "HOME").includes(personId) || others.some((o) => o.personId === personId && o.teamId !== x.teamId)) return { err: "otherside" };
  if (x.replacesId && others.some((o) => o.teamId === x.teamId && o.replacesId === x.replacesId && o.personId !== personId)) return { err: "subtaken" };
  const key = { fixtureId_teamId_personId: { fixtureId: x.fixtureId, teamId: x.teamId, personId } };
  const before = await prisma.matchSub.findUnique({ where: key });
  if (before?.status === "DECLINED") return { err: "subdeclined" };

  const cert = { replacesId: x.replacesId, certifiedRating: x.rating, certifiedById: x.actorId, certifiedAt: new Date() };
  // A different rating is a new certification, so an earlier approval no longer covers it.
  const reset = before && before.certifiedRating !== x.rating ? { status: "OPEN", decidedById: null, decidedAt: null, ratingReview: null } : {};
  const row = await prisma.matchSub.upsert({ where: key, create: { fixtureId: x.fixtureId, teamId: x.teamId, personId, ...cert }, update: { ...cert, ...reset } });
  const sub = (await subsForFixtures([x.fixtureId])).find((s) => s.id === row.id)!;
  await audit({ actorId: x.actorId, entityType: "Fixture", entityId: x.fixtureId, action: "SUB_CERTIFIED", summary: `Certified ${sub.name} as a sub${sub.replacesName ? ` for ${sub.replacesName}` : ""}${x.rating != null ? `, rating ${x.rating}` : ""}: ${sub.state.toLowerCase()}` });
  const lineup = sub.state === "CLEARED" ? await swapInLineup(x.fixtureId, x.teamId, x.replacesId, personId) : false;
  if (scoresIn(f)) return { state: sub.state, lineup }; // recorded after the fact by the office
  await tellSub(sub, f);
  if (sub.state !== "CLEARED") {
    const team = (side === "HOME" ? f.homeTeam : f.awayTeam)?.name ?? "A team";
    await notifyLeagueOffice({
      subject: "Substitute needs review", seasonId: f.seasonId, fixtureId: f.id,
      body: `${team} asked for ${sub.name} as a substitute in ${matchName(f)}. They can't play yet because ${sub.reasons.join(", and ")}.${sub.state === "WAIVER" ? " They've been sent the waiver and are cleared as soon as it's signed." : ""}`,
    });
  }
  return { state: sub.state, lineup };
}

/** Take a sub off a match and put the player they replaced back in the line-up. */
export async function removeMatchSub(subId: string, fixtureId: string, teamIds: string[] | null, actorId: string): Promise<string | null> {
  const row = await prisma.matchSub.findUnique({ where: { id: subId }, include: { person: { select: { firstName: true, lastName: true } }, fixture: { select: { ...MATCH, status: true, scoreStatus: true } } } });
  if (!row || row.fixtureId !== fixtureId) return "nosub";
  if (teamIds && !teamIds.includes(row.teamId)) return "notyours";
  if (scoresIn(row.fixture)) return "subplayed";
  await swapInLineup(fixtureId, row.teamId, row.personId, row.replacesId);
  // A declined sub stays on record, so the same player can't simply be asked for again.
  if (row.status !== "DECLINED") {
    await prisma.matchSub.delete({ where: { id: row.id } });
    await tell(row.personId, row.fixture, "You're no longer needed as a sub", `${row.person.firstName} is no longer needed as a substitute in ${matchName(row.fixture)}.`);
  }
  await audit({ actorId, entityType: "Fixture", entityId: fixtureId, action: "SUB_REMOVED", summary: `Removed ${row.person.firstName} ${row.person.lastName} as a sub` });
  return null;
}

/** The Commissioner's (or an Admin's) decision. APPROVE covers the rating or age, never
 *  the waiver or a suspension. VERIFIED and QUESTIONED only record a look at the rating. */
export async function reviewMatchSub(subId: string, fixtureId: string, decision: string, note: string | null, actorId: string): Promise<string | null> {
  const row = await prisma.matchSub.findUnique({ where: { id: subId }, include: { fixture: { select: { ...MATCH, status: true, scoreStatus: true } } } });
  if (!row || row.fixtureId !== fixtureId) return "nosub";
  const data = decision === "APPROVE" ? { status: "APPROVED" } : decision === "DECLINE" ? { status: "DECLINED" }
    : decision === "VERIFIED" || decision === "QUESTIONED" ? { ratingReview: decision } : null;
  if (!data) return "op";
  if (decision === "DECLINE" && scoresIn(row.fixture)) return "subplayed";
  await prisma.matchSub.update({ where: { id: subId }, data: { ...data, ...("status" in data ? { decidedById: actorId, decidedAt: new Date() } : {}), ...(note ? { note } : {}) } });
  const sub = (await subsForFixtures([fixtureId])).find((s) => s.id === subId)!;
  await audit({ actorId, entityType: "Fixture", entityId: fixtureId, action: `SUB_${decision}`, summary: `${sub.name} as a sub: ${decision.toLowerCase()}${note ? ` (${note})` : ""}` });
  if (!("status" in data)) return null;
  if (sub.state === "CLEARED") await clearSub(sub, row.fixture);
  else {
    if (sub.state === "DECLINED") await swapInLineup(fixtureId, sub.teamId, sub.personId, sub.replacesId);
    await tellSub(sub, row.fixture);
    await tellCaptain(sub, row.fixture, sub.state === "DECLINED" ? `The Commissioner declined ${sub.name} as your substitute${note ? `: ${note}` : ""}.` : `The Commissioner approved ${sub.name} as your substitute, but they still can't play because ${sub.reasons.join(", and ")}.`);
  }
  return null;
}

async function tellCaptain(sub: MatchSubView, f: MatchInfo, text: string): Promise<void> {
  const team = await prisma.team.findUnique({ where: { id: sub.teamId }, select: { teamContactId: true } });
  await tell(team?.teamContactId, f, `Your substitute: ${sub.name}`, `${text} Match: ${matchName(f)}. ${appUrl()}/portal/matches`);
}

async function clearSub(sub: MatchSubView, f: MatchInfo): Promise<void> {
  const swapped = await swapInLineup(f.id, sub.teamId, sub.replacesId, sub.personId);
  await tellSub(sub, f);
  await tellCaptain(sub, f, `${sub.name} is cleared to play.${swapped ? ` They've replaced ${sub.replacesName} in your line-up.` : " Choose them in your line-up."}`);
}

/** After a waiver is signed: anyone in the family waiting on it is cleared. */
export async function clearSubsAfterWaiver(personIds: string[]): Promise<void> {
  const waiting = await prisma.matchSub.findMany({
    where: { personId: { in: personIds }, status: { not: "DECLINED" }, fixture: { status: { in: ["SCHEDULED", "CONFIRMED", "RESCHEDULED"] }, scoreStatus: "NONE" } },
    include: { fixture: { select: MATCH } },
  });
  for (const w of waiting) {
    const sub = (await subsForFixtures([w.fixtureId])).find((s) => s.id === w.id);
    if (sub?.state === "CLEARED") await clearSub(sub, w.fixture);
  }
}

/** Why these players can't take the court in this match for this team, or null. With
 *  `played`, the office is correcting who really played, so only identity is checked. */
export async function lineupProblem(fixtureId: string, teamId: string, four: string[], otherSide: (string | null)[], played = false): Promise<string | null> {
  if (four.some((id) => otherSide.includes(id))) return "otherside";
  const onRoster = new Set((await prisma.teamMember.findMany({ where: { teamId, personId: { in: four } }, select: { personId: true } })).map((m) => m.personId));
  const subs = (await subsForFixtures([fixtureId])).filter((s) => s.teamId === teamId && four.includes(s.personId) && !onRoster.has(s.personId));
  if (four.some((id) => !onRoster.has(id) && !subs.some((s) => s.personId === id))) return "notonroster";
  if (await prisma.coach.count({ where: { personId: { in: four } } })) return "coachplayer";
  if (!played && await prisma.person.count({ where: { id: { in: four }, leagueSuspendedAt: { not: null } } })) return "suspended";
  if (!played && subs.some((s) => s.state !== "CLEARED")) return "subnotready";
  if (subs.some((s) => s.replacesId && four.includes(s.replacesId))) return "subandplayer";
  return null;
}

/** Suspend a player from ACP matches, or lift it. Suspending also takes them out of
 *  line-ups for matches not yet played, and tells those captains. */
export async function setLeagueSuspension(personId: string, on: boolean, note: string | null, actorId: string): Promise<string | null> {
  const p = await prisma.person.findUnique({ where: { id: personId }, select: { firstName: true, lastName: true } });
  if (!p) return "nosub";
  await prisma.person.update({ where: { id: personId }, data: { leagueSuspendedAt: on ? new Date() : null, leagueSuspensionNote: on ? note : null } });
  await audit({ actorId, entityType: "Person", entityId: personId, action: on ? "league.suspend" : "league.unsuspend", summary: `${on ? "Suspended" : "Lifted the suspension of"} ${p.firstName} ${p.lastName} ${on ? "from ACP matches" : ""}${on && note ? `: ${note}` : ""}`.trim() });
  if (!on) return null;
  const fixtures = await prisma.fixture.findMany({
    where: {
      status: { in: ["SCHEDULED", "CONFIRMED", "RESCHEDULED"] }, scoreStatus: "NONE", season: { matchFormat: "ROTATION" },
      lines: { some: { OR: [{ homePlayer1Id: personId }, { homePlayer2Id: personId }, { awayPlayer1Id: personId }, { awayPlayer2Id: personId }] } },
    },
    include: { lines: true, homeTeam: { select: { name: true, teamContactId: true } }, awayTeam: { select: { name: true, teamContactId: true } }, facility: { select: { name: true } } },
  });
  for (const f of fixtures) {
    const home = rotationLineup(f.lines, "HOME").includes(personId);
    const teamId = home ? f.homeTeamId : f.awayTeamId;
    if (!teamId || !(await swapInLineup(f.id, teamId, personId, null))) continue;
    await tell((home ? f.homeTeam : f.awayTeam)?.teamContactId, f, "Your line-up needs a player", `${p.firstName} ${p.lastName} can't play in ${matchName(f)}, so your line-up has an open place. Choose another player or add a substitute: ${appUrl()}/portal/matches`);
  }
  return null;
}
