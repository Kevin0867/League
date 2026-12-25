import { ROTATION_SLOTS } from "@/lib/domain/rotation";

/** Four numbered players for one side of a rotation match. The rotation is fixed,
 *  so these four picks decide who plays every game. */
export function RotationLineupForm({
  ticket, fixtureId, teamId, teamName, sideLabel, roster, current, returnTo,
}: {
  ticket: string;
  fixtureId: string;
  teamId: string;
  teamName: string;
  sideLabel: string;
  roster: { id: string; label: string }[];
  current: (string | null)[];
  returnTo?: string;
}) {
  const complete = current.length === 4 && current.every(Boolean);
  return (
    <form method="POST" action="/api/console/league" className="rounded-lg border border-slate-200 p-4">
      <input type="hidden" name="ticket" value={ticket} />
      <input type="hidden" name="op" value="setRotationLineup" />
      <input type="hidden" name="fixtureId" value={fixtureId} />
      <input type="hidden" name="teamId" value={teamId} />
      {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="font-semibold text-slate-900">{teamName}</h3>
        <span className="badge bg-slate-100 text-slate-600">{sideLabel}</span>
        <span className={`badge ${complete ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}`}>{complete ? "Line-up in" : "No line-up yet"}</span>
      </div>
      {roster.length < 4 ? (
        <p className="text-sm text-slate-500">This team has {roster.length} player{roster.length === 1 ? "" : "s"} for this match and needs 4 to play. Add a substitute below.</p>
      ) : (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            {[1, 2, 3, 4].map((n) => (
              <label key={n} className="flex items-center gap-2 text-sm">
                <span className="w-16 shrink-0 text-slate-500">Player {n}</span>
                <select name={`p${n}`} defaultValue={current[n - 1] ?? ""} className="input py-1" required>
                  <option value="">Choose…</option>
                  {roster.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              </label>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-400">
              {[1, 2, 3].map((r) => `Round ${r}: ${ROTATION_SLOTS.filter((s) => s.round === r).map((s) => s.players.join(" & ")).join(", ")}`).join(" · ")}
            </span>
            <button className="btn-secondary text-sm">{complete ? "Update line-up" : "Save line-up"}</button>
          </div>
        </>
      )}
    </form>
  );
}
