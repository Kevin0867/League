import { SiteFooter } from "@/components/SiteFooter";
import Link from "next/link";
import { PublicNav } from "@/components/PublicNav";
import { prisma } from "@/lib/db";
import { formatCents } from "@/lib/money";
import { PREREGISTER_URL, SPRING_DATES, SPRING_POINTS, SPRING_WEEKS_NOTE } from "@/lib/domain/springSeason";
import { listPublicClinics, formatClinicWhen } from "@/lib/domain/clinics";

export default async function HomePage() {
  const season = await prisma.season
    .findFirst({ where: { active: true, isTest: false, program: "PURE_ACADEMY" }, orderBy: { startDate: "desc" } })
    .catch(() => null);
  const clinics = (await listPublicClinics().catch(() => [])).slice(0, 3);
  const director = await prisma.person
    .findFirst({ where: { firstName: "Stephanie", lastName: "Newton" }, select: { imageUrl: true } })
    .catch(() => null);
  const directorImg = director?.imageUrl ?? "/coaches/stephanie-newton-mlp.jpg";

  return (
    <div>
      <PublicNav />

      {/* Hero — mirrors the PURE Academy marketing page */}
      <section className="relative overflow-hidden bg-gradient-to-br from-brand-900 via-brand-800 to-brand-950 text-white">
        {/* subtle accent glow */}
        <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-accent-500/20 blur-3xl" />
        <div className="relative mx-auto max-w-6xl px-4 py-20 sm:py-24">
          <div className="grid items-center gap-10 lg:grid-cols-2">
            {/* Left — headline, ethos quote, attribution */}
            <div>
              <p className="eyebrow eyebrow-light mb-5">PURE Academy</p>
              <h1 className="display text-4xl text-white sm:text-5xl">
                Arizona&apos;s Premier{" "}
                <em className="text-accent-400">Player Development Academy</em>
              </h1>
              <blockquote className="mt-6 max-w-xl text-lg italic text-brand-100">
                &ldquo;We believe team training accelerates player development. Players train,
                compete, and improve together.&rdquo;
              </blockquote>
              <p className="mt-3 text-sm text-brand-200">
                <span className="font-semibold text-white">Stephanie Newton</span>, Director &amp; Head Coach, PURE Academy ELITE TEAMS
              </p>
            </div>

            {/* Right — Elite Team image */}
            <div className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/brand/pure-academy-elite.png"
                alt="PURE Academy ELITE Team"
                className="w-full rounded-2xl shadow-2xl ring-1 ring-white/10"
              />
            </div>
          </div>

          {/* CTA + program details */}
          <div className="mt-10 grid gap-8 lg:grid-cols-2 lg:items-start">
            <div>
              <a
                href="https://purepickleball.com/acp"
                className="btn-accent inline-flex flex-col items-center rounded-2xl px-8 py-5 text-center"
              >
                <span className="text-base font-extrabold uppercase tracking-wide">Arizona Club Pickleball</span>
                <span className="mt-1.5 text-sm font-bold text-brand-900 underline underline-offset-2">Check Arizona Club Pickleball Schedule and Standings here →</span>
              </a>
            </div>

            <div>
              <p className="eyebrow eyebrow-light mb-3">Spring 2027 · {SPRING_DATES}</p>
              <ul className="space-y-2 text-sm text-brand-100">
                {[
                  SPRING_WEEKS_NOTE,
                  ...SPRING_POINTS,
                ].map((line) => (
                  <li key={line} className="flex gap-2">
                    <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent-400" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
              <a href={PREREGISTER_URL} className="btn-accent mt-5 inline-block">Preregister for Spring 2027</a>
              <p className="mt-2 text-xs text-brand-200">No payment is required to preregister. Pricing comes with your placement offer.</p>
            </div>
          </div>
        </div>
      </section>

      {/* Coaching — the differentiator, above the season details */}
      <section className="border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-6xl px-4 py-16">
          <div className="grid items-center gap-8 lg:grid-cols-2">
            <div className="overflow-hidden rounded-2xl bg-gradient-to-br from-brand-800 to-brand-950 shadow-lg ring-1 ring-black/5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={directorImg}
                alt="Stephanie Newton — Phoenix Firebirds, Major League Pickleball"
                className="aspect-[4/3] w-full object-cover object-top"
              />
            </div>
            <div>
              <p className="eyebrow">Coaching</p>
              <h2 className="display mt-3 text-3xl text-brand-900 sm:text-4xl">
                Directed by a <em className="text-accent-600">professional</em>
              </h2>
              <p className="mt-4 text-slate-600">
                PURE Academy is led by <span className="font-semibold text-slate-800">Stephanie Newton</span> —
                a Phoenix Firebirds professional competing in Major League Pickleball&apos;s Champions Series and an
                RPO Level 1 &amp; 2 certified coach, bringing professional-level experience and insight directly to the
                players she coaches and the programs she directs.
              </p>
              <p className="mt-3 text-sm text-slate-500">
                Every coach completes a background check and PURE curriculum training before Week 1 — without exception.
              </p>
              <Link href="/coaches" className="btn-secondary mt-6 inline-block">Meet the coaches</Link>
            </div>
          </div>
        </div>
      </section>

      {/* What the season includes */}
      <section className="mx-auto max-w-6xl px-4 py-16">
        <p className="eyebrow">The season</p>
        <h2 className="display mt-3 text-3xl text-brand-900 sm:text-4xl">
          Everything the season <em className="text-accent-600">includes</em>
        </h2>
        <p className="mt-2 text-slate-600">From your first practice to championship week.</p>
        <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {CAPS.map((c) => (
            <div key={c.title} className="card">
              <div className="grid h-11 w-11 place-items-center rounded-xl bg-brand-50 text-brand-700 ring-1 ring-brand-100">
                <CapIcon name={c.icon} />
              </div>
              <h3 className="mt-3 font-semibold text-slate-900">{c.title}</h3>
              <p className="mt-1 text-sm text-slate-600">{c.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Active clinics */}
      {clinics.length > 0 && (
        <section className="border-t border-slate-200 bg-white">
          <div className="mx-auto max-w-6xl px-4 py-16">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="eyebrow">Drop in</p>
                <h2 className="display mt-3 text-3xl text-brand-900 sm:text-4xl">
                  Upcoming <em className="text-accent-600">clinics</em>
                </h2>
                <p className="mt-2 text-slate-600">Reserve a spot with a PURE coach — pay online, no account needed.</p>
              </div>
              <Link href="/clinics" className="btn-secondary">See all clinics</Link>
            </div>
            <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {clinics.map((c) => (
                <div key={c.id} className="flex flex-col rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="font-bold text-slate-900">{c.title}</h3>
                    <span className="whitespace-nowrap rounded-full bg-brand-50 px-3 py-1 text-sm font-bold text-brand-700">{formatCents(c.priceCents)}</span>
                  </div>
                  <p className="mt-2 text-sm font-medium text-slate-600">{formatClinicWhen(c.scheduledAt)}</p>
                  <p className="text-sm text-slate-500">{c.facilityName}{c.coachName ? ` · Coach ${c.coachName}` : ""}</p>
                  <div className="mt-4 flex items-center justify-between gap-3 pt-2">
                    <span className={`text-sm font-medium ${c.isFull ? "text-rose-600" : "text-emerald-700"}`}>
                      {c.isFull ? "Full" : `${c.spotsLeft} spots left`}
                    </span>
                    {c.isFull
                      ? <span className="text-sm font-semibold text-slate-400">Sold out</span>
                      : <Link href={`/clinics/${c.id}`} className="btn-accent px-4 py-2 text-sm">Sign up</Link>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* ACP league strip */}
      <section className="border-y border-slate-200 bg-white">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-14 md:grid-cols-2">
          <div>
            <p className="eyebrow mb-3">The league</p>
            <h2 className="display text-3xl text-brand-900 sm:text-4xl">
              Arizona Club Pickleball —{" "}
              <em className="text-accent-600">home and away team play</em>
            </h2>
            <p className="mt-3 text-slate-600">
              Four-player teams, three doubles rounds, six games a match. Partners
              rotate, so every player partners each teammate once.
            </p>
            <p className="mt-3 text-slate-600">
              Play through PURE Academy or bring an independent four-player team.
              Academy enrollment and coaching aren&apos;t required.
            </p>
            <Link href="/programs" className="btn-secondary mt-5">Learn about divisions</Link>
          </div>
          <div className="grid grid-cols-2 gap-4">
            {STATS.map((s) => (
              <div key={s.label} className="card flex min-h-[7.5rem] flex-col items-center justify-center text-center">
                <div className="text-4xl font-extrabold leading-none text-accent-600 tabular-nums">{s.value}</div>
                <div className="mt-2 text-xs font-medium uppercase tracking-wide text-slate-500">
                  {s.label}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}

// Inline line icons (currentColor stroke) for the season-includes cards — a real
// icon set, not emoji and not a repeated logo (build-list item 3).
function CapIcon({ name }: { name: string }) {
  const paths: Record<string, React.ReactNode> = {
    clipboard: (
      <>
        <rect x="8" y="4" width="8" height="4" rx="1" />
        <path d="M8 6H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-2" />
        <path d="m9 14 2 2 4-4" />
      </>
    ),
    people: (
      <>
        <circle cx="9" cy="8" r="3" />
        <path d="M15.5 6.5a2.5 2.5 0 0 1 0 5" />
        <path d="M3.5 20a5.5 5.5 0 0 1 11 0" />
        <path d="M15 20a5.5 5.5 0 0 1 5.5-5.5" />
      </>
    ),
    calendar: (
      <>
        <rect x="3.5" y="5" width="17" height="15" rx="2" />
        <path d="M3.5 9.5h17M8 3.5v3M16 3.5v3" />
        <path d="M7.5 13h2M11 13h2M14.5 13h2M7.5 16.5h2M11 16.5h2" />
      </>
    ),
    trophy: (
      <>
        <path d="M7 4h10v4a5 5 0 0 1-10 0V4Z" />
        <path d="M7 6H4v1a3 3 0 0 0 3 3M17 6h3v1a3 3 0 0 1-3 3" />
        <path d="M12 13v3M9 20h6M10 20v-1.5a2 2 0 0 1 4 0V20" />
      </>
    ),
    card: (
      <>
        <rect x="3" y="6" width="18" height="12" rx="2" />
        <path d="M3 10h18M7 15h3" />
      </>
    ),
    bell: (
      <>
        <path d="M6 9a6 6 0 0 1 12 0c0 5 2 6 2 6H4s2-1 2-6Z" />
        <path d="M10.5 19a1.5 1.5 0 0 0 3 0" />
      </>
    ),
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="h-6 w-6" aria-hidden="true">
      {paths[name] ?? paths.clipboard}
    </svg>
  );
}

// Distinct line icons per card — intentional, not six copies of one mark and no
// emoji (build-list item 3). Each `icon` maps to an inline SVG in <CapIcon>.
const CAPS = [
  { icon: "clipboard", title: "Simple enrollment", body: "Enroll each player once — waiver, skill level, and emergency contacts, all in one place." },
  { icon: "people", title: "Team placement", body: "Pick one division; the Director places you on the right team by age and skill." },
  { icon: "calendar", title: "A full season", body: "Eight weekly team practices, five home and away matches, and championships for qualifying teams." },
  { icon: "trophy", title: "League & championship", body: "Six-game team matches, live standings, and ACP Team Championships for qualifying teams." },
  { icon: "card", title: "No payment to preregister", body: "Your placement offer sets out your team, schedule, pricing and payment options before you commit." },
  { icon: "bell", title: "Stay in the loop", body: "Team, coach, and league updates in-app and by email, with texts for time-critical alerts." },
] as const;

const STATS = [
  { value: "4", label: "Players per team" },
  { value: "6", label: "Games per match" },
  { value: "5", label: "Regular-season matches" },
  { value: "2 hr", label: "On two courts" },
];
