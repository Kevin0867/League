import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PublicNav } from "@/components/PublicNav";
import { SiteFooter } from "@/components/SiteFooter";
import { StatusBadge } from "@/components/StatusBadge";
import { fixtureWhen, formatTime12 } from "@/lib/time";
import { getTeamPageData, type TeamFixtureView } from "@/lib/domain/teamPage";
import { listTeamPagePhotos } from "@/lib/domain/teamPhotos";
import { leagueWeekText } from "@/lib/domain/seasonCalendar";

export const dynamic = "force-dynamic";

const COLOR_DOT: Record<string, string> = {
  Blue: "bg-blue-500", Green: "bg-emerald-500", Red: "bg-rose-500",
  Yellow: "bg-yellow-400", Orange: "bg-orange-500", Purple: "bg-purple-500",
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = await getTeamPageData(slug);
  if (!data) return { title: { absolute: "Team — PURE Academy" } };
  return {
    title: { absolute: `${data.displayName} — PURE Academy` },
    description: `${data.displayName}: roster, weekly practice, league record, and schedule.`,
    alternates: { canonical: `/teams/${slug}` },
  };
}

export default async function TeamPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const data = await getTeamPageData(slug);
  if (!data) notFound();

  const teamPagePhotos = await listTeamPagePhotos(data.id);
  const rec = data.record;

  return (
    <div>
      <PublicNav />
      <div className="mx-auto max-w-4xl px-4 py-10">
        <Link href="/teams" className="btn-back">
          ← All teams
        </Link>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          {data.color && (
            <span className={`h-8 w-8 shrink-0 rounded-full ${COLOR_DOT[data.color] ?? "bg-slate-300"}`} title={data.color} />
          )}
          <h1 className="display text-3xl text-brand-900 sm:text-4xl">{data.displayName}</h1>
        </div>
        {data.motto && (
          <p className="mt-1 text-lg font-medium italic text-brand-700">&ldquo;{data.motto}&rdquo;</p>
        )}
        <p className="mt-2 text-slate-600">
          {[data.shortMarket && `PURE ${data.shortMarket}`, data.divisionCode].filter(Boolean).join(" · ") ||
            "PURE Academy team"}
        </p>

        {/* Team photo — shown whenever one's been uploaded */}
        {data.photoUrl && (
          <div className="mt-6 overflow-hidden rounded-2xl border border-slate-200 shadow-sm">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={data.photoUrl} alt={`${data.displayName} team photo`} className="w-full object-cover" />
          </div>
        )}

        {/* Record */}
        {rec && (
          <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Stat value={data.rotation ? `${rec.matchesWon}–${rec.matchesLost}–${rec.matchesTied}` : `${rec.matchesWon}–${rec.matchesLost}`} label={data.rotation ? "Won–lost–tied" : "Match record"} />
            <Stat value={`${rec.linesWon}–${rec.linesLost}`} label={data.rotation ? "Games won–lost" : "Lines won–lost"} />
            <Stat
              value={(() => { const d = rec.pointsFor - rec.pointsAgainst; return d > 0 ? `+${d}` : `${d}`; })()}
              label="Point differential"
            />
            {!data.rotation && <Stat value={rec.points} label="League points" />}
          </div>
        )}

        <div className="mt-8 grid gap-6 lg:grid-cols-3">
          {/* Left: practice + coach + roster */}
          <div className="space-y-6 lg:col-span-1">
            <div className="card">
              <h2 className="font-semibold text-slate-900">Weekly practice</h2>
              {data.practice.day || data.practice.startTime || data.practice.facility ? (
                <ul className="mt-2 space-y-1 text-sm text-slate-600">
                  {data.practice.day && <li><span className="text-slate-400">Day:</span> {data.practice.day}</li>}
                  {data.practice.startTime && <li><span className="text-slate-400">Time:</span> {formatTime12(data.practice.startTime)}</li>}
                  {data.practice.facility && <li><span className="text-slate-400">Site:</span> {data.practice.facility}</li>}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-slate-500">Practice details shared with rostered players.</p>
              )}
              {data.coachName && (
                <p className="mt-3 border-t border-slate-100 pt-3 text-sm text-slate-600">
                  <span className="text-slate-400">Coach:</span>{" "}
                  {data.coachPersonId ? (
                    <Link href={`/coaches/${data.coachPersonId}`} className="font-medium text-brand-700 hover:underline">{data.coachName}</Link>
                  ) : (
                    data.coachName
                  )}
                </p>
              )}
            </div>

            <div className="card">
              <h2 className="font-semibold text-slate-900">Roster</h2>
              {data.roster.length === 0 ? (
                <p className="mt-2 text-sm text-slate-500">Roster is being finalized.</p>
              ) : (
                <>
                  <ul className="mt-2 divide-y divide-slate-100 text-sm">
                    {data.roster.map((p) => (
                      <li key={p.id} className="flex items-center justify-between gap-2 py-1.5">
                        <span className="flex min-w-0 items-center gap-2">
                          {p.line != null && <span className="badge shrink-0 bg-brand-50 text-brand-700">#{p.line}</span>}
                          <Link href={`/players/${p.slug}`} className="truncate text-slate-700 hover:text-brand-700 hover:underline">{p.label}</Link>
                        </span>
                        {p.dupr != null && <span className="shrink-0 text-xs tabular-nums text-slate-400">{p.dupr.toFixed(3)}</span>}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-3 text-xs text-slate-400">
                    {data.roster.length} players
                    {data.avgDupr != null && data.combinedDupr != null
                      ? ` · team DUPR ${data.combinedDupr.toFixed(1)} (avg ${data.avgDupr.toFixed(3)})`
                      : ""}
                  </p>
                </>
              )}
            </div>
          </div>

          {/* Right: schedule */}
          <div className="space-y-6 lg:col-span-2">
            {data.squads.length > 0 && (
              <div className="card">
                <h2 className="font-semibold text-slate-900">ACP teams</h2>
                <p className="mt-1 text-sm text-slate-500">This Academy team plays league matches as two four-player teams.</p>
                <ul className="mt-2 flex flex-wrap gap-2 text-sm">
                  {data.squads.map((t) => <li key={t.slug}><Link href={`/teams/${t.slug}`} className="btn-secondary text-sm">{t.name}</Link></li>)}
                </ul>
              </div>
            )}
            <div className="card">
              <h2 className="font-semibold text-slate-900">Upcoming</h2>
              {data.upcoming.length === 0 ? (
                <p className="mt-2 text-sm text-slate-500">No upcoming fixtures scheduled.</p>
              ) : (
                <ul className="mt-3 space-y-2">
                  {data.upcoming.map((f) => <FixtureRow key={f.id} f={f} />)}
                </ul>
              )}
            </div>

            {data.recent.length > 0 && (
              <div className="card">
                <h2 className="font-semibold text-slate-900">Recent results</h2>
                <ul className="mt-3 space-y-2">
                  {data.recent.map((f) => <FixtureRow key={f.id} f={f} />)}
                </ul>
              </div>
            )}
          </div>
        </div>

        {teamPagePhotos.length > 0 && (
          <div className="mt-8">
            <h2 className="display text-2xl text-brand-900">Team photos</h2>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
              {teamPagePhotos.map((p) => (
                <a key={p.id} href={p.url} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-xl ring-1 ring-slate-200">
                  {p.type === "VIDEO" ? (
                    <video src={p.url} controls className="h-44 w-full bg-black object-cover" />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={p.url} alt={p.caption || `${data.displayName} photo`} className="h-44 w-full object-cover" />
                  )}
                  {p.caption && <span className="block px-2 py-1.5 text-xs text-slate-600">{p.caption}</span>}
                </a>
              ))}
            </div>
          </div>
        )}

        <p className="mt-8 text-sm text-slate-500">
          See the full <Link href="/standings" className="text-brand-700 hover:underline">standings</Link> and{" "}
          <Link href="/schedule" className="text-brand-700 hover:underline">schedule</Link>.
        </p>
      </div>
      <SiteFooter />
    </div>
  );
}

function FixtureRow({ f }: { f: TeamFixtureView }) {
  const header = (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-slate-800">
          <span className="text-slate-400">{f.isHome ? "vs" : "@"}</span>{" "}
          {f.opponentSlug ? (
            <Link href={`/teams/${f.opponentSlug}`} className="font-medium hover:text-brand-700 hover:underline">
              {f.opponentName}
            </Link>
          ) : (
            <span className="font-medium">{f.opponentName}</span>
          )}
        </div>
        <div className="text-xs text-slate-400">
          {leagueWeekText(f.weekNumber, f.matchType)} · {fixtureWhen(f)}
          {f.facilityName ? ` · ${f.facilityName}` : ""}
        </div>
      </div>
      <StatusBadge status={f.status} />
    </div>
  );

  // No line-up yet → a plain row. With a line-up card, make it expandable.
  if (f.lines.length === 0) {
    return <li className="rounded-lg border border-slate-100 px-3 py-2 text-sm">{header}</li>;
  }
  return (
    <li className="rounded-lg border border-slate-100 text-sm">
      <details>
        <summary className="cursor-pointer list-none px-3 py-2 [&::-webkit-details-marker]:hidden">{header}</summary>
        <div className="border-t border-slate-100 px-3 py-2">
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-50">
              {f.lines.map((l) => (
                <tr key={l.lineNumber} className={l.result === "won" ? "text-emerald-700" : l.result === "lost" ? "text-rose-600" : "text-slate-600"}>
                  <td className="py-1.5 pr-2 font-semibold text-slate-500">{f.matchType === "ROTATION_6" ? `R${Math.ceil(l.lineNumber / 2)} C${l.lineNumber % 2 === 1 ? 1 : 2}` : `L${l.lineNumber}`}{l.isExhibition ? " · exh" : ""}</td>
                  <td className="py-1.5 pr-2">
                    <div className="font-medium text-slate-800">{l.ourPair ?? "TBD"}</div>
                    <div className="text-slate-400">vs {l.theirPair ?? "TBD"}</div>
                  </td>
                  <td className="py-1.5 text-right tabular-nums">
                    {l.games.length > 0 ? l.games.map((g, i) => <span key={i} className="ml-1.5">{g.our}–{g.their}</span>) : <span className="text-slate-300">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </li>
  );
}

function Stat({ value, label }: { value: string | number; label: string }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 text-center shadow-sm">
      <div className="text-2xl font-extrabold text-brand-900 tabular-nums">{value}</div>
      <div className="mt-1 text-xs font-medium uppercase tracking-wide text-slate-400">{label}</div>
    </div>
  );
}
