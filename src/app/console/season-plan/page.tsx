import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/rbac";
import { mintConsoleTicket } from "@/lib/auth";
import { formatDate, formatTime12 } from "@/lib/time";
import { TimeSelect } from "@/components/TimeSelect";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { PURE_MARKETS, TEAM_COLOR_PALETTE } from "@/lib/domain/teamName";
import { PRACTICE_COURTS, planningSeason, planProblems } from "@/lib/domain/seasonPlan";

export const dynamic = "force-dynamic";
export const metadata = { title: "Season Plan" };

const OK: Record<string, string> = {
  saved: "Saved.", added: "Team added.", removed: "Team removed.", confirmed: "Coach confirmed. They can now see this team.",
  unconfirmed: "Coach is back to planned. They no longer see this team.", swapped: "Saved with a new coach. Confirm them once they agree.",
};
const ERR: Record<string, string> = {
  auth: "Not authorized.", fields: "A team needs a division and an area.", name: "Another team this season has that area, division and color. Choose a different color.",
  team: "Team not found.", nocoach: "Choose a coach and save first.", inuse: "That team already has players, practices or sign-ups. Manage it from its team page.", season: "Season not found.",
};
const DAYS = [["MON", "Monday"], ["TUE", "Tuesday"], ["WED", "Wednesday"], ["THU", "Thursday"], ["FRI", "Friday"], ["SAT", "Saturday"], ["SUN", "Sunday"]] as const;

