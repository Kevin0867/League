import Link from "next/link";
import { prisma } from "@/lib/db";
import { getSession, mintConsoleTicket } from "@/lib/auth";
import { formatDate, formatDateRange, closeDayLabel, closeDayInput } from "@/lib/time";
import { redirect } from "next/navigation";
import {
  CreateSeasonForm,
  ActivateButton,
  StandardDivisionsButton,
  AddDivisionForm,
  EditSeasonForm,
  SeasonFeeForm,
  DeleteSeasonButton,
  EditableDivision,
} from "./SetupForms";
import { SPRING_2027, isRotation, leagueWeeks, practiceWeeks, seasonWeeks } from "@/lib/domain/seasonCalendar";
import { taxLabel } from "@/lib/domain/apparel";
import { getSeasonStats } from "@/lib/domain/seasonStats";

export const dynamic = "force-dynamic";

const OK_MESSAGE: Record<string, string> = {
  createSeason: "Season created.",
  createSpring: "Spring 2027 is set up: Academy and ACP seasons with the eight-week calendar and divisions. Both are inactive until you make them active.",
  editSeason: "Season updated.",
  deleteSeason: "Season deleted.",
  activateSeason: "Season activated.",
  toggleSeasonTest: "Season test flag updated.",
  waitlistOn: "Waitlist mode ON — every new sign-up now goes to the waitlist, and the public form says registration is closed.",
  waitlistOff: "Registration reopened — new sign-ups are placed as normal again.",
  remindersOff: "Automated session reminders are OFF for this season — no automated practice reminder texts will go to players, guardians, or coaches.",
  remindersOn: "Automated session reminders are back ON — players, guardians, and coaches will get the automated practice reminder texts again.",
  addDivision: "Division added.",
  editDivision: "Division updated.",
  deleteDivision: "Division removed.",
  addStandardDivisions: "Standard divisions added.",
  setFee: "Season fee updated.",
  setReturningDiscount: "Returning-player discount updated.",
  uniform: "Saved. Checkout uses this from now on; orders already paid don't change.",
  policy: "Saved. Checkout and cancellation notices use this from now on.",
  setApparel: "Team apparel prices updated.",
};

const ERR_MESSAGE: Record<string, string> = {
  auth: "You are not authorized to manage season setup.",
  springexists: "Spring 2027 seasons already exist, so nothing was created.",
  fields: "Please fill in the required fields.",
  notfound: "Season not found.",
  hasregistrations: "Can't delete something that has registrations.",
  season: "A season is required.",
  taxpct: "Enter a sales tax rate between 0 and 20%.",
  op: "Unknown action.",
};

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const fmt = (d: Date) => formatDate(d);

// Describe the registration window state for a season, from opensOn/closesOn.
function regWindowState(s: { opensOn: Date | null; closesOn: Date | null; active: boolean }) {
  const now = new Date();
  if (!s.active) return "inactive" as const;
  if (s.opensOn && s.opensOn > now) return "scheduled" as const;
  if (s.closesOn && s.closesOn < now) return "closed" as const;
  return "open" as const;
}
function regWindowLabel(s: { opensOn: Date | null; closesOn: Date | null; active: boolean }) {
  switch (regWindowState(s)) {
    case "inactive": return "Closed — season is inactive";
    case "scheduled": return `Opens ${fmt(s.opensOn!)}${s.closesOn ? ` · closes ${closeDayLabel(s.closesOn)}` : ""}`;
    case "closed": return `Closed after ${closeDayLabel(s.closesOn!)}`;
    default: return s.closesOn ? `Open through ${closeDayLabel(s.closesOn)}` : "Open (no close date)";
  }
}
function regWindowTone(s: { opensOn: Date | null; closesOn: Date | null; active: boolean }) {
  const st = regWindowState(s);
  if (st === "open") return "text-emerald-700";
  if (st === "scheduled") return "text-amber-700";
  return "text-slate-500";
}

