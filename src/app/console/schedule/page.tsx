import Link from "next/link";
import { prisma } from "@/lib/db";
import { getSession, mintConsoleTicket } from "@/lib/auth";
import { can } from "@/lib/rbac";
import { coachedTeamIds } from "@/lib/domain/coachingAccess";
import { PageHeader } from "@/components/RoadmapNote";
import { StatusBadge } from "@/components/StatusBadge";
import { formatTime12, formatTimeRange12, formatSessionDay } from "@/lib/time";
import { ScheduleCalendar, type CalSession } from "@/components/ScheduleCalendar";
import { PrintButton } from "@/components/PrintButton";
import { AddPracticeForm } from "./AddPracticeForm";
import { PrunePracticesForm } from "./PrunePracticesForm";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { plannedPractices } from "@/lib/domain/schedule";
import { isRotation, practiceWeeks, seasonWeeks } from "@/lib/domain/seasonCalendar";

export const dynamic = "force-dynamic";

export const metadata = { title: "Schedule" };

const TYPE_LABEL: Record<string, string> = {
  PRACTICE: "Practice",
  LEAGUE_MATCH: "League",
  CHAMPIONSHIP: "Championship",
  ALA_CARTE: "Private Lessons",
};

const OK_LABEL: Record<string, string> = {
  generate: "Practice schedule generated.",
  added: "Practice added — the team has been notified.",
  addedquiet: "Practice added. The team was not notified.",
  deleted: "Session deleted.",
  cleared: "Practices cleared — you can regenerate them below.",
  prunedbefore: "Removed practices before that date.",
};

const ERR_LABEL: Record<string, string> = {
  auth: "Not authorized to manage scheduling.",
  team: "Team not found.",
  config: "Set the team's day, time, and facility before generating a schedule.",
  exists: "This team already has a practice schedule.",
  adddate: "Pick a valid date for the practice.",
  pastdate: "That date has already passed — pick today or a future date.",
  addslot: "That date and time is outside the facility's available hours — pick a day/time the facility is open.",
  notyourteam: "You can only add practices for teams you coach.",
  session: "Session not found.",
  sessionlinked: "That session has linked records and couldn't be deleted — cancel it instead.",
  op: "Unknown action.",
};

