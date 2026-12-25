import { CaptainForm } from "@/components/CaptainForm";
import { captainChoices } from "@/lib/domain/rotationMatch";
import { DateField } from "@/components/DateField";
import { TimeSelect } from "@/components/TimeSelect";
import Link from "next/link";
import { fixtureWhen, formatDate } from "@/lib/time";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/RoadmapNote";
import { mintConsoleTicket, getSession } from "@/lib/auth";
import { can } from "@/lib/rbac";
import { CoachLeagueMatches } from "./CoachLeagueMatches";
import { teamConfirmation, shouldEscalate, minConfirmedPlayers } from "@/lib/domain/availability";
import { EditableFixtureRow } from "@/components/EditableFixtureRow";
import { leagueStandingsByDivision, type LeagueStandingRow } from "@/lib/domain/leagueStandings";
import { groupTeamsIntoBrackets, bracketKeyForTeam, bracketLabel } from "@/lib/domain/bracketGroups";
import { BracketSelect } from "@/components/BracketSelect";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { subsForFixtures } from "@/lib/domain/matchSubs";
import { MATCH_ERRORS, MATCH_OK, matchError } from "./messages";
import { CreateLeagueForm } from "./CreateLeagueForm";
import { isRotation, leagueWeekText, leagueWeeks, seasonWeeks } from "@/lib/domain/seasonCalendar";
import { avgDiff } from "@/lib/domain/standings";
import { MATCH_TYPES, matchTypeShort } from "@/lib/domain/matchType";
import { ScoringFormatFields } from "@/components/ScoringFormatFields";
import { DEFAULT_SCORING, scoringFormatOf, scoringShort } from "@/lib/domain/scoringFormat";

export const dynamic = "force-dynamic";

export const metadata = { title: "League" };

const iso = (d: Date) => new Date(d).toISOString().slice(0, 10);
const hhmm = (d: Date) => new Date(d).toISOString().slice(11, 16);

const OK: Record<string, string> = {
  ...MATCH_OK,
  suspended: "Player suspended from ACP matches and taken out of any upcoming line-ups.",
  unsuspended: "Suspension lifted.",
  generateFixtures: "Bracketed round-robins generated — each team plays the others in its gender + level bracket.",
  editFixture: "Match updated.",
  setBracket: "Team moved — brackets updated. Regenerate matches to rebuild the round-robins.",
  clearFixtures: "Matches cleared — schedule or regenerate when ready.",
  sendMatchNotice: "Match notice sent to both teams.",
  sendEscalationAlert: "48-hour alert sent.",
  createLeague: "New league created and set active.",
  addMatch: "Match scheduled — assign teams later by editing the row if you left them TBD.",
  addLeagueTeam: "Team added to the league.",
  removeLeagueTeam: "Team removed from the league.",
  setScoringFormat: "Scoring format updated.",
  generateRotation: "Home-and-away matches created.",
  syncSquads: "ACP teams are up to date.",
  rebalanceSquads: "Top four players set as Team A.",
  moveSquadPlayer: "Player moved.",
};

const ERRORS: Record<string, string> = {
  ...MATCH_ERRORS,
  suspendwho: "Choose a player.",
  auth: "Not authorized to manage the league.",
  noseason: "No active league — create one first.",
  badbracket: "That isn't a valid bracket (use a DUPR band like W3.0 / M3.5, or ELE / MID / HS).",
  notpublished: "Only published teams can join the league. Publish it in Team Build first.",
  norisk: "No teams are currently at risk — nothing to escalate.",
  leaguefields: "Enter a league name and both dates.",
  leaguedates: "Check the dates — the end must be on or after the start.",
  matchteams: "Pick both teams for the match.",
  matchsame: "A team can't play itself — pick two different teams.",
  matchdate: "Pick a date for the match.",
  matchslot: "Pick a match day and a start time.",
  noacademy: "No Spring Academy season with teams was found. Create the season in Season Setup and build its teams first.",
  courts: "Those courts aren't free.",
  fewteams: "Add at least two teams to the league before generating matches.",
  hasfixtures: "Matches already exist — clear them first to regenerate.",
  op: "Unknown operation.",
};

