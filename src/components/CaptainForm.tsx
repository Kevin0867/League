/** Name the adult who runs an ACP team's matches. Posts to /api/console/league. */
export function CaptainForm({ ticket, teamId, seasonId, choices, current, returnTo }: {
  ticket: string;
  teamId: string;
  seasonId?: string;
  choices: { id: string; name: string }[];
  current: string | null;
  returnTo?: string;
}) {
  if (!choices.length) return <p className="text-sm text-slate-500">A captain must be an adult player or a player&apos;s parent. There&apos;s no one to choose yet.</p>;
  return (
    <form method="POST" action="/api/console/league" className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="ticket" value={ticket} />
      <input type="hidden" name="op" value="setCaptain" />
      <input type="hidden" name="teamId" value={teamId} />
      {seasonId && <input type="hidden" name="seasonId" value={seasonId} />}
      {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
      <select name="captainId" aria-label="Captain" defaultValue={current && choices.some((c) => c.id === current) ? current : ""} className="input w-auto max-w-full py-1 text-sm" required>
        <option value="">Choose…</option>
        {choices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <button className="btn-secondary text-sm">{current ? "Change captain" : "Name captain"}</button>
    </form>
  );
}
