import type { MatchSubView, SubSetup } from "@/lib/domain/matchSubs";

const BADGE: Record<MatchSubView["state"], [string, string]> = {
  CLEARED: ["Cleared to play", "bg-emerald-100 text-emerald-800"],
  WAIVER: ["Waiting for the waiver", "bg-amber-100 text-amber-800"],
  REVIEW: ["With the Commissioner", "bg-amber-100 text-amber-800"],
  DECLINED: ["Declined", "bg-rose-100 text-rose-800"],
};

/** One team's substitutes for one match, and the form to add one. The office view
 *  adds the reasons, the rating on file and the Commissioner's decisions. */
export function MatchSubs({ ticket, fixtureId, teamId, teamName, subs, setup, roster, locked = false, office = false, returnTo }: {
  ticket: string; fixtureId: string; teamId: string; teamName?: string; subs: MatchSubView[]; setup: SubSetup;
  roster: { id: string; label: string }[];
  /** Scores are in: nothing changes, except the office can still add who really played. */
  locked?: boolean; office?: boolean; returnTo?: string;
}) {
  const hidden = (op: string, subId?: string) => (
    <>
      <input type="hidden" name="ticket" value={ticket} />
      <input type="hidden" name="op" value={op} />
      <input type="hidden" name="fixtureId" value={fixtureId} />
      <input type="hidden" name="teamId" value={teamId} />
      {subId && <input type="hidden" name="subId" value={subId} />}
      {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
    </>
  );
  if (locked && !subs.length && !office) return null;
  return (
    <div className="rounded-lg border border-slate-200 p-4 text-sm">
      <h3 className="font-semibold text-slate-900">Substitutes{teamName ? `: ${teamName}` : ""}</h3>
      {subs.length > 0 && (
        <ul className="mt-2 divide-y divide-slate-100">
          {subs.map((s) => (
            <li key={s.id} className="space-y-1 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-800">{s.name}</span>
                <span className="text-slate-500">{s.replacesName ? `for ${s.replacesName}` : "in an open place"}{s.certifiedRating != null ? ` · rating ${s.certifiedRating}` : ""}</span>
                <span className={`badge ${BADGE[s.state][1]}`}>{BADGE[s.state][0]}</span>
                {!locked && s.state !== "DECLINED" && (
                  <form method="POST" action="/api/console/league" className="ml-auto">
                    {hidden("removeSub", s.id)}
                    <button className="btn-chip-muted text-xs">Remove</button>
                  </form>
                )}
              </div>
              {s.state === "WAIVER" && <p className="text-slate-500">We emailed them the waiver. They&apos;re cleared as soon as it&apos;s signed.</p>}
              {!office && s.state === "REVIEW" && <p className="text-slate-500">The Commissioner has to decide before they can play.{s.open.includes("WAIVER") ? " They also need to sign the waiver we emailed them." : ""}</p>}
              {s.note && <p className="text-slate-500">Note: {s.note}</p>}
              {office && (
                <>
                  <p className="text-slate-500">
                    Certified by {s.certifiedBy ?? "the office"}. DUPR on file: {s.ratingOnFile ?? "none"}
                    {s.certifiedRating != null && s.ratingOnFile != null && s.certifiedRating !== s.ratingOnFile && <span className="font-medium text-amber-700"> (different from the certified rating)</span>}
                    {s.ratingReview === "VERIFIED" && <span className="text-emerald-700"> · rating checked</span>}
                    {s.ratingReview === "QUESTIONED" && <span className="text-rose-700"> · rating in question</span>}
                  </p>
                  {s.reasons.length > 0 && s.state !== "DECLINED" && <p className="text-amber-800">Can&apos;t play yet because {s.reasons.join(", and ")}.</p>}
                  <form method="POST" action="/api/console/league" className="flex flex-wrap items-center gap-2">
                    {hidden("reviewSub", s.id)}
                    <input name="note" className="input w-56 py-1 text-sm" placeholder="Note (the captain sees this)" aria-label={`Note about ${s.name}`} />
                    {(s.state === "DECLINED" || s.open.some((i) => i !== "WAIVER" && i !== "SUSPENDED")) && <button name="decision" value="APPROVE" className="btn-primary text-xs">Approve exception</button>}
                    {!locked && s.state !== "DECLINED" && <button name="decision" value="DECLINE" className="btn-secondary text-xs">Decline</button>}
                    {s.certifiedRating != null && s.ratingReview !== "VERIFIED" && <button name="decision" value="VERIFIED" className="btn-chip-muted text-xs">Rating checks out</button>}
                    {s.certifiedRating != null && s.ratingReview !== "QUESTIONED" && <button name="decision" value="QUESTIONED" className="btn-chip-muted text-xs">Question rating</button>}
                  </form>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {(!locked || office) && (
        <details className="mt-2">
          <summary className="cursor-pointer font-medium text-brand-700">Add a substitute</summary>
          <form method="POST" action="/api/console/league" className="mt-3 space-y-3">
            {hidden("addSub")}
            <p className="text-slate-500">
              Subs play free.{" "}
              {setup.needsRating ? <>Their rating has to fit {setup.divisionName ?? "your division"} ({setup.rangeLabel}).</> : <>They must be under 18 and belong at your team&apos;s school level.</>}{" "}
              If the waiver is signed and everything fits, they&apos;re cleared right away. Otherwise the Commissioner decides.
            </p>
            <label className="block">
              <span className="label">Taking the place of</span>
              <select name="replacesId" className="input py-1" required defaultValue="">
                <option value="" disabled>Choose…</option>
                {roster.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                {roster.length < 4 && <option value="OPEN">An open place on the team</option>}
              </select>
            </label>
            {setup.mates.length > 0 && (
              <label className="block">
                <span className="label">A player from your Academy team&apos;s other squad</span>
                <select name="subId" className="input py-1" defaultValue="">
                  <option value="">Someone else (fill in below)</option>
                  {setup.mates.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
              </label>
            )}
            <fieldset className="grid gap-2 sm:grid-cols-2">
              <legend className="label">{setup.mates.length ? "Or someone else" : "Who is subbing"}</legend>
              <input name="firstName" className="input py-1" placeholder="First name" aria-label="First name" required={!setup.mates.length} />
              <input name="lastName" className="input py-1" placeholder="Last name" aria-label="Last name" required={!setup.mates.length} />
              <input name="email" type="email" className="input py-1" placeholder="Email (a parent's, if under 18)" aria-label="Email" required={!setup.mates.length} />
              <input name="phone" type="tel" className="input py-1" placeholder="Phone (optional)" aria-label="Phone" />
              <label className="flex items-center gap-2 text-slate-600 sm:col-span-2"><input type="checkbox" name="isMinor" value="1" /> They&apos;re under 18</label>
            </fieldset>
            {setup.needsRating && (
              <label className="block">
                <span className="label">Their DUPR rating</span>
                <input name="rating" type="number" step="0.001" min="1" max="8" className="input w-32 py-1" />
              </label>
            )}
            <label className="flex items-start gap-2 text-slate-700">
              <input type="checkbox" name="certify" value="1" className="mt-1" required />
              <span>I certify that {setup.needsRating ? "this rating is correct and " : ""}this player is eligible for {setup.divisionName ?? "our division"}.</span>
            </label>
            <button className="btn-secondary text-sm">Add substitute</button>
          </form>
        </details>
      )}
    </div>
  );
}
