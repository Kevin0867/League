import type { Metadata } from "next";
import { PublicNav } from "@/components/PublicNav";
import { SiteFooter } from "@/components/SiteFooter";
import { ACP_POINTS, PREREGISTER_URL, SPRING_DATES } from "@/lib/domain/springSeason";
import { AcpDivisionPicker } from "./AcpDivisionPicker";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { absolute: "Play in ACP — Arizona Club Pickleball" },
  description: "Bring a four-player team into Arizona Club Pickleball. Spring 2027: five home and away matches, then championships for qualifying teams.",
  alternates: { canonical: "/acp" },
};

export default async function AcpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;

  return (
    <div>
      <PublicNav />
      <div className="mx-auto max-w-3xl px-4 py-12">
        <p className="eyebrow">Arizona Club Pickleball</p>
        <h1 className="display mt-3 text-3xl text-brand-900 sm:text-4xl">
          Bring a team of <em className="text-accent-600">four</em> into the league
        </h1>
        <p className="mt-3 text-slate-600">
          Team-based league competition for youth and adults across Arizona. Spring 2027 runs {SPRING_DATES}.
        </p>

        <ul className="mt-6 space-y-3 text-sm text-slate-700">
          {ACP_POINTS.map((line) => (
            <li key={line} className="flex gap-2">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent-500" />
              <span>{line}</span>
            </li>
          ))}
        </ul>

        {/* Independent-team registration isn't published yet, so this collects interest. */}
        <div className="mt-10 rounded-2xl border border-brand-200 bg-brand-50/50 p-6">
          <h2 className="text-xl font-bold text-brand-900">Independent teams: registration details are coming soon</h2>
          <p className="mt-1 text-sm text-slate-600">
            Tell us you&apos;re interested and we&apos;ll email you when Spring 2027 team registration opens. Joining as an
            individual? <a href={PREREGISTER_URL} className="font-medium text-brand-700 hover:underline">Preregister with PURE Academy</a>.
          </p>

          {sp.ok ? (
            <div className="mt-5 rounded-lg bg-emerald-50 px-4 py-4 text-sm text-emerald-800">
              You&apos;re on the list — we&apos;ve emailed you the season dates, and we&apos;ll be in touch when team registration opens.
            </div>
          ) : (
            <form method="POST" action="/api/acp/interest" className="mt-5 grid gap-3 sm:grid-cols-2">
              {sp.err && (
                <p className="sm:col-span-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
                  Please enter your team or club name, your name, and a valid email.
                </p>
              )}
              <div>
                <label className="label">Team or club name *</label>
                <input name="clubName" className="input" required />
              </div>
              <div>
                <label className="label">Your name *</label>
                <input name="contactName" className="input" required />
              </div>
              <div>
                <label className="label">Email *</label>
                <input name="email" type="email" className="input" required />
              </div>
              <div>
                <label className="label">Phone</label>
                <input name="phone" type="tel" className="input" />
              </div>
              <div>
                <label className="label">Market / city</label>
                <input name="market" className="input" placeholder="e.g. Scottsdale" />
              </div>
              <div>
                <label className="label">Likely # of teams</label>
                <input name="likelyTeams" type="number" min={1} className="input" />
              </div>
              <div className="sm:col-span-2">
                <label className="label">Which division might you enter?</label>
                <AcpDivisionPicker />
              </div>
              <div className="sm:col-span-2">
                <button className="btn-primary w-full sm:w-auto">Tell us you&apos;re interested</button>
              </div>
            </form>
          )}
        </div>
      </div>
      <SiteFooter />
    </div>
  );
}
