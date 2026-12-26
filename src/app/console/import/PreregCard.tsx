import Link from "next/link";
import { prisma } from "@/lib/db";
import { PREREGISTERED, preregSeason } from "@/lib/domain/preregImport";

const ERR: Record<string, string> = {
  auth: "This page expired. Refresh it and try again.",
  role: "Loading preregistrations needs an Admin account.",
  file: "Choose the file first.",
  size: "That file is too large.",
  format: "That doesn't look like the preregistration export. Use the .xlsx file with a Players sheet.",
  season: "Create the Spring season in Season Setup first.",
};

/** Upload the preregistration export, and see who has preregistered. */
export async function PreregCard({ ticket, sp }: { ticket: string; sp: Record<string, string | undefined> }) {
  const season = await preregSeason();
  const regs = season
    ? await prisma.registration.findMany({
        where: { seasonId: season.id, sourceStatus: { in: [PREREGISTERED, "REGISTERED"] } },
        include: { person: { select: { id: true, firstName: true, lastName: true, isMinor: true } }, division: { select: { name: true } }, locationPrefs: { orderBy: { rank: "asc" } } },
        orderBy: [{ division: { name: "asc" } }, { person: { lastName: "asc" } }],
      })
    : [];
  const n = (k: string) => Number(sp[k] ?? 0);
  // How many want each division in each area, counting every area they listed.
  const areas = [...new Set(regs.flatMap((r) => r.locationPrefs.map((l) => l.marketName ?? "")))].filter(Boolean).sort();
  const divisions = [...new Set(regs.map((r) => r.division?.name ?? "No division"))];
  const raw = (r: (typeof regs)[number]) => (r.importRaw ?? {}) as { daysAndTimes?: string; saysReturning?: boolean; emailOk?: boolean; textOk?: boolean };
  return (
    <div id="prereg" className="card space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">Spring preregistrations</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          Upload the preregistration spreadsheet from purepickleball.com{season ? <> to load it into <span className="font-medium text-slate-700">{season.name}</span></> : ""}. Nobody is emailed, texted or charged. People already on file keep their record, and loading a newer copy only adds who&apos;s new.
        </p>
      </div>
      {sp.perr && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{ERR[sp.perr] ?? "Something went wrong. Please try again."}</p>}
      {sp.pok && (
        <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          Loaded {n("added")} player{n("added") === 1 ? "" : "s"}{n("matched") ? `, ${n("matched")} of them already on file` : ""}.{n("already") ? ` ${n("already")} were already loaded.` : ""}
          {n("repeats") ? ` ${n("repeats")} signed up more than once, so the latest answers were kept.` : ""}{n("skipped") ? ` ${n("skipped")} row${n("skipped") === 1 ? "" : "s"} skipped for a missing name or email.` : ""}
        </p>
      )}
      <form method="POST" action="/api/console/import-prereg" encType="multipart/form-data" className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="ticket" value={ticket} />
        <input name="file" type="file" aria-label="Preregistration spreadsheet" required accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="block max-w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-brand-800 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-white" />
        <button className="btn-primary text-sm">Load preregistrations</button>
      </form>

      {regs.length > 0 && (
        <>
          <div>
            <h3 className="font-semibold text-slate-900">Where players want to play</h3>
            <p className="text-sm text-slate-500">{regs.length} players. Each one counts in every area they listed.</p>
            <div className="mt-2 overflow-x-auto">
              <table className="text-sm">
                <thead><tr className="text-left text-xs text-slate-500"><th className="py-1 pr-4 font-medium">Division</th>{areas.map((a) => <th key={a} className="px-2 py-1 font-medium">{a}</th>)}</tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {divisions.map((d) => (
                    <tr key={d}>
                      <td className="whitespace-nowrap py-1 pr-4 text-slate-800">{d}</td>
                      {areas.map((a) => { const c = regs.filter((r) => (r.division?.name ?? "No division") === d && r.locationPrefs.some((l) => l.marketName === a)).length; return <td key={a} className={`px-2 py-1 tabular-nums ${c ? "text-slate-800" : "text-slate-300"}`}>{c || "–"}</td>; })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <details>
            <summary className="cursor-pointer font-semibold text-slate-900">Everyone who preregistered ({regs.length})</summary>
            <ul className="mt-2 divide-y divide-slate-100 text-sm">
              {regs.map((r) => (
                <li key={r.id} className="py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/console/registrations/${r.id}`} className="font-medium text-brand-700 underline">{r.person.firstName} {r.person.lastName}</Link>
                    <span className="text-slate-600">{r.division?.name ?? "No division"}{r.skillLevel ? ` · says ${r.skillLevel}` : ""}</span>
                    {raw(r).saysReturning && <span className="badge bg-slate-100 text-slate-600">says returning</span>}
                    {r.sourceStatus !== PREREGISTERED && <span className="badge bg-emerald-100 text-emerald-800">signed up</span>}
                    {raw(r).emailOk === false && <span className="badge bg-amber-100 text-amber-800">no email</span>}
                    {raw(r).textOk === false && <span className="badge bg-amber-100 text-amber-800">no texts</span>}
                  </div>
                  <p className="text-slate-500">{r.locationPrefs.map((l) => l.marketName).join(", then ") || "No area given"}{raw(r).daysAndTimes ? ` · ${raw(r).daysAndTimes!.split(">").slice(0, 3).map((x) => x.trim()).join("; ")}` : ""}</p>
                  {r.partnerRequests && <p className="text-slate-500">Comment: {r.partnerRequests}</p>}
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}