export default async function SchedulePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { ok, err, view, month, team, n, msg, clashTeam, season: seasonParam } = await searchParams;
  const ticket = await mintConsoleTicket();
  // Admins manage the whole schedule (generate, clear, add for any team). A coach
  // who isn't an admin can only add practices for the teams they coach.
  const viewer = await getSession();
  const roles = viewer?.roles ?? (viewer?.role ? [viewer.role] : []);
  const scheduleAdmin = can(roles, "manageScheduling");
  const myTeamIds = scheduleAdmin ? null : new Set(await coachedTeamIds());
  // A non-admin coach only ever sees the teams they coach — never every team's
  // schedule. This list scopes both the sessions and the team chips to them.
  const coachTeamIdList = myTeamIds ? [...myTeamIds] : null;
  const isCalendar = view === "calendar";
  // A coach may only filter to one of their own teams; ignore any other team id.
  const teamFilter = team && team !== "all" && (!myTeamIds || myTeamIds.has(team)) ? team : null;
  const now = new Date();
  // One season at a time: the live one, or a later one being set up.
  const seasonSelect = { id: true, name: true, startDate: true, endDate: true, calendar: true, matchFormat: true, active: true } as const;
  const [liveSeason, upcomingSeasons] = await Promise.all([
    prisma.season.findFirst({ where: { active: true, program: "PURE_ACADEMY" }, orderBy: { startDate: "desc" }, select: seasonSelect }),
    prisma.season.findMany({ where: { active: false, isTest: false, program: "PURE_ACADEMY" }, orderBy: { startDate: "asc" }, select: seasonSelect }),
  ]);
  const seasonTabs = [...(liveSeason ? [liveSeason] : []), ...upcomingSeasons];
  const viewSeason = seasonTabs.find((s) => s.id === seasonParam) ?? liveSeason;
  // Only narrowed when there is a choice, so sessions outside any Academy season
  // stay visible with the live one.
  const seasonScope = seasonTabs.length > 1 && viewSeason
    ? viewSeason.active ? { NOT: { seasonId: { in: upcomingSeasons.map((s) => s.id) } } } : { seasonId: viewSeason.id }
    : {};
  const rotation = isRotation(viewSeason);
  const practiceCount = viewSeason ? (rotation ? practiceWeeks(seasonWeeks(viewSeason)).length : 6) : 6;
  const [sessions, teams, facilities, blackoutRows] = await Promise.all([
    prisma.session.findMany({
      where: { ...seasonScope, ...(coachTeamIdList ? { teams: { some: { teamId: { in: coachTeamIdList } } } } : {}) },
      include: { facility: true, teams: { include: { team: true } }, season: { select: { startDate: true, endDate: true, calendar: true } } },
      orderBy: { date: "asc" },
      take: rotation ? 600 : 200,
    }),
    prisma.team.findMany({
      where: { origin: "PURE_ACADEMY", isTest: false, ...seasonScope, ...(coachTeamIdList ? { id: { in: coachTeamIdList } } : {}) },
      include: { _count: { select: { sessions: true } }, season: { select: { startDate: true, endDate: true, calendar: true, matchFormat: true } }, facility: { select: { name: true } } },
      orderBy: { name: "asc" },
    }),
    prisma.facility.findMany({ where: { archived: false }, orderBy: { name: "asc" }, include: { courtBlocks: true } }),
    prisma.blackoutDate.findMany({ select: { date: true, facilityId: true } }),
  ]);

  // Planned practices — teams that have a day/time set but no generated sessions
  // yet. We derive the same dates the generator would (season start + weekday,
  // skipping blackout/dark weeks) so the calendar shows each team's practice
  // days/times immediately, before "Generate" is clicked.
  const plannedCal: CalSession[] = [];
  for (const t of teams) {
    if (t._count.sessions > 0) continue;
    if (!t.dayOfWeek || !t.startTime || !t.season?.startDate) continue;
    if (teamFilter && t.id !== teamFilter) continue;
    const blk = blackoutRows.filter((b) => b.facilityId === null || b.facilityId === t.facilityId).map((b) => b.date);
    const dates = plannedPractices(t.season, t.dayOfWeek, blk).map((p) => p.date);
    for (let i = 0; i < dates.length; i++) {
      plannedCal.push({
        id: `planned-${t.id}-${i}`,
        date: dates[i],
        startTime: t.startTime,
        type: "PRACTICE",
        teamNames: t.name,
        facilityName: t.facility?.name ?? "",
        planned: true,
      });
    }
  }

  // Default the calendar to the month that actually has something: the earliest
  // upcoming date among real + planned sessions, else the earliest overall, else
  // this month. Keeps the view from opening on an empty pre-season month.
  const [calYear, calMonth] = (() => {
    const m = /^(\d{4})-(\d{2})$/.exec(month ?? "");
    if (m) return [Number(m[1]), Number(m[2]) - 1];
    const allDates = [...sessions.map((s) => s.date), ...plannedCal.map((p) => p.date)].sort((a, b) => a.getTime() - b.getTime());
    const upcoming = allDates.find((d) => d.getTime() >= now.getTime());
    const anchor = upcoming ?? allDates[allDates.length - 1] ?? now;
    return [anchor.getUTCFullYear(), anchor.getUTCMonth()];
  })();

  // Availability windows per facility, so the Add-a-practice form can show which
  // days/times a facility is actually open (and validate against them server-side).
  const WD = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
  const facilitySlots: Record<string, { day: string; start: string; end: string }[]> = {};
  for (const f of facilities) {
    const blocks = f.courtBlocks
      .map((b) => ({ day: b.dayOfWeek, start: b.startTime, end: b.endTime }))
      .sort((a, b) => WD.indexOf(a.day) - WD.indexOf(b.day) || a.start.localeCompare(b.start));
    if (blocks.length) facilitySlots[f.id] = blocks;
  }

  // Teams ready to generate: have day/time/facility but no sessions yet.
  const ungenerated = teams.filter(
    (t) => t.dayOfWeek && t.startTime && t.facilityId && t._count.sessions === 0
  );
  // Teams that can't be generated yet because they're missing a day, time, or
  // facility — the setup step that must come first.
  const needSetup = teams.filter(
    (t) => t._count.sessions === 0 && (!t.dayOfWeek || !t.startTime || !t.facilityId)
  ).length;

  // Practice count per team — so a wrongly-generated set can be cleared and
  // redone. Counted from the loaded sessions (PRACTICE only).
  const practiceCounts = new Map<string, number>();
  for (const s of sessions) {
    if (s.type !== "PRACTICE") continue;
    for (const st of s.teams) practiceCounts.set(st.teamId, (practiceCounts.get(st.teamId) ?? 0) + 1);
  }
  const teamsWithPractices = teams
    .filter((t) => (practiceCounts.get(t.id) ?? 0) > 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  // Team filter — clicking a team shows only that team's sessions.
  const teamsWithSessions = teams
    .filter((t) => t._count.sessions > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  const selectedTeam = teamFilter ? teams.find((t) => t.id === teamFilter) ?? null : null;
  const visibleSessions = teamFilter
    ? sessions.filter((s) => s.teams.some((st) => st.teamId === teamFilter))
    : sessions;
  const seasonQs = viewSeason && !viewSeason.active ? `season=${viewSeason.id}` : "";
  // Forms come back to the same season.
  const returnTo = "/console/schedule";
  // Preserve the calendar/list view when switching the team filter.
  const filterHref = (teamId: string | null) => {
    const qs = new URLSearchParams();
    if (isCalendar) qs.set("view", "calendar");
    if (teamId) qs.set("team", teamId);
    if (viewSeason && !viewSeason.active) qs.set("season", viewSeason.id);
    const s = qs.toString();
    return `/console/schedule${s ? `?${s}` : ""}`;
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader title="Schedule" subtitle={rotation ? `${practiceCount} weekly practices, with league matches alongside from week 3. Matches are on the League page.` : "The twelve-session season: six practice weeks, five league weeks, championship week."} />
        <div className="flex items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-lg border border-slate-200 text-sm">
            <Link href={`/console/schedule?${[teamFilter && `team=${teamFilter}`, seasonQs].filter(Boolean).join("&")}`} className={`px-3 py-1.5 ${!isCalendar ? "bg-brand-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>List</Link>
            <Link href={`/console/schedule?${["view=calendar", teamFilter && `team=${teamFilter}`, seasonQs].filter(Boolean).join("&")}`} className={`px-3 py-1.5 ${isCalendar ? "bg-brand-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>Calendar</Link>
          </div>
          <PrintButton label="Print" />
        </div>
      </div>

      {seasonTabs.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Season</span>
          {seasonTabs.map((t) => (
            <Link key={t.id} href={t.active ? "/console/schedule" : `/console/schedule?season=${t.id}`} className={`rounded-full px-3 py-1 font-medium ${t.id === viewSeason?.id ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>{t.name}</Link>
          ))}
        </div>
      )}

      {ok && (
        <div className="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {ok === "cleared" && n ? `${n} practice${n === "1" ? "" : "s"} cleared — you can regenerate them below.`
            : ok === "prunedbefore" ? `Removed ${n ?? 0} practice${n === "1" ? "" : "s"} dated before the cutoff.`
            : OK_LABEL[ok] ?? "Done."}
        </div>
      )}
      {err && (
        <div className="rounded-lg border-l-4 border-rose-400 bg-rose-50 px-4 py-3 text-sm text-rose-800" role="alert">
          {err === "clash" || err === "clashadd" ? (
            <>
              <p className="font-medium">Not scheduled — there&apos;s a clash:</p>
              <p className="mt-0.5">{msg}</p>
              {err === "clash" && clashTeam && scheduleAdmin && (
                <form method="POST" action="/api/console/schedule" className="mt-2">
                  <input type="hidden" name="ticket" value={ticket} />
                  <input type="hidden" name="op" value="generate" />
                  <input type="hidden" name="returnTo" value={returnTo} />
                  <input type="hidden" name="teamId" value={clashTeam} />
                  <input type="hidden" name="force" value="1" />
                  <button className="btn-secondary text-sm">Schedule all its practices anyway</button>
                </form>
              )}
              {err === "clashadd" && <p className="mt-1">Pick another time or place, or tick &ldquo;Add even if there&apos;s a court or coach clash&rdquo;.</p>}
            </>
          ) : ERR_LABEL[err] ?? "Something went wrong — please try again, and contact us if it persists."}
        </div>
      )}

      {/* What the schedule is and how it fills — shown up top so it's never a
          mystery why the list is empty. Admins see the full generate flow; a
          coach sees a short note (they add one-off practices for their teams). */}
      {scheduleAdmin ? (
        <div className="card border-l-4 border-brand-500">
          <h2 className="font-semibold text-slate-900">How the schedule fills</h2>
          <p className="mt-1 text-sm text-slate-600">
            This is every <span className="font-medium">practice, league match, and championship</span> session for the season. It doesn&apos;t populate on its own — you generate it per team:
          </p>
          <ol className="mt-3 space-y-1.5 text-sm text-slate-700">
            <li className="flex gap-2"><span className="font-semibold text-brand-700">1.</span><span>Give each team a <span className="font-medium">day, time, and home facility</span> on the <Link href="/console/teams" className="text-brand-700 underline">Teams</Link> page.{needSetup > 0 && <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800">{needSetup} team{needSetup === 1 ? "" : "s"} still need this</span>}</span></li>
            <li className="flex gap-2"><span className="font-semibold text-brand-700">2.</span><span><span className="font-medium">Generate practices</span> below — one click per team creates its {practiceCount} weekly practices, skipping {rotation ? "the break" : "blackout weeks (Thanksgiving is dark)"} and checking that courts and the coach are free.{ungenerated.length > 0 && <span className="ml-1 rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-800">{ungenerated.length} ready now</span>}</span></li>
            <li className="flex gap-2"><span className="font-semibold text-brand-700">3.</span><span><span className="font-medium">League matches</span> are created from the <Link href="/console/league" className="text-brand-700 underline">League</Link> page once teams are entered into a league.</span></li>
            <li className="flex gap-2"><span className="font-semibold text-brand-700">4.</span><span>Need a one-off? Use <span className="font-medium">Add practice</span> below to place a single session by hand.</span></li>
          </ol>
        </div>
      ) : (
        <div className="card border-l-4 border-brand-500">
          <h2 className="font-semibold text-slate-900">{(coachTeamIdList?.length ?? 0) === 1 ? "Your Team's Schedule" : "Your Teams' Schedule"}</h2>
          <p className="mt-1 text-sm text-slate-600">
            Only the teams you coach — their practices, league matches, and championship sessions. An admin generates the season&apos;s weekly practices;
            you can add a <span className="font-medium">one-off practice</span> (a make-up or an extra session) for a team you coach below.
          </p>
        </div>
      )}

      {scheduleAdmin && (
        <details className="card border-l-4 border-rose-300">
          <summary className="cursor-pointer text-sm font-semibold text-rose-700">Clean up pre-season practices</summary>
          <p className="mt-2 text-xs text-slate-500">
            Delete every <span className="font-medium">practice</span> dated before a date — for phantom practices generated before the season really started.
            Only practices are removed (never league matches or championships), and each team&apos;s practices can be regenerated afterward.
          </p>
          <div className="mt-3">
            <PrunePracticesForm ticket={ticket} defaultBefore="2026-09-13" />
          </div>
        </details>
      )}

      {scheduleAdmin && ungenerated.length > 0 && (
        <div className="card">
          <h2 className="mb-1 font-semibold text-slate-900">Generate practice season</h2>
          <p className="mb-3 text-sm text-slate-500">
            {practiceCount} weekly practices from the season start, skipping {rotation ? "the break week" : "blackout weeks (Thanksgiving is dark)"}. If two courts or the coach aren&apos;t free, nothing is saved and you&apos;ll see the clash.
          </p>
          <div className="flex flex-wrap gap-2">
            {ungenerated.map((t) => (
              <form key={t.id} method="POST" action="/api/console/schedule">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="generate" />
                <input type="hidden" name="returnTo" value="/console/schedule" />
                <input type="hidden" name="teamId" value={t.id} />
                <button className="btn-secondary text-sm">
                  Generate · {t.name} ({t.dayOfWeek} {formatTime12(t.startTime)})
                </button>
              </form>
            ))}
          </div>
        </div>
      )}

      {/* Add a single practice (make-up or extra) — notifies the team. Admins
          can add for any team; a coach only for the teams they coach. */}
      {(() => {
        const addable = scheduleAdmin ? teams : teams.filter((t) => myTeamIds!.has(t.id));
        return addable.length > 0 ? (
          <AddPracticeForm
            ticket={ticket}
            teams={addable.map((t) => ({ id: t.id, name: t.name, facilityId: t.facilityId }))}
            facilities={facilities.map((f) => ({ id: f.id, name: f.name }))}
            facilitySlots={facilitySlots}
          />
        ) : null;
      })()}

      {/* Clear & regenerate — once a team's practices are generated it drops off
          the Generate list. If the day/time/facility was wrong, clear the set
          here (quiet — no team notice) and regenerate above with the fix. Admin only. */}
      {scheduleAdmin && teamsWithPractices.length > 0 && (
        <details className="card">
          <summary className="cursor-pointer font-semibold text-slate-900">Clear a team&apos;s practices</summary>
          <p className="mt-1 text-sm text-slate-500">
            Generated the wrong day, time, or facility? Clear a team&apos;s practices and regenerate them above after fixing the
            team&apos;s setup. This deletes the practices outright and does <span className="font-medium">not</span> notify the team —
            to call off a single session families should hear about, open it and use Cancel instead.
          </p>
          <div className="mt-3 divide-y divide-slate-100">
            {teamsWithPractices.map((t) => {
              const count = practiceCounts.get(t.id) ?? 0;
              return (
                <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="text-sm text-slate-700">
                    <span className="font-medium">{t.name}</span>
                    <span className="ml-2 text-slate-400">{count} practice{count === 1 ? "" : "s"}</span>
                  </span>
                  <ConfirmSubmit
                    action="/api/console/schedule"
                    fields={{ ticket, op: "clearPractices", teamId: t.id, returnTo: "/console/schedule" }}
                    label="Clear practices"
                    confirm={`Delete all ${count} practice${count === 1 ? "" : "s"} for ${t.name}? The team is not notified. This can't be undone.`}
                    danger
                    className="rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                  />
                </div>
              );
            })}
          </div>
        </details>
      )}

      {/* Team filter — view one team's schedule, or all */}
      {teamsWithSessions.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Team</span>
          <Link
            href={filterHref(null)}
            className={`rounded-full px-3 py-1 text-sm font-medium ${!teamFilter ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
          >
            {scheduleAdmin ? "All teams" : "All my teams"}
          </Link>
          {teamsWithSessions.map((t) => (
            <Link
              key={t.id}
              href={filterHref(t.id)}
              className={`rounded-full px-3 py-1 text-sm font-medium ${teamFilter === t.id ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
            >
              {t.name}
            </Link>
          ))}
        </div>
      )}

      {selectedTeam && (
        <p className="text-sm text-slate-600">
          Showing <span className="font-semibold text-slate-800">{selectedTeam.name}</span>&apos;s schedule ·{" "}
          <Link href={filterHref(null)} className="text-brand-600 hover:underline">show all teams</Link>
        </p>
      )}

      {isCalendar ? (
        <ScheduleCalendar
          year={calYear}
          month={calMonth}
          sessions={visibleSessions.map((s) => ({
            id: s.id,
            date: s.date,
            startTime: s.startTime,
            type: s.type,
            teamNames: s.teams.map((t) => t.team.name).join(", "),
            facilityName: s.facility?.name ?? "",
          }))}
          planned={plannedCal}
        />
      ) : (
      <div className="card overflow-x-auto print-area">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-slate-400">
            <tr>
              <th className="py-2">Date</th>
              <th className="hidden lg:table-cell">Wk</th>
              <th className="hidden md:table-cell">Type</th>
              <th className="hidden sm:table-cell">Team(s)</th>
              <th className="hidden md:table-cell">Facility</th>
              <th>Time</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {visibleSessions.map((s) => {
              // Show the season week for EVERY session. Generated practices carry a
              // stored weekNumber; a one-off added practice has none, so compute the
              // week it falls in from the season start (muted, since it's a label,
              // not part of the generated plan) rather than a bare "—" (F-16).
              const day = s.date.toISOString().slice(0, 10);
              const computedWk = s.weekNumber == null && s.season ? seasonWeeks(s.season).find((w) => day >= w.startISO && day <= w.endISO)?.week ?? null : null;
              return (
              <tr key={s.id} className="hover:bg-slate-50">
                <td className="py-2 text-slate-700">{formatSessionDay(s.date, "short")}</td>
                <td className="hidden text-slate-500 lg:table-cell">
                  {s.weekNumber ?? (computedWk != null ? <span className="text-slate-400" title="Added session — falls in this season week">{computedWk}</span> : "—")}
                </td>
                <td className="hidden text-slate-600 md:table-cell">{TYPE_LABEL[s.type] ?? s.type}</td>
                <td className="hidden text-slate-600 sm:table-cell">{s.teams.map((t) => t.team.name).join(", ") || "—"}</td>
                <td className="hidden text-slate-600 md:table-cell">{s.facility?.name ?? "—"}</td>
                <td className="text-slate-500">{formatTimeRange12(s.startTime, s.endTime)}</td>
                <td><StatusBadge status={s.status} /></td>
                <td className="text-right">
                  <Link href={`/console/schedule/${s.id}`} className="btn-link text-xs">
                    open →
                  </Link>
                </td>
              </tr>
              );
            })}
            {visibleSessions.length === 0 && (
              <tr><td colSpan={8} className="py-8 text-center text-slate-400">{teamFilter ? "No sessions for this team yet." : "No sessions scheduled yet."}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      )}
    </div>
  );
}