export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const session = await getSession();
  if (session && !["ADMIN", "COO", "DIRECTOR"].includes(session.role)) redirect("/console");

  const ticket = await mintConsoleTicket();
  const sp = await searchParams;
  const okMsg = sp.ok ? OK_MESSAGE[sp.ok] : undefined;
  const errMsg = sp.err ? ERR_MESSAGE[sp.err] : undefined;

  const [seasons, rate, stats] = await Promise.all([
    prisma.season.findMany({
      orderBy: [{ active: "desc" }, { startDate: "desc" }],
      include: {
        divisions: { orderBy: { name: "asc" }, include: { _count: { select: { registrations: true } } } },
        _count: { select: { registrations: true } },
      },
    }),
    prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" } }),
    // Milestone booleans come from the one counting service, so this checklist
    // can never disagree with the dashboard's getting-started sequence.
    getSeasonStats(),
  ]);

  const hasSpring = ["PURE_ACADEMY", "ACP"].every((program) =>
    seasons.some((s) => s.program === program && !s.isTest && s.startDate <= new Date(`${SPRING_2027.endISO}T23:59:59Z`) && s.endDate >= new Date(`${SPRING_2027.startISO}T00:00:00Z`))
  );
  const activeSeason = seasons.find((s) => s.active && s.program === "PURE_ACADEMY");
  const feeCents = rate?.seasonFeeCents ?? 49500;
  const returningPct = rate?.returningDiscountPct ?? 0;
  const shirtCents = rate?.shirtPriceCents ?? 2500;
  const tankCents = rate?.tankPriceCents ?? 2500;

  // Guided next step — the first incomplete milestone drives the CTA. Every
  // "done" flag is read from getSeasonStats (same source as the dashboard).
  const steps = [
    { done: !!stats.season, label: "Create & activate a PURE Academy season", href: null, cta: "Create a season below" },
    { done: stats.divisions > 0, label: "Add divisions to the active season", href: null, cta: "Add divisions below" },
    { done: stats.facilities.total > 0, label: "Set up at least one facility", href: "/console/facilities", cta: "Go to Facilities" },
    { done: stats.teams.total > 0, label: "Build your first team", href: "/console/teams", cta: "Go to Team Build" },
    { done: stats.registrations.live > 0, label: "Open registration & collect signups", href: "/register", cta: "View the registration form" },
  ];
  const nextStep = steps.find((s) => !s.done);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Season setup</h1>
        <p className="text-slate-500">
          Set up your season, divisions, and fee. Registration attaches each signup to the{" "}
          <span className="font-medium">active</span> PURE Academy season.
        </p>
      </div>

      {okMsg && <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800 ring-1 ring-emerald-200">{okMsg}</div>}
      {errMsg && <div className="rounded-lg bg-rose-50 px-4 py-2 text-sm text-rose-800 ring-1 ring-rose-200">{errMsg}</div>}

      {/* Guided next steps */}
      <div className="card border-l-4 border-brand-500">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-semibold text-brand-900">Setup checklist</h2>
            {nextStep ? (
              <p className="mt-0.5 text-sm text-slate-600">
                Next: <span className="font-medium text-slate-800">{nextStep.label}</span>
              </p>
            ) : (
              <p className="mt-0.5 text-sm text-emerald-700">You&apos;re all set — every step is complete. 🎉</p>
            )}
          </div>
          {nextStep?.href && (
            <Link href={nextStep.href} className="btn-primary text-sm">{nextStep.cta} →</Link>
          )}
        </div>
        <ol className="mt-3 space-y-2 text-sm">
          {steps.map((s, i) => (
            <li key={i} className="flex items-center gap-2">
              <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] ${s.done ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-400"}`}>
                {s.done ? "✓" : i + 1}
              </span>
              <span className={s.done ? "text-slate-500 line-through" : "text-slate-700"}>{s.label}</span>
              {!s.done && s.href && (
                <Link href={s.href} className="text-xs text-brand-700 underline">{s.cta}</Link>
              )}
            </li>
          ))}
        </ol>
      </div>

      {!hasSpring && (
        <div className="card flex flex-wrap items-center justify-between gap-3 border-l-4 border-accent-500">
          <div className="max-w-2xl">
            <h2 className="font-semibold text-slate-900">Set up Spring 2027</h2>
            <p className="mt-0.5 text-sm text-slate-600">
              Creates the Academy and ACP seasons as published on purepickleball.com: February 1 – April 4, eight practice weeks, a break March 8–14,
              five home and away matches, and the published divisions. {activeSeason ? `${activeSeason.name} stays live until you switch.` : ""}
            </p>
          </div>
          <form method="POST" action="/api/console/setup">
            <input type="hidden" name="ticket" value={ticket} />
            <input type="hidden" name="op" value="createSpring2027" />
            <button className="btn-primary text-sm">Create Spring 2027</button>
          </form>
        </div>
      )}

      <CreateSeasonForm ticket={ticket} />

      {seasons.length === 0 && <p className="text-slate-500">No seasons yet — create one to get started.</p>}

      {seasons.map((s) => (
        <div key={s.id} className="card space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-semibold text-brand-900">
                {s.name}{" "}
                {s.active
                  ? <span className="badge bg-accent-100 text-accent-800">Active</span>
                  : <span className="badge bg-slate-100 text-slate-500">Inactive</span>}
                {s.isTest && <span className="ml-1 badge bg-amber-100 text-amber-800">Test — hidden from public</span>}
              </h2>
              <p className="text-xs text-slate-500">
                {s.program} · {formatDateRange(s.startDate, s.endDate)} · {s._count.registrations} registrations
                {isRotation(s) && <> · {practiceWeeks(seasonWeeks(s)).length} practices, {leagueWeeks(seasonWeeks(s)).length} match weeks · <Link href={`/console/calendar?season=${s.id}`} className="text-brand-700 underline">calendar</Link></>}
              </p>
              <p className="mt-0.5 text-xs">
                <span className="font-medium text-slate-600">Registration:</span>{" "}
                <span className={regWindowTone(s)}>{regWindowLabel(s)}</span>
              </p>
            </div>
            <div className="flex items-center gap-3">
              {!s.active && <ActivateButton seasonId={s.id} ticket={ticket} warn={`Make ${s.name} the live season? Registration, coach and family views, and the public site switch to it straight away${activeSeason && s.program === "PURE_ACADEMY" ? `, and ${activeSeason.name} becomes inactive. Its results and coach pay stay in Reports and the P&L` : ""}.`} />}
              <form method="POST" action="/api/console/setup">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="toggleSeasonTest" />
                <input type="hidden" name="seasonId" value={s.id} />
                <button className="btn-chip-muted">{s.isTest ? "Unmark test" : "Mark as test"}</button>
              </form>
              <EditSeasonForm ticket={ticket} season={{ id: s.id, name: s.name, program: s.program, startDate: iso(s.startDate), endDate: iso(s.endDate), opensOn: iso(s.opensOn), closesOn: closeDayInput(s.closesOn) }} />
              <DeleteSeasonButton seasonId={s.id} ticket={ticket} disabled={s._count.registrations > 0} />
            </div>
          </div>

          {s.active && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-sm">
                <span className="text-slate-500">Season fee</span>{" "}
                <span className="font-semibold text-slate-800">${(feeCents / 100).toFixed(0)}</span>
                <span className="ml-1 text-xs text-slate-400">applies to new fee requests</span>
              </div>
              <SeasonFeeForm ticket={ticket} currentFeeCents={feeCents} />
            </div>
          )}

          {s.active && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-sm">
                <span className="text-slate-500">Returning-player discount</span>{" "}
                <span className="font-semibold text-slate-800">{returningPct}% off</span>
                <span className="ml-1 text-xs text-slate-400">auto-applied to a returning Academy player&apos;s season fee</span>
              </div>
              <form method="POST" action="/api/console/setup" className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="setReturningDiscount" />
                <label className="text-xs text-slate-500">
                  % off
                  <input type="number" name="returningDiscount" min={0} max={100} step={1} defaultValue={returningPct} className="input ml-2 w-20 py-1" />
                </label>
                <button className="btn-secondary text-sm">Save</button>
              </form>
            </div>
          )}

          {s.active && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-sm">
                <span className="text-slate-500">Team apparel</span>{" "}
                <span className="font-semibold text-slate-800">T-shirt ${(shirtCents / 100).toFixed(0)} · Tank ${(tankCents / 100).toFixed(0)}</span>
                <span className="ml-1 text-xs text-slate-400">{s.uniformIncluded ? "for extra items and separate orders" : "required with each season-fee payment"}</span>
              </div>
              <form method="POST" action="/api/console/setup" className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="setApparelPrices" />
                <div>
                  <label className="block text-xs font-medium text-slate-500">T-shirt $</label>
                  <input name="shirtPrice" type="number" min={0} step="1" defaultValue={(shirtCents / 100).toFixed(0)} className="input w-24 py-1.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-500">Tank $</label>
                  <input name="tankPrice" type="number" min={0} step="1" defaultValue={(tankCents / 100).toFixed(0)} className="input w-24 py-1.5 text-sm" />
                </div>
                <button className="btn-secondary text-sm">Save prices</button>
              </form>
            </div>
          )}

          {s.program === "PURE_ACADEMY" && (s.active || isRotation(s)) && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-sm">
                <span className="text-slate-500">Team shirt</span>{" "}
                <span className="font-semibold text-slate-800">{s.uniformIncluded ? "One included in the season fee" : "Charged on top of the season fee"}</span>
                <span className="ml-1 text-xs text-slate-400">{s.uniformIncluded ? "extra items are charged at the apparel prices" : "every player adds at least one item at checkout"}</span>
              </div>
              <form method="POST" action="/api/console/setup">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="setUniformIncluded" />
                <input type="hidden" name="seasonId" value={s.id} />
                <input type="hidden" name="on" value={s.uniformIncluded ? "0" : "1"} />
                <button className="btn-secondary text-sm">{s.uniformIncluded ? "Charge for it instead" : "Include one in the fee"}</button>
              </form>
            </div>
          )}

          {s.program === "PURE_ACADEMY" && (s.active || isRotation(s)) && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-sm">
                <span className="text-slate-500">Shirt sales tax and make-ups</span>{" "}
                <span className="font-semibold text-slate-800">{taxLabel(s.apparelTaxBps)} · {s.practiceMakeups ? "Cancelled practices are rescheduled" : "No make-up practices"}</span>
                <span className="ml-1 text-xs text-slate-400">the season fee is never taxed</span>
              </div>
              <form method="POST" action="/api/console/setup" className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="setSeasonPolicy" />
                <input type="hidden" name="seasonId" value={s.id} />
                <div>
                  <label htmlFor={`tax-${s.id}`} className="block text-xs font-medium text-slate-500">Shirt tax %</label>
                  <input id={`tax-${s.id}`} name="taxPct" type="number" min={0} max={20} step="0.01" defaultValue={s.apparelTaxBps / 100} className="input w-24 py-1.5 text-sm" />
                </div>
                <div>
                  <label htmlFor={`mk-${s.id}`} className="block text-xs font-medium text-slate-500">Cancelled practices</label>
                  <select id={`mk-${s.id}`} name="makeups" defaultValue={s.practiceMakeups ? "1" : "0"} className="input py-1.5 text-sm">
                    <option value="1">Rescheduled</option>
                    <option value="0">Not made up</option>
                  </select>
                </div>
                <button className="btn-secondary text-sm">Save</button>
              </form>
            </div>
          )}

          {s.active && (
            <div className={`flex flex-wrap items-center justify-between gap-3 rounded-lg p-3 ring-1 ${s.waitlistMode ? "bg-amber-50 ring-amber-200" : "bg-slate-50 ring-slate-200"}`}>
              <div className="text-sm">
                <span className="text-slate-500">New sign-ups</span>{" "}
                <span className={`font-semibold ${s.waitlistMode ? "text-amber-800" : "text-slate-800"}`}>
                  {s.waitlistMode ? "Going to the WAITLIST" : "Open — placed as normal"}
                </span>
                <span className="ml-1 block text-xs text-slate-400 sm:ml-1 sm:inline">
                  {s.waitlistMode
                    ? "Every new registration is filed as waitlisted, and the public form says registration is closed."
                    : "Turn on to close enrollment now — everyone new lands on the waitlist, no charge."}
                </span>
              </div>
              <form method="POST" action="/api/console/setup">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="setWaitlistMode" />
                <input type="hidden" name="seasonId" value={s.id} />
                <input type="hidden" name="on" value={s.waitlistMode ? "0" : "1"} />
                <button className={s.waitlistMode ? "btn-secondary text-sm" : "btn-primary text-sm"}>
                  {s.waitlistMode ? "Reopen registration" : "Switch to waitlist"}
                </button>
              </form>
            </div>
          )}

          {s.active && (
            <div className={`flex flex-wrap items-center justify-between gap-3 rounded-lg p-3 ring-1 ${s.playerRemindersOff ? "bg-amber-50 ring-amber-200" : "bg-slate-50 ring-slate-200"}`}>
              <div className="text-sm">
                <span className="text-slate-500">Automated session reminders</span>{" "}
                <span className={`font-semibold ${s.playerRemindersOff ? "text-amber-800" : "text-slate-800"}`}>
                  {s.playerRemindersOff ? "OFF for this season" : "ON — texting as normal"}
                </span>
                <span className="ml-1 block text-xs text-slate-400 sm:ml-1 sm:inline">
                  {s.playerRemindersOff
                    ? "The automated practice reminder texts (the ~2-hour heads-up and the ~15-minute check-in) are muted for players, guardians, and coaches."
                    : "Turn off to stop the automated practice reminder texts to players, guardians, and coaches — e.g. once match play starts on a different schedule."}
                </span>
              </div>
              <form method="POST" action="/api/console/setup">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="setPlayerReminders" />
                <input type="hidden" name="seasonId" value={s.id} />
                <input type="hidden" name="off" value={s.playerRemindersOff ? "0" : "1"} />
                <button className={s.playerRemindersOff ? "btn-secondary text-sm" : "btn-primary text-sm"}>
                  {s.playerRemindersOff ? "Resume reminders" : "Turn off reminders"}
                </button>
              </form>
            </div>
          )}

          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-700">Divisions ({s.divisions.length})</h3>
              {s.divisions.length === 0 && <StandardDivisionsButton seasonId={s.id} ticket={ticket} />}
            </div>
            {s.divisions.length > 0 && (
              <ul className="mb-3 divide-y divide-slate-100 rounded-lg ring-1 ring-slate-200">
                {s.divisions.map((d) => (
                  <EditableDivision
                    key={d.id}
                    ticket={ticket}
                    division={{ id: d.id, name: d.name, divisionType: d.divisionType, minRating: d.minRating, maxRating: d.maxRating, registrations: d._count.registrations }}
                  />
                ))}
              </ul>
            )}
            <AddDivisionForm seasonId={s.id} ticket={ticket} />
          </div>
        </div>
      ))}
    </div>
  );
}