export default async function LeaguePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const ticket = await mintConsoleTicket();

  // Coaches see a focused view of only their teams' matches (enter scores,
  // accept/dispute the opponent's). Scheduling admins get the full hub below.
  const session = await getSession();
  const roles = session?.roles ?? (session?.role ? [session.role] : []);
  if (!can(roles, "manageScheduling")) {
    return (
      <div className="space-y-6">
        {sp.ok && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{OK[sp.ok] ?? "Done."}</p>}
        {sp.err && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{matchError(sp.err, sp.msg, ERRORS)}</p>}
        <CoachLeagueMatches personId={session?.personId ?? ""} ticket={ticket} />
      </div>
    );
  }

  // The live league by default. A later season can be opened and set up before it
  // goes live, so preparing Spring never disturbs Fall.
  const [chosen, live, ahead] = await Promise.all([
    sp.season ? prisma.season.findFirst({ where: { id: sp.season, program: "ACP" } }) : null,
    prisma.season.findFirst({ where: { active: true, program: "ACP" } }),
    prisma.season.findMany({ where: { active: false, program: "ACP", matchFormat: "ROTATION" }, orderBy: { startDate: "asc" }, select: { id: true, name: true } }),
  ]);
  const season = chosen ?? live;
  const tabs = [...(live ? [{ id: live.id, name: live.name, href: "/console/league" }] : []), ...ahead.map((a) => ({ ...a, href: `/console/league?season=${a.id}` }))];
  const seasonTabs = tabs.length > (season && live ? 1 : 0) ? (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Season</span>
      {tabs.map((t) => (
        <Link key={t.id} href={t.href} className={`rounded-full px-3 py-1 font-medium ${t.id === season?.id ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>{t.name}</Link>
      ))}
    </div>
  ) : null;

  if (!season) {
    return (
      <div className="space-y-6">
        {seasonTabs}
        <PageHeader title="ACP League" subtitle="Add your published teams, schedule matches, enter scores — the leaderboard builds itself." />
        {sp.err && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{matchError(sp.err, sp.msg, ERRORS)}</p>}
        <div className="card space-y-4">
          <div>
            <h2 className="font-semibold text-slate-900">Create your league</h2>
            <p className="mt-0.5 text-sm text-slate-600">
              A league is a round-robin of matches between teams that produces a live leaderboard. Create one to
              get started — then add any of your published teams to it.
            </p>
          </div>
          <CreateLeagueForm ticket={ticket} />
        </div>
      </div>
    );
  }

  const rotation = isRotation(season);
  const matchWeeks = rotation ? leagueWeeks(seasonWeeks(season)) : [];

  const [leagueEntries, facilities, fixtures, divisionStandings] = await Promise.all([
    prisma.leagueTeam.findMany({
      where: { seasonId: season.id },
      include: { team: { select: { id: true, name: true, published: true, divisionCode: true, gender: true, levelBand: true, division: { select: { name: true } }, facility: { select: { name: true } }, parentTeamId: true, teamContactId: true, teamContact: { select: { firstName: true, lastName: true } }, _count: { select: { members: true } },
        members: { select: { personId: true, person: { select: { firstName: true, lastName: true, duprRating: true } } }, orderBy: { person: { lastName: "asc" } } } } } },
      orderBy: { team: { name: "asc" } },
    }),
    prisma.facility.findMany({ where: { archived: false }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.fixture.findMany({
      where: { seasonId: season.id },
      include: {
        homeTeam: { include: { members: true } },
        awayTeam: { include: { members: true } },
        facility: true,
        confirmations: true,
      },
      orderBy: [{ weekNumber: "asc" }, { scheduledAt: "asc" }],
      take: 200,
    }),
    leagueStandingsByDivision(season.id),
  ]);

  const rosterTeams = leagueEntries.map((e) => e.team);
  const rosterIds = rosterTeams.map((t) => t.id);
  // An Academy team's other squad, for moving players between A and B.
  const siblingOf = new Map(rosterTeams.flatMap((t) => {
    const other = t.parentTeamId && rosterTeams.find((x) => x.id !== t.id && x.parentTeamId === t.parentTeamId);
    return other ? [[t.id, other.name] as const] : [];
  }));
  // ACP matches have no coach or staff there, so each team needs a captain.
  const captainOptions = rotation ? await captainChoices(rosterIds) : new Map<string, { id: string; name: string }[]>();
  const noCaptain = rotation ? rosterTeams.filter((t) => t._count.members > 0 && !t.teamContactId).map((t) => t.name) : [];
  const open = rotation ? fixtures.filter((f) => ["SCHEDULED", "CONFIRMED", "RESCHEDULED"].includes(f.status)).map((f) => f.id) : [];
  const allSubs = rotation ? await subsForFixtures(open) : [];
  const subsWaiting = allSubs.filter((s) => s.state === "REVIEW");
  const suspended = rotation ? await prisma.person.findMany({ where: { leagueSuspendedAt: { not: null } }, select: { id: true, firstName: true, lastName: true, leagueSuspendedAt: true, leagueSuspensionNote: true }, orderBy: { lastName: "asc" } }) : [];
  const suspendable = rotation ? [...new Map([...rosterTeams.flatMap((t) => t.members.map((m) => [m.personId, `${m.person.firstName} ${m.person.lastName} (${t.name})`] as const)), ...allSubs.map((s) => [s.personId, `${s.name} (substitute)`] as const)]).entries()]
    .filter(([id]) => !suspended.some((p) => p.id === id)).sort((a, b) => a[1].localeCompare(b[1])) : [];
  // Bracket groups (gender + level) over the league roster — teams only play
  // within their own group, so this drives the generate warnings and the grouped
  // leaderboard below.
  const rosterGroups = groupTeamsIntoBrackets(rosterTeams);
  const playableGroups = rosterGroups.filter((g) => g.teams.length >= 2);
  const shortGroups = rosterGroups.filter((g) => g.teams.length < 2);
  // Any team not yet in the league — the pool to add from. No publish
  // requirement: teams can join before they're fully set up.
  const availableTeams = await prisma.team.findMany({
    where: {
      isTest: false, id: { notIn: rosterIds.length ? rosterIds : ["__none__"] },
      // A rotation league is played by its own season's 4-player teams.
      ...(rotation ? { seasonId: season.id, origin: { not: "PURE_ACADEMY" } } : {}),
    },
    select: { id: true, name: true, published: true, origin: true, division: { select: { name: true } }, facility: { select: { name: true } } },
    orderBy: { name: "asc" },
  });

  const completedFixtures = fixtures.filter((f) => f.status === "COMPLETED" || f.status === "FORFEITED").length;
  const now = new Date();

  // Simple three-step progress reflecting exactly what an admin does here.
  const steps = [
    { n: 1, label: "Add teams", done: rosterTeams.length >= 2, detail: `${rosterTeams.length} in the league` },
    { n: 2, label: "Set matches", done: fixtures.length > 0, detail: fixtures.length > 0 ? `${fixtures.length} scheduled` : "none yet" },
    { n: 3, label: "Enter scores", done: fixtures.length > 0 && completedFixtures === fixtures.length, detail: `${completedFixtures}/${fixtures.length || 0} played` },
  ];

  // Confirmation status per fixture (upcoming window only).
  const withStatus = fixtures.map((f) => {
    const teams = [f.homeTeam, f.awayTeam].filter(Boolean).map((team) => {
      const statuses = team!.members.map(
        (m) => f.confirmations.find((c) => c.personId === m.personId)?.status ?? "UNCONFIRMED"
      );
      for (const s of allSubs) if (s.fixtureId === f.id && s.teamId === team!.id && s.state === "CLEARED") statuses.push("PLAYING");
      const tc = teamConfirmation(team!.id, team!.name, team!.members.length, statuses, f.matchType);
      return { ...tc, atRisk: shouldEscalate(f.scheduledAt, now, tc) };
    });
    return { fixture: f, teams, anyRisk: teams.some((t) => t.atRisk) };
  });
  const upcoming = withStatus.filter(
    (w) => w.fixture.scheduledAt.getTime() > now.getTime() - 6 * 3.6e6 &&
      ["SCHEDULED", "CONFIRMED", "RESCHEDULED"].includes(w.fixture.status)
  );

  const rosterForRows = rosterTeams.map((t) => ({ id: t.id, name: t.name }));

  return (
    <div className="space-y-6">
      {seasonTabs}
      <PageHeader
        title={season.name}
        subtitle={rotation
          ? "Four players a team, two courts, six games. Create the ACP teams, generate home-and-away matches, enter scores."
          : "Add your published teams, schedule matches, enter scores — the leaderboard builds itself."}
      />
      {rotation && !season.active && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">
          This season isn&apos;t live yet. You can set it up here; coaches and the public still see the live season until you activate this one in <Link href="/console/setup" className="underline">Season Setup</Link>.
        </p>
      )}

      {sp.ok && (
        <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {OK[sp.ok] ?? "Done."}
          {sp.ok === "generateFixtures" && sp.brackets ? ` ${sp.brackets} bracket${sp.brackets === "1" ? "" : "s"} scheduled.` : ""}
          {sp.ok === "generateFixtures" && sp.skipped ? ` Skipped (needs 2+ teams): ${decodeURIComponent(sp.skipped)}.` : ""}
          {sp.ok === "generateRotation" && sp.n ? ` ${sp.n} scheduled.` : ""}
          {["generateRotation", "syncSquads", "rebalanceSquads"].includes(sp.ok ?? "") && sp.msg ? ` ${sp.msg}` : ""}
        </p>
      )}
      {sp.err && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{matchError(sp.err, sp.msg, ERRORS)}</p>}

      {/* Three-step guide — exactly the flow: add teams → set matches → enter scores */}
      <div className="card">
        <ol className="grid gap-3 sm:grid-cols-3">
          {steps.map((s) => (
            <li key={s.n} className={`flex items-center gap-3 rounded-xl border p-3 ${s.done ? "border-emerald-200 bg-emerald-50/40" : "border-slate-200"}`}>
              <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-bold ${s.done ? "bg-emerald-500 text-white" : "bg-brand-900 text-white"}`}>
                {s.done ? "✓" : s.n}
              </span>
              <div>
                <div className="text-sm font-semibold text-slate-800">{s.label}</div>
                <div className="text-xs text-slate-500">{s.detail}</div>
              </div>
            </li>
          ))}
        </ol>
      </div>

      {/* STEP 1 — Teams in the league */}
      <div className="card space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-slate-900"><span className="text-slate-400">Step 1 ·</span> Teams in the league</h2>
            <p className="mt-0.5 text-sm text-slate-500">{rotation ? "Each full Academy team of 8 enters two 4-player ACP teams. Independent 4-player teams join from an ACP entry." : "Add any team — it doesn't need to be published or fully set up. Every team you add plays in the round-robin and appears on the leaderboard."}</p>
          </div>
          <span className="text-xs text-slate-400">{rosterTeams.length} team{rosterTeams.length === 1 ? "" : "s"}</span>
        </div>

        {rotation && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-brand-50 p-4 ring-1 ring-brand-100">
            <div className="max-w-xl">
              <h3 className="text-sm font-semibold text-slate-800">Create ACP teams from Academy teams</h3>
              <p className="mt-0.5 text-sm text-slate-600">
                Gives each Academy team two 4-player teams, A and B, with the same coach, venue and division. Do this before anyone signs up: you can
                book the matches now, and players are added to A and B as they join (within 15 minutes, or when you press Update).
                After coaches have seen everyone play, put each Academy team&apos;s top four by DUPR on Team A. Then open a team below to move anyone the coach would place differently.
              </p>
            </div>
            <form method="POST" action="/api/console/league">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="syncSquads" />
              <input type="hidden" name="seasonId" value={season.id} />
              <button className="btn-primary text-sm">{rosterTeams.length ? "Update ACP teams" : "Create ACP teams"}</button>
            </form>
            {siblingOf.size > 0 && (
              <ConfirmSubmit
                action="/api/console/league"
                fields={{ ticket, op: "rebalanceSquads", seasonId: season.id }}
                label="Put top four on Team A"
                confirm="Put every Academy team's top four players by DUPR on Team A and the rest on Team B? This undoes any moves you made by hand. Teams with a line-up already in are left alone."
                className="btn-secondary text-sm"
              />
            )}
          </div>
        )}

        {subsWaiting.length > 0 && (
          <div className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <p className="font-medium">Substitutes waiting for the Commissioner</p>
            <ul className="mt-1 space-y-0.5">
              {subsWaiting.map((s) => <li key={s.id}><Link href={`/console/league/${s.fixtureId}`} className="underline">{s.name} for {rosterTeams.find((t) => t.id === s.teamId)?.name ?? "a team"}</Link>: {s.reasons.join(", and ")}</li>)}
            </ul>
          </div>
        )}

        {noCaptain.length > 0 && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
            {noCaptain.length} team{noCaptain.length === 1 ? " has" : "s have"} players but no captain: {noCaptain.slice(0, 12).join(", ")}{noCaptain.length > 12 ? ` and ${noCaptain.length - 12} more` : ""}. The captain is the adult in charge at matches. Teams can name one in their portal, or open a team below.
          </p>
        )}

        {rosterTeams.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500">
            No teams in the league yet. Add teams {rotation ? "with the button above" : "from the list below"}.
          </p>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-lg ring-1 ring-slate-100">
            {rosterTeams.map((t) => (
              <li key={t.id} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-sm">
                <span className="font-medium text-slate-800">
                  {t.name}
                  <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">{bracketLabel(bracketKeyForTeam(t))}</span>
                  <span className="ml-2 text-xs font-normal text-slate-400">{t.facility?.name ?? (rotation ? "no venue" : "hub TBD")}</span>
                  {rotation && t._count.members < 4 && <span className="ml-2 badge bg-amber-100 text-amber-800">{t._count.members} of 4 players</span>}
                  {rotation && t.members.length > 0 && (
                    <details className="mt-1 font-normal">
                      <summary className="cursor-pointer text-xs text-slate-500">{t.members.length} player{t.members.length === 1 ? "" : "s"} · captain: {t.teamContact ? `${t.teamContact.firstName} ${t.teamContact.lastName}` : "none yet"}</summary>
                      <div className="mt-2"><CaptainForm ticket={ticket} teamId={t.id} seasonId={season.id} choices={captainOptions.get(t.id) ?? []} current={t.teamContactId} /></div>
                      <ul className="mt-1 space-y-1">
                        {t.members.map((m) => (
                          <li key={m.personId} className="flex items-center gap-3 text-slate-600">
                            <span>{m.person.firstName} {m.person.lastName}{m.person.duprRating ? <span className="text-slate-400"> ({m.person.duprRating})</span> : null}</span>
                            {siblingOf.get(t.id) && (
                              <form method="POST" action="/api/console/league">
                                <input type="hidden" name="ticket" value={ticket} />
                                <input type="hidden" name="op" value="moveSquadPlayer" />
                                <input type="hidden" name="seasonId" value={season.id} />
                                <input type="hidden" name="fromTeamId" value={t.id} />
                                <input type="hidden" name="personId" value={m.personId} />
                                <button className="btn-link text-xs">Move to {siblingOf.get(t.id)}</button>
                              </form>
                            )}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </span>
                <ConfirmSubmit
                  action="/api/console/league"
                  fields={{ ticket, op: "removeLeagueTeam", seasonId: season.id, teamId: t.id }}
                  label="Remove"
                  confirm={`Remove ${t.name} from the league? ${siblingOf.get(t.id) ? `Its players move to ${siblingOf.get(t.id)}. ` : ""}Existing matches stay on the record — clear & regenerate to rebuild the round-robin without it.`}
                  className="btn-ghost text-xs text-rose-600"
                />
              </li>
            ))}
          </ul>
        )}

        {/* Add teams — any team, published or not */}
        <div className="rounded-lg bg-slate-50 p-4 ring-1 ring-slate-100">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-800">Add a team</h3>
            {availableTeams.length > 0 && (
              <form method="POST" action="/api/console/league">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="addAllLeagueTeams" />
                <input type="hidden" name="seasonId" value={season.id} />
                <button className="btn-secondary text-xs">Add all {availableTeams.length} teams</button>
              </form>
            )}
          </div>
          {availableTeams.length === 0 ? (
            <p className="text-sm text-slate-500">
              {rosterTeams.length > 0
                ? (rotation ? "Every ACP team for this season is already in the league." : "Every team is already in the league.")
                : rotation ? <>No other ACP teams for this season. Independent teams appear here once their <Link href="/console/acp" className="text-brand-700 underline">ACP entry</Link> is converted into a team.</>
                : <>No teams exist yet. Build teams in <Link href="/console/teams" className="text-brand-700 underline">Team Build</Link>, or convert an <Link href="/console/acp" className="text-brand-700 underline">ACP entry</Link> into a team, then add them here.</>}
            </p>
          ) : (
            <form method="POST" action="/api/console/league" className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="addLeagueTeam" />
              <input type="hidden" name="seasonId" value={season.id} />
              <div>
                <label className="label">Team</label>
                <select name="teamId" className="input min-w-[16rem]" required>
                  <option value="">Choose a team…</option>
                  {availableTeams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {t.division?.name ? ` · ${t.division.name}` : ""}
                      {t.facility?.name ? ` · ${t.facility.name}` : ""}
                      {t.published ? "" : " · draft"}
                    </option>
                  ))}
                </select>
              </div>
              <button className="btn-primary">Add to league</button>
            </form>
          )}
        </div>
      </div>

      {/* STEP 1b — Brackets (gender + level). Teams play only within their bracket. */}
      <div className="card space-y-3">
        <div>
          <h2 className="font-semibold text-slate-900"><span className="text-slate-400">Step 1b ·</span> Brackets</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Teams play only within their own gender + skill-level bracket (women vs women, men vs men, HS vs HS; 3.0 vs 3.0).
            A team&apos;s bracket follows its division — change it below to move a team. A bracket needs 2+ teams to generate play.
          </p>
        </div>
        {rosterTeams.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500">Add teams above, then set each team&apos;s bracket here.</p>
        ) : (
          <div className="space-y-3">
            {rosterGroups.map((g) => (
              <div key={g.key} className={`rounded-lg border p-3 ${g.teams.length >= 2 ? "border-slate-200" : "border-amber-200 bg-amber-50/40"}`}>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-800">{g.label}</span>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${g.teams.length >= 2 ? "bg-brand-50 text-brand-700" : "bg-amber-100 text-amber-800"}`}>
                    {g.teams.length} team{g.teams.length === 1 ? "" : "s"}{g.teams.length < 2 ? " · needs 2+ to play" : ""}
                  </span>
                </div>
                <ul className="space-y-1.5">
                  {g.teams.map((t) => (
                    <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span className="font-medium text-slate-700">{t.name}</span>
                      <BracketSelect ticket={ticket} seasonId={season.id} teamId={t.id} current={bracketKeyForTeam(t)} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* STEP 2 — Matches */}
      <div className="card space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-slate-900"><span className="text-slate-400">Step 2 ·</span> Matches</h2>
            <p className="mt-0.5 text-sm text-slate-500">Lock in a date, time, and location — teams optional. Assign teams later by editing the row, or generate a full round-robin once every team is in.</p>
          </div>
          {fixtures.length > 0 && (
            <ConfirmSubmit
              action="/api/console/league"
              fields={{ ticket, op: "clearFixtures", seasonId: season.id }}
              label="Clear all matches"
              confirm="Delete every scheduled match for this league? Scores already entered will be lost. This can't be undone."
              danger
              className="text-xs text-rose-600 hover:underline"
            />
          )}
        </div>

        {
          <>
            <div className="grid gap-4 lg:grid-cols-2">
              {/* Schedule one match or slot — teams optional */}
              <div className="rounded-lg bg-slate-50 p-4 ring-1 ring-slate-100">
                <h3 className="mb-2 text-sm font-semibold text-slate-800">Schedule a match or slot</h3>
                <form method="POST" action="/api/console/league" className="grid gap-3">
                  <input type="hidden" name="ticket" value={ticket} />
                  <input type="hidden" name="op" value="addMatch" />
                  <input type="hidden" name="seasonId" value={season.id} />
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="label">Home team <span className="font-normal text-slate-400">(optional)</span></label>
                      <select name="homeTeamId" className="input">
                        <option value="">— TBD —</option>
                        {rosterTeams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="label">Away team <span className="font-normal text-slate-400">(optional)</span></label>
                      <select name="awayTeamId" className="input">
                        <option value="">— TBD —</option>
                        {rosterTeams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="label">Date</label>
                      <DateField name="scheduledAt" className="input" required />
                    </div>
                    <div>
                      <label className="label">Time</label>
                      <TimeSelect name="scheduledTime" className="input" defaultValue="18:00" />
                    </div>
                    <div>
                      <label className="label">Location{rotation && <span className="font-normal text-slate-400"> (home team&apos;s venue)</span>}</label>
                      <select name="facilityId" className="input">
                        <option value="">Hub TBD</option>
                        {facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="label">Courts <span className="font-normal text-slate-400">(optional)</span></label>
                      <input name="courtAllocation" className="input" placeholder={rotation ? "e.g. Courts 1–2" : "e.g. Courts 1–4"} />
                    </div>
                    {!rotation && <div className="sm:col-span-2">
                      <label className="label">Match type</label>
                      <select name="matchType" className="input" defaultValue="TEAM_3">
                        {MATCH_TYPES.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
                      </select>
                    </div>}
                  </div>
                  {rotation ? (
                    <label className="flex items-center gap-2 text-sm text-slate-600">
                      <input type="checkbox" name="force" value="1" /> Schedule anyway if the courts look taken
                    </label>
                  ) : <details className="rounded-lg border border-slate-200 bg-white p-3">
                    <summary className="cursor-pointer text-sm font-medium text-slate-700">Scoring format <span className="font-normal text-slate-400">(default: best 2 of 3 to 11, win by 2)</span></summary>
                    <div className="mt-3">
                      <ScoringFormatFields value={DEFAULT_SCORING} />
                    </div>
                  </details>}
                  <button className="btn-primary w-full sm:w-auto">Schedule</button>
                  <p className="text-xs text-slate-400">Leave the teams as TBD to secure a location and time now, then drop teams in from the table below.</p>
                </form>
              </div>

              {/* Generate round-robin — one per bracket (gender + level) */}
              <div className="rounded-lg bg-slate-50 p-4 ring-1 ring-slate-100">
                <h3 className="mb-2 text-sm font-semibold text-slate-800">{rotation ? "Generate home-and-away matches" : "Generate bracketed round-robins"}</h3>
                {rotation ? (
                  <p className="mb-3 text-sm text-slate-600">
                    One match a week per team for {matchWeeks.length} weeks ({matchWeeks.length ? `${formatDate(new Date(`${matchWeeks[0].startISO}T12:00:00Z`))} – ${formatDate(new Date(`${matchWeeks[matchWeeks.length - 1].endISO}T12:00:00Z`))}` : "none on the calendar"}),
                    skipping the break. Teams meet only their own bracket, home matches come out even, and each match takes two courts for two hours at the home team&apos;s venue.
                    If those courts are taken at your start time, the match moves later that day; if nothing is free it&apos;s left without a location for you to place.
                  </p>
                ) : <p className="mb-3 text-sm text-slate-600">
                  Teams play only within their own gender + skill-level bracket (women vs women, men vs men, HS vs HS; 3.0 vs 3.0).
                  Each bracket gets its own round-robin across the league weeks from {formatDate(season.startDate)}, skipping blackout dates. Edit any match afterward.
                </p>}

                {/* Bracket breakdown */}
                {rosterGroups.length > 0 && (
                  <div className="mb-3 flex flex-wrap gap-1.5">
                    {rosterGroups.map((g) => (
                      <span key={g.key} className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${g.teams.length >= 2 ? "bg-brand-50 text-brand-700" : "bg-amber-50 text-amber-700"}`}>
                        {g.label} · {g.teams.length} team{g.teams.length === 1 ? "" : "s"}{g.teams.length < 2 ? " (needs 2+)" : ""}
                      </span>
                    ))}
                  </div>
                )}
                {shortGroups.length > 0 && (
                  <p className="mb-3 text-xs text-amber-700">
                    {shortGroups.map((g) => g.label).join(", ")} {shortGroups.length === 1 ? "has" : "have"} only one team — those brackets are skipped until another team joins (or consolidate them into an adjacent level).
                  </p>
                )}

                {playableGroups.length === 0 ? (
                  <p className="text-sm text-slate-500">Add at least two teams in the same gender + level bracket to generate play.</p>
                ) : fixtures.length > 0 ? (
                  <p className="text-sm text-slate-500">
                    Matches already scheduled. <span className="text-slate-400">Clear all matches to regenerate.</span>
                  </p>
                ) : (
                  <form method="POST" action="/api/console/league">
                    <input type="hidden" name="ticket" value={ticket} />
                    <input type="hidden" name="op" value="generateFixtures" />
                    <input type="hidden" name="seasonId" value={season.id} />
                    {rotation && (
                      <div className="mb-3 grid gap-3 sm:grid-cols-2">
                        <div>
                          <label className="label" htmlFor="matchDay">Match day</label>
                          <select id="matchDay" name="matchDay" className="input" required defaultValue="">
                            <option value="" disabled>Choose a day…</option>
                            {[["MON", "Monday"], ["TUE", "Tuesday"], ["WED", "Wednesday"], ["THU", "Thursday"], ["FRI", "Friday"], ["SAT", "Saturday"], ["SUN", "Sunday"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          </select>
                        </div>
                        <div>
                          <label className="label">Start time</label>
                          <TimeSelect name="matchTime" className="input" required />
                        </div>
                      </div>
                    )}
                    <button className="btn-primary">Generate {playableGroups.length} bracket{playableGroups.length === 1 ? "" : "s"} ({playableGroups.reduce((n, g) => n + g.teams.length, 0)} teams)</button>
                  </form>
                )}
              </div>
            </div>

            {/* Fixtures table */}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs uppercase tracking-wide text-slate-400">
                  <tr><th className="py-2">Wk</th><th className="hidden sm:table-cell">Date</th><th>Home</th><th>Away</th><th className="hidden lg:table-cell">Type</th><th className="hidden md:table-cell">Location</th><th>Status</th><th></th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {fixtures.map((f) => (
                    <EditableFixtureRow
                      key={f.id}
                      ticket={ticket}
                      facilities={facilities}
                      teams={rosterForRows}
                      fixture={{
                        id: f.id,
                        weekNumber: f.weekNumber,
                        noLocation: rotation && !f.facilityId && f.status === "SCHEDULED",
                        dateISO: iso(f.scheduledAt),
                        timeHHMM: hhmm(f.scheduledAt),
                        dateLabel: fixtureWhen(f),
                        home: f.homeTeam?.name ?? "TBD",
                        away: f.awayTeam?.name ?? "TBD",
                        homeTeamId: f.homeTeamId ?? null,
                        awayTeamId: f.awayTeamId ?? null,
                        facilityId: f.facilityId ?? null,
                        facilityName: f.facility?.name ?? "—",
                        matchType: f.matchType,
                        matchTypeShort: matchTypeShort(f.matchType),
                        scoringShort: scoringShort(scoringFormatOf(f)),
                        courtAllocation: f.courtAllocation ?? null,
                        scoreStatus: f.scoreStatus,
                        status: f.status,
                      }}
                    />
                  ))}
                  {fixtures.length === 0 && (
                    <tr><td colSpan={8} className="py-8 text-center text-slate-400">No matches yet — schedule a slot or generate the round-robin above.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-slate-400">
              Enter scores on a match&apos;s own page (open it from the Status column) — the leaderboard below updates automatically.
            </p>
          </>
        }
      </div>

      {/* Confirmation dashboard — availability risk for upcoming matches */}
      {upcoming.length > 0 && (
        <div className="card">
          <h2 className="mb-3 font-semibold text-slate-900">Availability for upcoming matches</h2>
          <p className="mb-3 text-sm text-slate-500">
            A team below {minConfirmedPlayers(rotation ? "ROTATION_6" : null)} confirmed players inside 48 hours is at risk of forfeit — send the alert to the coach and admins.
          </p>
          <div className="space-y-3">
            {upcoming.map(({ fixture: f, teams, anyRisk }) => (
              <div key={f.id} className={`rounded-lg border p-3 ${anyRisk ? "border-rose-300 bg-rose-50/40" : "border-slate-200"}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm">
                    <span className="font-medium text-slate-800">{f.homeTeam?.name} vs {f.awayTeam?.name}</span>
                    <span className="ml-2 text-xs text-slate-400">{leagueWeekText(f.weekNumber, f.matchType)} · {fixtureWhen(f)}</span>
                  </div>
                  <div className="flex gap-2">
                    <form method="POST" action="/api/console/league">
                      <input type="hidden" name="ticket" value={ticket} />
                      <input type="hidden" name="op" value="sendMatchNotice" />
                      <input type="hidden" name="fixtureId" value={f.id} />
                      <button className="btn-ghost text-xs">Send match notice</button>
                    </form>
                    {anyRisk && (
                      <form method="POST" action="/api/console/league">
                        <input type="hidden" name="ticket" value={ticket} />
                        <input type="hidden" name="op" value="sendEscalationAlert" />
                        <input type="hidden" name="fixtureId" value={f.id} />
                        <button className="btn-secondary text-xs text-rose-700 ring-rose-200 hover:bg-rose-50">Send 48h alert</button>
                      </form>
                    )}
                  </div>
                </div>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {teams.map((t) => (
                    <div key={t.teamId} className="flex items-center justify-between rounded bg-white px-3 py-2 text-sm ring-1 ring-slate-100">
                      <span className="text-slate-700">{t.teamName}</span>
                      <span className="flex items-center gap-2 text-xs">
                        <span className={t.enough ? "text-emerald-700" : "text-rose-700 font-medium"}>
                          {t.confirmedPlaying}/{minConfirmedPlayers(f.matchType)} playing
                        </span>
                        <span className="text-slate-400">{t.unconfirmed} unconfirmed</span>
                        {t.atRisk && <span className="badge bg-rose-100 text-rose-800">at risk</span>}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {rotation && (suspendable.length > 0 || suspended.length > 0) && (
        <details className="card" open={suspended.length > 0}>
          <summary className="cursor-pointer font-semibold text-slate-900">Suspensions{suspended.length ? ` (${suspended.length})` : ""}</summary>
          <p className="mt-2 text-sm text-slate-500">A suspended player can&apos;t be in an ACP line-up, for their own team or as a substitute. Practices aren&apos;t affected.</p>
          {suspended.length > 0 && (
            <ul className="mt-3 divide-y divide-slate-100 text-sm">
              {suspended.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span><span className="font-medium text-slate-800">{p.firstName} {p.lastName}</span> <span className="text-slate-500">since {formatDate(p.leagueSuspendedAt!)}{p.leagueSuspensionNote ? ` · ${p.leagueSuspensionNote}` : ""}</span></span>
                  <form method="POST" action="/api/console/league">
                    <input type="hidden" name="ticket" value={ticket} />
                    <input type="hidden" name="op" value="setSuspension" />
                    <input type="hidden" name="seasonId" value={season.id} />
                    <input type="hidden" name="personId" value={p.id} />
                    <input type="hidden" name="on" value="0" />
                    <button className="btn-secondary text-xs">Lift suspension</button>
                  </form>
                </li>
              ))}
            </ul>
          )}
          {suspendable.length > 0 && (
            <form method="POST" action="/api/console/league" className="mt-3 flex flex-wrap items-center gap-2">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="setSuspension" />
              <input type="hidden" name="seasonId" value={season.id} />
              <input type="hidden" name="on" value="1" />
              <select name="personId" aria-label="Player to suspend" className="input w-auto max-w-full py-1 text-sm" required defaultValue="">
                <option value="" disabled>Choose a player…</option>
                {suspendable.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
              <input name="note" aria-label="Reason" placeholder="Reason (office only)" className="input w-64 max-w-full py-1 text-sm" />
              <button className="btn-secondary text-sm">Suspend from matches</button>
            </form>
          )}
        </details>
      )}

      {/* STEP 3 — Leaderboard */}
      <div className="card overflow-x-auto">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-slate-900"><span className="text-slate-400">Step 3 ·</span> Leaderboards by bracket</h2>
            <p className="mt-0.5 text-sm text-slate-500">Each gender + skill-level bracket has its own ladder — teams are ranked only against the others in their bracket. {rotation ? "Ranked by games won (or share of games won when teams have played unequal numbers), then head-to-head, then average point difference per game. Teams still level are marked for Commissioner review." : "Ranked by match points, then line differential, then point differential. Line 4 is an exhibition and counts toward nothing."}</p>
          </div>
          <span className="text-xs text-slate-400">{completedFixtures}/{fixtures.length || 0} matches played</span>
        </div>
        {divisionStandings.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500">
            Add teams to see them on the leaderboard. Standings fill in as scores are entered.
          </p>
        ) : (
          <div className="space-y-6">
            {divisionStandings.map((g) => (
              <div key={g.key} className="min-w-[34rem]">
                <h3 className="mb-2 text-sm font-semibold text-slate-800">{g.label} <span className="font-normal text-slate-400">· {g.rows.length} team{g.rows.length === 1 ? "" : "s"}</span></h3>
                {rotation ? <RotationTable rows={g.rows} /> : <table className="w-full table-fixed text-sm tabular-nums">
                  <colgroup>
                    <col className="w-9" />
                    <col />
                    <col className="w-10" />
                    <col className="w-10" />
                    <col className="w-10" />
                    <col className="w-16" />
                    <col className="w-14" />
                    <col className="w-12" />
                  </colgroup>
                  <thead className="text-left text-xs font-medium uppercase tracking-wide text-slate-400">
                    <tr>
                      <th className="py-2 pr-2 font-medium">#</th>
                      <th className="font-medium">Team</th>
                      <th className="py-2 text-center font-medium">P</th>
                      <th className="py-2 text-center font-medium">W</th>
                      <th className="py-2 text-center font-medium">L</th>
                      <th className="py-2 text-center font-medium">Lines</th>
                      <th className="py-2 text-center font-medium" title="Point differential across counting lines">Diff</th>
                      <th className="py-2 text-center font-medium">Pts</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {g.rows.map((r, i) => {
                      const diff = r.pointsFor - r.pointsAgainst;
                      return (
                      <tr key={r.teamId} className={i < 2 ? "bg-accent-50/40" : ""}>
                        <td className="py-2 pr-2 font-semibold text-slate-500">{i + 1}</td>
                        <td className="truncate pr-2 font-medium text-slate-800">
                          {r.teamName}
                          {i < 2 && <span className="ml-2 badge bg-accent-100 text-accent-800">seed</span>}
                          {r.forfeits > 0 && <span className="ml-2 text-xs text-rose-500">{r.forfeits} forfeit{r.forfeits > 1 ? "s" : ""}</span>}
                        </td>
                        <td className="py-2 text-center text-slate-600">{r.played}</td>
                        <td className="py-2 text-center text-slate-600">{r.matchesWon}</td>
                        <td className="py-2 text-center text-slate-600">{r.matchesLost}</td>
                        <td className="py-2 text-center text-slate-500">{r.linesWon}–{r.linesLost}</td>
                        <td className={`py-2 text-center ${diff > 0 ? "text-emerald-600" : diff < 0 ? "text-rose-600" : "text-slate-500"}`}>{diff > 0 ? `+${diff}` : diff}</td>
                        <td className="py-2 text-center font-bold text-slate-900">{r.points}</td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Year-end tournament — seeded from the leaderboard once matches are played */}
      {completedFixtures > 0 && (
        <div className="card flex flex-wrap items-center justify-between gap-3 border-l-4 border-accent-500">
          <div>
            <h2 className="font-semibold text-slate-900">Year-end tournament</h2>
            <p className="mt-0.5 text-sm text-slate-500">Seed a single-elimination bracket from the leaderboard. Top teams get the top seeds.</p>
          </div>
          <Link href="/console/championship" className="btn-primary text-sm">Set up tournament →</Link>
        </div>
      )}

      <details className="card text-sm text-slate-600">
        <summary className="cursor-pointer font-medium text-slate-800">How season, league, and championship fit together</summary>
        <ul className="mt-2 space-y-1.5">
          <li><span className="font-semibold text-slate-800">Season</span> — the container for a program run: divisions, registrations, and the base fee.</li>
          <li><span className="font-semibold text-slate-800">League</span> — the competition inside a season: the published teams you add here play a round-robin that produces a live leaderboard.</li>
          <li><span className="font-semibold text-slate-800">Championship</span> — the year-end playoff bracket, seeded from the league standings once matches are played.</li>
        </ul>
        <details className="mt-3">
          <summary className="cursor-pointer font-medium text-slate-600">Start a different league</summary>
          <div className="mt-3"><CreateLeagueForm ticket={ticket} /></div>
        </details>
      </details>
    </div>
  );
}

function RotationTable({ rows }: { rows: LeagueStandingRow[] }) {
  return (
    <table className="w-full text-sm tabular-nums">
      <thead className="text-left text-xs font-medium uppercase tracking-wide text-slate-400">
        <tr>
          <th className="w-9 py-2 pr-2 font-medium">#</th>
          <th className="font-medium">Team</th>
          <th className="px-2 text-center font-medium">Played</th>
          <th className="px-2 text-center font-medium" title="Matches won–lost–tied">W–L–T</th>
          <th className="px-2 text-center font-medium" title="Games won–lost">Games</th>
          <th className="px-2 text-center font-medium" title="Average point difference per game">Avg diff</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rows.map((r, i) => (
          <tr key={r.teamId}>
            <td className="py-2 pr-2 font-semibold text-slate-500">{i + 1}</td>
            <td className="pr-2 font-medium text-slate-800">
              {r.teamName}
              {r.review && <span className="ml-2 badge bg-amber-100 text-amber-800" title="Level with another team on every tie-breaker">Commissioner review</span>}
              {r.forfeits > 0 && <span className="ml-2 text-xs text-rose-500">{r.forfeits} forfeit{r.forfeits > 1 ? "s" : ""}</span>}
            </td>
            <td className="px-2 text-center text-slate-600">{r.played}</td>
            <td className="px-2 text-center text-slate-600">{r.matchesWon}–{r.matchesLost}–{r.matchesTied}</td>
            <td className="px-2 text-center font-semibold text-slate-900">{r.gamesWon}–{r.gamesLost}</td>
            <td className="px-2 text-center text-slate-600">{r.gamesScored ? `${avgDiff(r) > 0 ? "+" : ""}${avgDiff(r).toFixed(1)}` : "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
