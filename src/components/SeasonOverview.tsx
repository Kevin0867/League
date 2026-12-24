import { SPRING_DATES, SPRING_POINTS, SPRING_WEEKS_NOTE } from "@/lib/domain/springSeason";

// What the season includes, as published on purepickleball.com — shown on the
// signup pages so families see it before they register.
export function SeasonOverview({ className = "" }: { className?: string }) {
  return (
    <section className={`rounded-2xl border border-slate-200 bg-white p-5 shadow-sm ${className}`}>
      <h2 className="text-sm font-semibold uppercase tracking-wide text-brand-600">The season</h2>
      <p className="mt-1 text-lg font-bold text-slate-900">
        Spring 2027: {SPRING_DATES} <span className="font-medium text-slate-500">({SPRING_WEEKS_NOTE.toLowerCase()})</span>
      </p>
      <ul className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {SPRING_POINTS.map((p) => (
          <li key={p} className="flex items-start gap-2 text-sm text-slate-600">
            <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-accent-500" />
            <span>{p}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