// The next season's teams while they're being worked out. Not visible to coaches or
// families until a coach is confirmed, a team is published, or the season goes live.
export default async function SeasonPlanPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireAdmin();
  const sp = await searchParams;
  const ticket = await mintConsoleTicket();
  const season = await planningSeason();
  if (!season) return <div className="card text-sm text-slate-500">There&apos;s no upcoming Academy season. Create one in <Link href="/console/setup" className="text-brand-700 underline">Season Setup</Link>.</div>;

  const [teams, facilities, coaches] = await Promise.all([
    prisma.team.findMany({
      where: { seasonId: season.id, origin: "PURE_ACADEMY", isTest: false },
      include: { division: { select: { name: true } }, _count: { select: { members: true, sessions: true } } },
      orderBy: [{ market: "asc" }, { division: { name: "asc" } }, { name: "asc" }],
    }),
    prisma.facility.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, courtCount: true, archived: true, courtBlocks: true } }),
    prisma.coach.findMany({ select: { id: true, person: { select: { firstName: true, lastName: true } } }, orderBy: { person: { firstName: "asc" } } }),
  ]);
  const problems = planProblems(teams, facilities);
  const flagged = teams.filter((t) => problems.get(t.id)!.length);
  const confirmed = teams.filter((t) => t.coachId).length;
  const areas = [...new Set(teams.map((t) => t.market ?? "No area"))];
  const place = new Map(facilities.map((f) => [f.id, f.name]));
  const usable = facilities.filter((f) => !f.archived);

  const editor = (t: (typeof teams)[number] | null) => {
    const coachId = t?.coachId ?? t?.plannedCoachId ?? "";
    return (
      <form method="POST" action="/api/console/season-plan" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <input type="hidden" name="ticket" value={ticket} />
        <input type="hidden" name="op" value={t ? "save" : "add"} />
        {t ? <input type="hidden" name="teamId" value={t.id} /> : <input type="hidden" name="seasonId" value={season.id} />}
        <label className="block"><span className="label">Division</span>
          <select name="divisionId" className="input py-1.5" defaultValue={t?.divisionId ?? ""} required><option value="">Choose…</option>{season.divisions.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label className="block"><span className="label">Area</span>
          <select name="market" className="input py-1.5" defaultValue={t?.market ?? ""} required><option value="">Choose…</option>{PURE_MARKETS.map((m) => <option key={m}>{m}</option>)}</select></label>
        <label className="block"><span className="label">Color</span>
          <select name="color" className="input py-1.5" defaultValue={t?.color ?? ""}><option value="">None</option>{TEAM_COLOR_PALETTE.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label className="block"><span className="label">Players planned</span>
          <input name="capacity" type="number" min={1} max={12} className="input py-1.5" defaultValue={t?.capacity ?? 8} /></label>
        <label className="block"><span className="label">Location</span>
          <select name="facilityId" className="input py-1.5" defaultValue={t?.facilityId ?? ""}><option value="">Not set</option>{usable.map((f) => <option key={f.id} value={f.id}>{f.name}{f.courtCount < PRACTICE_COURTS ? " (under two courts)" : ""}</option>)}</select></label>
        <label className="block"><span className="label">Day</span>
          <select name="dayOfWeek" className="input py-1.5" defaultValue={t?.dayOfWeek ?? ""}><option value="">Not set</option>{DAYS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label className="block"><span className="label">Start time (two hours)</span><TimeSelect name="startTime" className="input py-1.5" defaultValue={t?.startTime ?? ""} /></label>
        <label className="block"><span className="label">Coach</span>
          <select name="coachId" className="input py-1.5" defaultValue={coachId}><option value="">Not set</option>{coaches.map((c) => <option key={c.id} value={c.id}>{c.person.firstName} {c.person.lastName}</option>)}</select></label>
        <label className="block sm:col-span-2 lg:col-span-3"><span className="label">Planning note (office only)</span><input name="planNote" className="input py-1.5" defaultValue={t?.planNote ?? ""} /></label>
        <div className="flex items-end"><button className="btn-primary text-sm">{t ? "Save" : "Add team"}</button></div>
      </form>
    );
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Season plan</h1>
        <p className="mt-1 max-w-3xl text-slate-500">
          {season.name}, starting {formatDate(season.startDate)}. {season.active ? "This season is live." : "Nothing here is public, and players can't sign up yet."} A planned coach isn&apos;t told anything and can&apos;t see the team until you confirm them.
        </p>
      </div>
      {sp.ok && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{OK[sp.ok] ?? "Done."}</p>}
      {sp.err && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{ERR[sp.err] ?? "Something went wrong."}</p>}

      <div className="card">
        <p className="font-semibold text-slate-900">{teams.length} team{teams.length === 1 ? "" : "s"} · {confirmed} coach{confirmed === 1 ? "" : "es"} confirmed · {flagged.length ? `${flagged.length} to fix` : "no clashes"}</p>
        <p className="mt-0.5 text-sm text-slate-500">Checked against each location&apos;s hours and courts, and each coach&apos;s other teams.</p>
        <details className="mt-3"><summary className="cursor-pointer text-sm font-medium text-brand-700">Add a team</summary><div className="mt-3">{editor(null)}</div></details>
      </div>

      {areas.map((a) => (
        <section key={a} className="card">
          <h2 className="mb-1 text-lg font-semibold text-slate-900">{a}</h2>
          <ul className="divide-y divide-slate-100">
            {teams.filter((t) => (t.market ?? "No area") === a).map((t) => {
              const c = coaches.find((x) => x.id === (t.coachId ?? t.plannedCoachId));
              const issues = problems.get(t.id)!;
              const planned = !t.coachId && !!t.plannedCoachId;
              return (
                <li key={t.id} id={`t-${t.id}`} className="scroll-mt-24 py-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900">{t.name} <span className="font-normal text-slate-500">· {t.division?.name ?? "no division"}</span></p>
                      <p className="text-sm text-slate-600">
                        {t.dayOfWeek ? DAYS.find(([d]) => d === t.dayOfWeek)?.[1] : "No day"}{t.startTime ? ` ${formatTime12(t.startTime)}` : ""} · {t.facilityId ? place.get(t.facilityId) : "no location"} · {c ? `${c.person.firstName} ${c.person.lastName}` : "no coach"}
                        {t._count.members > 0 && ` · ${t._count.members} player${t._count.members === 1 ? "" : "s"}`}
                      </p>
                      {t.planNote && <p className="text-sm text-slate-500">{t.planNote}</p>}
                      {issues.map((x) => <p key={x} className="text-sm font-medium text-rose-700">{x}</p>)}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {t.coachId ? <span className="badge bg-emerald-100 text-emerald-800">Coach confirmed</span> : planned ? <span className="badge bg-amber-100 text-amber-800">Coach planned</span> : <span className="badge bg-slate-100 text-slate-600">No coach</span>}
                      {(planned || t.coachId) && (
                        <form method="POST" action="/api/console/season-plan">
                          <input type="hidden" name="ticket" value={ticket} /><input type="hidden" name="op" value={planned ? "confirmCoach" : "unconfirmCoach"} /><input type="hidden" name="teamId" value={t.id} />
                          <button className={planned ? "btn-secondary text-xs" : "btn-chip-muted text-xs"}>{planned ? "Coach said yes" : "Undo"}</button>
                        </form>
                      )}
                    </div>
                  </div>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-sm font-medium text-brand-700">Edit</summary>
                    <div className="mt-3 space-y-3 rounded-lg bg-slate-50 p-3">
                      {editor(t)}
                      <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-3 text-sm">
                        <Link href={`/console/teams/${t.id}`} className="text-brand-700 underline">Full team page</Link>
                        {!t._count.members && !t._count.sessions && !t.published && !t.acceptingSignups && (
                          <ConfirmSubmit action="/api/console/season-plan" fields={{ ticket, op: "remove", teamId: t.id }} confirmTitle="Remove this team?" confirm={`${t.name} comes off the plan. It has no players or practices.`} confirmLabel="Remove team" label="Remove team" className="btn-chip-danger" danger />
                        )}
                      </div>
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
