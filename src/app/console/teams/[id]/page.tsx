import Link from "next/link";
import { formatStamp, formatDate, formatTime12, formatTimeRange12 } from "@/lib/time";
import { AddPracticeForm } from "../../schedule/AddPracticeForm";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { StatusBadge } from "@/components/StatusBadge";
import { rosterStatus, canPublishTeam, teamMissingFields, coachAssignmentGate } from "@/lib/domain/teams";
import { TEAM_CAP, TEAM_MAX, WEEKDAYS } from "@/lib/enums";
import { TEAM_COLOR_PALETTE } from "@/lib/domain/teamName";
import { garmentLabel, sizeLabel } from "@/lib/domain/apparel";
import { coveredIds } from "@/lib/payments/familyFee";
import { feeStateOf, feeStateRank, feeStateDisplay, type FeeState } from "@/lib/domain/feeStatus";
import { TeamColorDot } from "@/components/TeamColorDot";
import { TeamScheduleFields } from "./TeamScheduleFields";
import { getSession, mintConsoleTicket } from "@/lib/auth";
import { isAdmin, can } from "@/lib/rbac";
import { formatCents } from "@/lib/money";
import { TeamPhotos } from "@/components/TeamPhotos";
import { listTeamPhotos } from "@/lib/domain/teamPhotos";
import { canViewTeamNotes } from "@/lib/domain/coachingAccess";
import { TeamSponsors } from "./TeamSponsors";
import { DeleteTeamButton } from "@/components/DeleteTeamButton";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { AddPlayerToTeam } from "./AddPlayerToTeam";
import { PrintButton } from "@/components/PrintButton";
import { TeamPhotoUploadForm } from "@/components/TeamPhotoUploadForm";
import { ImageUploadForm } from "@/components/ImageUploadForm";
import { TextResetLinkButton } from "@/components/TextResetLinkButton";
import { RESET_STATUS } from "@/lib/domain/resetStatus";
import { planTeamRefund } from "@/lib/payments/teamRefund";

export const dynamic = "force-dynamic";
export const metadata = { title: "Team" };

// Any email on file counts — the player's own (email/email2/email3, where a
// minor's parent email is stored) or the guardian record's. Only flag "no email"
// when the family has none anywhere.
type WithEmails = { email?: string | null; email2?: string | null; email3?: string | null };
function anyEmail(p: WithEmails | null | undefined): boolean {
  return !!(p && (p.email || p.email2 || p.email3));
}
function hasFamilyEmail(person: WithEmails & { guardian?: WithEmails | null }): boolean {
  return anyEmail(person) || anyEmail(person.guardian);
}

const OK_MSG: Record<string, string> = {
  dupr: "DUPR rating saved.",
  motto: "Team motto saved.",
  updateTeam: "Team fields saved.",
  addPlayer: "Player added to the roster.",
  addPlayerOver: `Player added — this team is now over the target of ${TEAM_CAP}. Move a player to another team to get back to ${TEAM_CAP}.`,
  addPlayerForced: `Player added to the roster — the full-team cap was overridden. This team is now over the max of ${TEAM_MAX}.`,
  removePlayer: "Player removed back to the pool.",
  publishTeam: "Team published to families.",
  unpublishTeam: "Team unpublished.",
  requestSeasonFees: "Season fee + apparel requests sent. Players pick their apparel on the pay page.",
  launched: "Team launched — one combined email (welcome + apparel & fee + waiver) sent to each family.",
  welcome: "Welcome / placement email sent to the team.",
  waivers: "Waiver requests sent to players who hadn't signed.",
  resentAll: "Fee reminders resent to unpaid players.",
  addTeamCoach: "Coach added to the team.",
  removeTeamCoach: "Coach removed from the team.",
  generate: "Practice schedule generated for this team.",
  added: "Practice added — the team has been notified.",
  addedquiet: "Practice added. The team was not notified.",
  deleted: "Practice deleted.",
  edited: "Practice updated.",
  cancel: "Session cancelled.",
  teamfeedback: "Feedback request sent to this team's families (text + email).",
  waitlisted: "Added to the waitlist. They stay off the roster until you place them.",
  waitlistremoved: "Removed from the waitlist.",
  promoted: "Placed on the team from the waitlist — the family got the welcome email.",
  promotedOver: `Placed from the waitlist — this team is now over the target of ${TEAM_CAP}. Move a player to another team to get back to ${TEAM_CAP}.`,
};

const ERR_MSG: Record<string, string> = {
  squad: "This 4-player ACP team is drawn from an Academy team, so fees, launch emails and waitlists stay on that team. Change its players on the League page.",
  noplayers: "This team has no players on the roster yet.",
  dupr: "Enter a DUPR rating between 2.0 and 8.0, or leave it blank.",
  duprauth: "Only an admin or this team's coach can set a player's DUPR rating.",
  auth: "Not authorized to manage teams.",
  team: "Missing team.",
  coach: "Cannot assign this coach — not cleared (background check required).",
  coachgate: "Cannot add this coach — not cleared (background check required).",
  coachishead: "That coach is already the head coach of this team.",
  coachclash: "That coach already coaches another team at this day/time. Pick a non-overlapping slot or use “add anyway.”",
  colorclash: "Another team in this division already uses that color. Every team in a division needs a distinct color.",
  slot: "That day/time isn't available at the selected facility. Pick one of the facility's available times.",
  pastdate: "That date has already passed — pick today or a future date.",
  dupname: "A team with that name already exists this season — here it is. Give the new team a distinct name (e.g. a different color).",
  player: "Missing player.",
  cap: `That team is at the maximum of ${TEAM_MAX} — remove a player before adding another.`,
  capfull: `Can't place them — this team is at the maximum of ${TEAM_MAX}. Remove a player first, then place from the waitlist.`,
  alreadyon: "That player is already on this team's roster.",
  notfound: "Team not found.",
  publish: "Team cannot be published yet.",
  op: "Unknown action.",
  fields: "Missing details for that action.",
  nopayment: "No season-fee invoice to request — this player may be fee-waived or on a non-Academy registration.",
  config: "Set the team's day, time, and facility before generating practices.",
  exists: "This team already has a practice schedule.",
  adddate: "Pick a valid date for the practice.",
  addslot: "That date and time is outside the facility's available hours — pick a time the facility is open.",
  session: "Session not found.",
  sessionlinked: "That practice has linked records and couldn't be deleted — open it and Cancel instead.",
  notyourteam: "You can only add practices for teams you coach.",
};

export default async function TeamDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { id } = await params;
  // A coach may open only teams they coach; admins see any. Everyone else out.
  if (!(await canViewTeamNotes(id))) redirect("/console");
  const viewer = await getSession();
  const admin = isAdmin(viewer ? (viewer.roles ?? [viewer.role]) : []);
  // Refunds move real money — ADMIN only (matches the team-refund route's gate).
  const canRefund = !!viewer && can(viewer.roles ?? [viewer.role], "runPayouts");
  const { ok, err, imgok, imgerr, n, failed, failedNames, via, who, reqsim, reqfail, reset, resetVia, tp, nomsg, acct, why, moved, rfplan, rfreason, rfdone, rfdid, rfcents, rfskip, rffail, rferr, msg: clashMsg } = await searchParams;
  const whyMsg = why;
  const VIA_LABEL: Record<string, string> = { email: "email", text: "text", both: "email and text" };
  const ticket = await mintConsoleTicket();
  const team = await prisma.team.findUnique({
    where: { id },
    include: {
      facility: true,
      division: true,
      coach: { include: { person: true } },
      assistantCoaches: { include: { coach: { include: { person: true } } } },
      members: { include: { person: { include: { guardian: true } } }, orderBy: { joinedAt: "asc" } },
      season: { include: { divisions: { orderBy: { name: "asc" } } } },
    },
  });
  if (!team) notFound();

  // Preview a "refund each member $X" run (local only — no money moves until the
  // admin confirms). Parsed from the ?rfplan dollar amount the admin entered.
  const rfAmountCents = canRefund && rfplan ? Math.round(parseFloat(rfplan) * 100) : 0;
  const refundPreview = rfAmountCents > 0 ? await planTeamRefund(team.id, rfAmountCents) : null;

  const teamPhotos = await listTeamPhotos(team.id);

  const [coaches, facilities, candidateRegs] = await Promise.all([
    prisma.coach.findMany({ include: { person: true }, orderBy: { person: { lastName: "asc" } } }),
    prisma.facility.findMany({ where: { archived: false }, orderBy: { name: "asc" }, include: { courtBlocks: true } }),
    // Registered players this season who aren't already on this team — the pool
    // of people the roster's "Add players" picker can pull from.
    prisma.registration.findMany({
      where: {
        seasonId: team.seasonId,
        status: { notIn: ["WITHDRAWN", "DUPLICATE", "MERGED"] },
        person: { teamMemberships: { none: { teamId: team.id } } },
      },
      include: { person: { select: { id: true, firstName: true, lastName: true } }, division: { select: { name: true } } },
      orderBy: [{ person: { lastName: "asc" } }],
    }),
  ]);

  // De-dupe by person (a person can have >1 registration) and describe each.
  const seenCandidate = new Set<string>();
  const candidates = candidateRegs
    .filter((r) => (seenCandidate.has(r.person.id) ? false : (seenCandidate.add(r.person.id), true)))
    .map((r) => ({
      id: r.person.id,
      name: `${r.person.firstName} ${r.person.lastName}`,
      meta: [r.division?.name, r.status === "ASSIGNED" ? "on another team" : r.status.toLowerCase()].filter(Boolean).join(" · "),
    }));

  // Facility availability windows, keyed by facility, for the schedule picker.
  const slotsByFacility: Record<string, { day: string; start: string; end: string }[]> = {};
  for (const f of facilities) {
    const blocks = [...f.courtBlocks]
      .map((b) => ({ day: b.dayOfWeek, start: b.startTime, end: b.endTime }))
      .sort((a, b) => (WEEKDAYS as readonly string[]).indexOf(a.day) - (WEEKDAYS as readonly string[]).indexOf(b.day) || a.start.localeCompare(b.start));
    if (blocks.length) slotsByFacility[f.id] = blocks;
  }

  const roster = rosterStatus(team.members.length, team.coachPlays);

  // Waitlist — people waiting for a spot on this team (kept off the roster),
  // oldest first (FIFO). Names/contact fetched separately (no relation).
  const waitlistRows = await prisma.teamWaitlist.findMany({ where: { teamId: team.id, status: { in: ["WAITING", "OFFERED"] } }, orderBy: { createdAt: "asc" } });
  const waitlistPeople = waitlistRows.length
    ? await prisma.person.findMany({ where: { id: { in: waitlistRows.map((w) => w.personId) } }, select: { id: true, firstName: true, lastName: true, email: true, phone: true } })
    : [];
  const waitlistPersonById = new Map(waitlistPeople.map((p) => [p.id, p]));
  const waitlist = waitlistRows.map((w) => {
    const p = waitlistPersonById.get(w.personId);
    return {
      personId: w.personId,
      name: p ? `${p.firstName} ${p.lastName}`.trim() : "Player",
      contact: [p?.email, p?.phone].filter(Boolean).join(" · "),
      note: w.note,
      offered: w.status === "OFFERED",
      offerExpiresAt: w.offerExpiresAt,
    };
  });
  const publish = canPublishTeam(team, team.facility, team.members.length);
  const missing = teamMissingFields(team);

  // How many rostered players still need a season-fee request?
  const memberIds = team.members.map((m) => m.personId);
  // Each member's registration this season, so their name links straight to the
  // editable profile (add email/phone, resend, assign) — the same detail page
  // people open from Registrations. Falls back to the person profile.
  const memberRegs = memberIds.length
    ? await prisma.registration.findMany({
        where: { seasonId: team.seasonId, personId: { in: memberIds } },
        select: { id: true, personId: true },
      })
    : [];
  const regByPerson = new Map(memberRegs.map((r) => [r.personId, r.id]));
  const profileHref = (personId: string) =>
    regByPerson.has(personId) ? `/console/registrations/${regByPerson.get(personId)}` : `/console/people/${personId}`;
  const existingFees = memberIds.length
    ? await prisma.payment.findMany({
        where: { partyId: { in: memberIds }, seasonId: team.seasonId, category: "PLAYER_FEE" },
        select: { partyId: true },
      })
    : [];
  const paidOrRequested = new Set(existingFees.map((p) => p.partyId));
  const feesToRequest = memberIds.filter((id) => !paidOrRequested.has(id)).length;

  // Season-fee payments for this team's players — used to offer a "preview / test
  // the pay page" link (admins can walk the apparel + checkout flow, no charge).
  const feePayments = memberIds.length
    ? await prisma.payment.findMany({
        where: { partyId: { in: memberIds }, seasonId: team.seasonId, category: "PLAYER_FEE" },
        select: { id: true, partyId: true, status: true, installmentPlan: true, installmentsPaid: true, installmentsTotal: true },
        orderBy: { createdAt: "desc" },
      })
    : [];

  // Per-player fee status for the roster panel — matched by the player the fee
  // COVERS (so a youth fee paid by a guardian still shows against the child),
  // keeping the most significant status: PAID > REFUNDED > REQUESTED/PENDING.
  const seasonFees = memberIds.length
    ? await prisma.payment.findMany({
        where: { seasonId: team.seasonId, category: "PLAYER_FEE", status: { in: ["PAID", "REFUNDED", "REQUESTED", "PENDING"] } },
        select: { partyId: true, coveredPersonIds: true, status: true, installmentPlan: true, installmentsPaid: true, installmentsTotal: true },
      })
    : [];
  const memberIdSet = new Set(memberIds);
  // Most significant fee state per rostered player, matched by who the fee COVERS.
  const feeStateByPerson = new Map<string, FeeState>();
  for (const p of seasonFees) {
    const s = feeStateOf(p);
    for (const pid of coveredIds(p)) {
      if (!memberIdSet.has(pid)) continue;
      const cur = feeStateByPerson.get(pid);
      if (!cur || feeStateRank(s) > feeStateRank(cur)) feeStateByPerson.set(pid, s);
    }
  }
  const feeBadge = (personId: string) => {
    const d = feeStateDisplay(feeStateByPerson.get(personId) ?? "none");
    const tone = d.tone === "emerald" ? "text-emerald-700" : d.tone === "amber" ? "text-amber-600" : "text-slate-400";
    return <span className={tone}>{d.check ? "✓ " : ""}{d.label}</span>;
  };

  // Colors used by OTHER teams in this team's gender+level group (divisionCode) —
  // shown as taken in the picker so every team in a division stays a distinct color.
  const usedColors = team.divisionCode
    ? ((await prisma.team.findMany({ where: { divisionCode: team.divisionCode, seasonId: team.seasonId, id: { not: team.id } }, select: { color: true } }))
        .map((t) => t.color)
        .filter(Boolean) as string[])
    : [];
  const usedColorSet = new Set(usedColors.map((c) => c.toLowerCase()));

  // Launch readiness + how many players still need a waiver (coach-players skip).
  const waiversNeeded = team.members.filter((m) => m.roleOnTeam !== "COACH_PLAYER" && !m.person.waiverSignedAt).length;
  const hasCoach = !!team.coachId;
  const hasFacility = !!team.facilityId;
  const hasDayTime = !!(team.dayOfWeek && team.startTime);
  const readyToLaunch = hasCoach && hasFacility && hasDayTime && team.members.length > 0;

  // Launch is never blocked — but the admin gets a heads-up listing anything
  // unusual (no/uncleared coach, unexecuted facility, missing day/time) so the
  // decision is informed. The confirm dialog repeats these before sending.
  const launchWarnings: string[] = [];
  if (!hasCoach) launchWarnings.push("no coach is assigned");
  else if (team.coach && !coachAssignmentGate(team.coach).ok) {
    launchWarnings.push(`${team.coach.person.firstName} ${team.coach.person.lastName} has no background check on file`);
  }
  if (!hasFacility) launchWarnings.push("no facility is set");
  else if (team.facility && team.facility.agreementStatus !== "EXECUTED") launchWarnings.push("the facility agreement isn't executed");
  if (!hasDayTime) launchWarnings.push("no practice day/time is set");
  const launchWarnText = launchWarnings.length
    ? `Heads up — ${launchWarnings.join("; ")}. `
    : "";

  // Team apparel orders (what to print, and the size tally for bulk ordering).
  const apparelItems = memberIds.length
    ? await prisma.apparelOrderItem.findMany({
        where: { personId: { in: memberIds } },
        include: { payment: { select: { status: true } } },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const nameById = new Map(team.members.map((m) => [m.personId, `${m.person.firstName} ${m.person.lastName}`]));
  // Size tally per garment for the printer, e.g. { SHIRT: { AM: 3, AL: 2 } }.
  const tally: Record<string, Record<string, number>> = {};
  for (const it of apparelItems) {
    (tally[it.garment] ??= {})[it.size] = (tally[it.garment]?.[it.size] ?? 0) + it.quantity;
  }
  // Each player's own apparel order (garment + size), shown inline in the roster
  // so a coach — not just an admin — can see what every player ordered, and
  // whether it's still unpaid.
  const apparelByPerson = new Map<string, { label: string; paid: boolean }[]>();
  for (const it of apparelItems) {
    if (!it.personId) continue;
    const arr = apparelByPerson.get(it.personId) ?? [];
    arr.push({ label: `${it.quantity} × ${garmentLabel(it.garment)} ${sizeLabel(it.size)}`, paid: it.payment.status === "PAID" });
    apparelByPerson.set(it.personId, arr);
  }

  // This team's practices (for the Schedule card on the team page). Only
  // PRACTICE sessions — league/championship are managed from their own pages.
  const teamPractices = await prisma.session.findMany({
    where: { type: "PRACTICE", teams: { some: { teamId: team.id } } },
    include: { facility: { select: { name: true } } },
    orderBy: { date: "asc" },
  });
  const hasDayTimeFacility = !!team.dayOfWeek && !!team.startTime && !!team.facilityId;
  const canGenerate = hasDayTimeFacility && teamPractices.length === 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/console/teams" className="btn-back">← All teams</Link>
          <h1 className="mt-1 flex items-center gap-2 text-2xl font-bold text-slate-900">
            <TeamColorDot color={team.color} size={16} />
            {team.name}
            {team.color && <span className="text-sm font-medium text-slate-400">{team.color}</span>}
          </h1>
          <p className="text-sm text-slate-500">
            {team.origin === "ACP_CLUB" ? team.clubName ?? "Outside club" : team.origin === "ACP_SQUAD" ? "4-player ACP team" : "PURE Academy"} · {team.season.name}
          </p>
          {team.origin === "ACP_SQUAD" && (
            <p className="mt-1 text-sm text-slate-600">
              Drawn from <Link href={`/console/teams/${team.parentTeamId}`} className="text-brand-700 underline">its Academy team</Link>, where fees, practices and launch emails live. Move players between A and B on the <Link href={`/console/league?season=${team.seasonId}`} className="text-brand-700 underline">League page</Link>.
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {team.isTest && <span className="badge bg-amber-100 text-amber-800">Test</span>}
          <PrintButton label="Print roster" />
          {team.published ? <StatusBadge status="PUBLISHED" /> : missing.length === 0 ? <StatusBadge status="READY" /> : <StatusBadge status="BUILDING" />}
          {admin && (
            <form method="POST" action="/api/console/teams">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="toggleTeamTest" />
              <input type="hidden" name="teamId" value={team.id} />
              <button className="btn-chip-muted">{team.isTest ? "Unmark test" : "Mark test"}</button>
            </form>
          )}
        </div>
      </div>

      <TeamSponsors teamId={team.id} ticket={ticket} />

      {ok && Number(failed) > 0 ? (
        <div className="rounded-lg border-l-4 border-amber-400 bg-amber-50 px-4 py-2 text-sm text-amber-800">
          {ok === "launched"
            ? `Launched to ${n ?? 0} famil${n === "1" ? "y" : "ies"} — but `
            : `${OK_MSG[ok] ?? "Done"} — but `}
          <strong>{failed} had no email on file, so nothing was delivered to them</strong>
          {failedNames ? `: ${failedNames}` : ""}. Add an email to those players (or their parent) in Registrations, then resend.
        </div>
      ) : ok === "launched" ? (
        <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
          Launched — combined welcome + apparel &amp; fee + waiver emailed/texted to {n ?? 0} famil{n === "1" ? "y" : "ies"}.
        </div>
      ) : ok === "reqpay" ? (
        <div className={`rounded-lg px-4 py-2 text-sm ${reqfail ? "bg-rose-50 text-rose-800" : "bg-emerald-50 text-emerald-800"}`}>
          {reqfail
            ? `Couldn't send the fee & apparel request to ${who ?? "the player"} via ${VIA_LABEL[String(via)] ?? "the chosen channel"} — no email/phone on file, or delivery failed.`
            : `Fee & apparel request sent to ${who ?? "the player"} via ${VIA_LABEL[String(via)] ?? "the chosen channel"}.${reqsim ? " (Delivery isn't configured yet, so it was simulated — check the Payments page connection status.)" : ""}`}
        </div>
      ) : ok === "realigned" ? (
        <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
          {Number(moved) > 0
            ? `Realigned ${moved} upcoming practice${moved === "1" ? "" : "s"} onto this team's day/time. Coach reminders will now fire on the right day.`
            : "Practices are already on this team's day/time — nothing to move."}
        </div>
      ) : ok === "syncCoaches" ? (
        <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
          {Number(n) > 0
            ? `Synced ${n} practice${n === "1" ? "" : "s"} to the head coach — the schedule now shows and pays them. Any practice a substitute covered was left as-is.`
            : "Practices already show the current head coach — nothing to change."}
        </div>
      ) : ok === "updateTeam" && Number(moved) > 0 ? (
        <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
          Team fields saved — and {moved} upcoming practice{moved === "1" ? "" : "s"} moved onto the new day/time.
        </div>
      ) : ok && OK_MSG[ok] ? (
        <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800">{OK_MSG[ok]}</div>
      ) : null}
      {imgok === "team" && (
        <div className="rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-800">Team photo uploaded.</div>
      )}
      {(() => { const r = RESET_STATUS(reset, resetVia); return r ? <div className={`rounded-lg px-4 py-2 text-sm ${r.tone === "ok" ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}`}>{r.text}</div> : null; })()}
      {err && (
        <div className="rounded-lg bg-rose-50 px-4 py-2 text-sm text-rose-800">
          {err === "clash" || err === "clashadd" ? <>Not scheduled — there&apos;s a clash: {clashMsg}</> : ERR_MSG[err] ?? "Something went wrong."}
          {err === "clash" && (
            <form method="POST" action="/api/console/schedule" className="mt-2">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="generate" />
              <input type="hidden" name="returnTo" value={`/console/teams/${team.id}`} />
              <input type="hidden" name="teamId" value={team.id} />
              <input type="hidden" name="force" value="1" />
              <button className="btn-secondary text-sm">Schedule all its practices anyway</button>
            </form>
          )}
        </div>
      )}
      {imgerr && (
        <div className="rounded-lg bg-rose-50 px-4 py-2 text-sm text-rose-800">{imgerr === "auth" ? "Not authorized to change this team's photo." : imgerr}</div>
      )}

      {/* Coach tools — the day-to-day actions, up top so they're never buried:
          practice notes / progress reports, a note to the whole team, and 1:1
          messages with a family. */}
      <div className="card">
        <h2 className="font-semibold text-slate-900">Coach tools</h2>
        <p className="mt-0.5 text-sm text-slate-500">Notes, homework, messages, and the practice schedule for {team.name}.</p>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <Link href={`/console/teams/${team.id}/progress`} className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-3 hover:bg-brand-100">
            <div className="text-sm font-semibold text-brand-800">Check-in, notes &amp; messages →</div>
            <div className="mt-0.5 text-xs text-slate-500">Check players in at practice, keep weekly notes &amp; feedback per player, and message the whole team — all in one place.</div>
          </Link>
          <Link href={`/console/schedule?view=calendar&team=${team.id}`} className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-3 hover:bg-brand-100">
            <div className="text-sm font-semibold text-brand-800">Practice schedule →</div>
            <div className="mt-0.5 text-xs text-slate-500">See this team&apos;s practices on the calendar, check players in, and add a make-up or extra practice.</div>
          </Link>
          <Link href={`/console/teams/${team.id}/progress#message`} className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-3 hover:bg-brand-100">
            <div className="text-sm font-semibold text-brand-800">Message the whole team →</div>
            <div className="mt-0.5 text-xs text-slate-500">Post one update (practice reminder, homework, schedule note) to every player and parent at once.</div>
          </Link>
          <Link href={`/console/team-calendar?team=${team.id}`} className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-3 hover:bg-brand-100">
            <div className="text-sm font-semibold text-brand-800">Team calendar →</div>
            <div className="mt-0.5 text-xs text-slate-500">Day / week / month / year view with who&apos;s in, out, and needs a sub — add a team event, mark a player out, or add a sub for a date.</div>
          </Link>
          <Link href="/console/inbox" className="rounded-lg border border-slate-200 px-3 py-3 hover:bg-slate-50">
            <div className="text-sm font-semibold text-slate-800">Messages (Inbox) →</div>
            <div className="mt-0.5 text-xs text-slate-500">A private, back-and-forth conversation with one parent, player, or another coach.</div>
          </Link>
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-3 py-3">
            <div className="text-sm font-semibold text-brand-800">💬 Request feedback from the team</div>
            <div className="mt-0.5 text-xs text-slate-500">Text + email every family a quick feedback link — about the coach and how it&apos;s going. Send anytime.</div>
            <div className="mt-2">
              <ConfirmSubmit
                action="/api/console/feedback"
                fields={{ ticket, op: "sendTeamFeedback", teamId: team.id, returnTo: `/console/teams/${team.id}` }}
                confirm={`Text + email all ${team.members.length} famil${team.members.length === 1 ? "y" : "ies"} on ${team.name} a feedback request now?`}
                label="Send feedback request"
                className="btn-primary text-xs"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Add a trial player — try-before-you-pay. Creates their account, sends a
          waiver link, and puts them on this team to try a class; no fee is
          charged until an admin converts them. */}
      <details className="card" open={ok === "trialadded" || (typeof err === "string" && err.startsWith("trial"))}>
        <summary className="cursor-pointer font-semibold text-slate-900">Add a trial player (try a class — no charge)</summary>
        <p className="mt-1 text-sm text-slate-500">
          Sets up their account, texts/emails a waiver to complete, and adds them to {team.name} to try a class. No season fee is charged — convert them later from their registration if they continue.
        </p>
        {ok === "trialadded" && !nomsg && <p className="mt-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">Trial player added — waiver{via ? ` sent by ${decodeURIComponent(via)}` : " sent"}{acct ? ", plus an account set-up link" : ""}. Their emergency contact, date of birth, email and mobile are collected on the waiver.</p>}
        {ok === "trialadded" && nomsg && <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Trial player added, but we couldn&apos;t send the waiver — {whyMsg ? decodeURIComponent(whyMsg) : "no email or phone was on file"}. Add a contact on their registration and use the waiver card there to resend.</p>}
        {err === "trialname" && <p className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Enter a first and last name.</p>}
        {err === "trialcontact" && <p className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Enter an email or phone so we can send their account + waiver.</p>}
        {err === "trialfailed" && <p className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Couldn&apos;t add the trial player{whyMsg ? ` — ${decodeURIComponent(whyMsg)}` : ""}. Nothing was saved; please try again.</p>}
        <form method="POST" action="/api/console/registrations" className="mt-3 grid gap-3 sm:grid-cols-2">
          <input type="hidden" name="ticket" value={ticket} />
          <input type="hidden" name="op" value="addTrial" />
          <input type="hidden" name="teamId" value={team.id} />
          <input type="hidden" name="returnTo" value={`/console/teams/${team.id}`} />
          <div><label className="label">First name</label><input name="firstName" required className="input" /></div>
          <div><label className="label">Last name</label><input name="lastName" required className="input" /></div>
          <div><label className="label">Email</label><input name="email" type="email" className="input" /></div>
          <div><label className="label">Phone</label><input name="phone" type="tel" className="input" /></div>
          <div className="sm:col-span-2 flex justify-end"><button className="btn-primary text-sm">Add trial player</button></div>
        </form>
      </details>

      {/* Team photos — a shared gallery the whole team can add to. Coaches and
          admins here can also remove any item. */}
      <TeamPhotos
        teamId={team.id}
        ticket={ticket}
        returnTo={`/console/teams/${team.id}`}
        photos={teamPhotos}
        canPost={true}
        canModerate={true}
        personId={viewer?.personId ?? null}
        notice={tp === "added" ? "added" : tp === "deleted" ? "deleted" : undefined}
      />

      {/* Text-reminder reachability — automated reminders text every player (or
          their guardian) who has a phone on file. This surfaces anyone with NO
          number, so a silent gap is visible instead of a mystery. */}
      {(() => {
        const rows = team.members
          .filter((m) => m.roleOnTeam !== "COACH")
          .map((m) => {
            const p = m.person;
            const g = p.guardian;
            const phone = p.phone || g?.phone || null;
            return { id: m.personId, name: `${p.firstName} ${p.lastName}`, hasPhone: !!phone, where: p.phone ? "own number" : g?.phone ? "guardian's number" : null };
          });
        if (rows.length === 0) return null;
        const reachableCount = rows.filter((r) => r.hasPhone).length;
        const missing = rows.filter((r) => !r.hasPhone);
        return (
          <div className="card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold text-slate-900">Text-reminder reachability</h2>
              <span className={`text-sm font-medium ${reachableCount === rows.length ? "text-emerald-700" : "text-amber-700"}`}>
                {reachableCount} of {rows.length} have a phone for texts
              </span>
            </div>
            <p className="mt-0.5 text-sm text-slate-500">
              Automated practice reminders text every player (or a guardian) with a phone number on file.
              {missing.length === 0 ? " Everyone on this roster has one." : " Anyone below is missing a number — add one on their profile so they get texts."}
            </p>
            {missing.length > 0 && (
              <ul className="mt-3 divide-y divide-slate-100 text-sm">
                {missing.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="font-medium text-slate-800">{r.name}</span>
                    <span className="inline-flex items-center gap-1.5 text-xs text-amber-700"><span aria-hidden>⚠</span> No phone number on file</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })()}

      {/* LAUNCH — the deliberate go-live. Assigning players messages no one;
          families hear from us only when an admin sends from here. Admin only. */}
      {admin && (<>
      <div className="card border-l-4 border-brand-500">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-slate-900">Launch this team</h2>
          {team.launchedAt ? (
            <span className="badge bg-emerald-100 text-emerald-800">✓ Launched {formatStamp(team.launchedAt)}</span>
          ) : readyToLaunch ? (
            <span className="badge bg-indigo-100 text-indigo-800">Ready to launch</span>
          ) : (
            <span className="badge bg-amber-100 text-amber-800">Building — finish setup first</span>
          )}
        </div>
        <p className="mt-1 text-sm text-slate-500">
          Assigning players never messages anyone. When the team is set, launch it — <strong>one combined email per player</strong>{" "}
          (to their family) with the welcome, apparel + that player&apos;s season-fee payment, and the waiver, all together. You control who and when.
        </p>

        <div className="mt-3 flex flex-wrap gap-2">
          <ReadyChip ok={hasCoach} label="Coach" />
          <ReadyChip ok={hasFacility} label="Facility" />
          <ReadyChip ok={hasDayTime} label="Day / time" />
          <ReadyChip ok={team.members.length > 0} label={`Roster ${roster.effective}`} />
        </div>

        {/* One-click launch — the combined email. Re-runnable: once launched the
            button becomes "Re-launch team" (re-sends to every family). */}
        <div className="mt-4 rounded-lg border border-brand-200 bg-brand-50/50 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-slate-900">
                {team.launchedAt ? "Re-launch team — resend everything" : "Launch team — send everything"}
              </div>
              <p className="mt-0.5 text-xs text-slate-500">
                One combined email per player (to their family): welcome + pick apparel &amp; pay their season fee + complete the waiver.
                {team.launchedAt ? " Re-launching sends it again to everyone — a safe reminder." : ""}
              </p>
            </div>
            {team.members.length === 0 ? (
              <span className="text-xs text-slate-400">Add players first.</span>
            ) : (
              <ConfirmSubmit
                action="/api/console/teams"
                fields={{ ticket, op: "launchTeam", teamId: team.id }}
                confirm={`${launchWarnText}${team.launchedAt ? "Re-launch" : "Launch"} "${team.name}"? Sends one combined email (welcome + apparel & fee + waiver) to every player's family${team.launchedAt ? " again" : ""}.`}
                confirmLabel={launchWarnings.length ? (team.launchedAt ? "Re-launch anyway" : "Launch anyway") : (team.launchedAt ? "Re-launch team" : "Launch team")}
                danger={launchWarnings.length > 0}
                label={team.launchedAt ? "Re-launch team" : "Launch team"}
                className="btn-primary text-sm"
              />
            )}
          </div>
        </div>

        <p className="mt-4 text-xs font-medium uppercase tracking-wide text-slate-400">Or send individually (backup)</p>
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">1 · Welcome</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">Placement email: team, coach, location, day &amp; time.</p>
            <div className="mt-auto">
              {team.members.length === 0 ? (
                <span className="text-xs text-slate-400">No players yet.</span>
              ) : (
                <ConfirmSubmit
                  action="/api/console/teams"
                  fields={{ ticket, op: "sendTeamWelcome", teamId: team.id }}
                  confirm={`Send the welcome / placement email to all ${team.members.length} player${team.members.length > 1 ? "s" : ""} on "${team.name}"?`}
                  label="Send welcome"
                  className="btn-secondary w-full text-sm"
                />
              )}
            </div>
          </div>
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">2 · Season fee + apparel</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">{feesToRequest === 0 ? "✓ All players billed." : `${feesToRequest} not yet billed.`}</p>
            <div className="mt-auto">
              {team.members.length === 0 ? (
                <span className="text-xs text-slate-400">No players yet.</span>
              ) : feesToRequest > 0 ? (
                <ConfirmSubmit
                  action="/api/console/teams"
                  fields={{ ticket, op: "requestSeasonFees", teamId: team.id }}
                  confirm={`Email the season fee + apparel request to ${feesToRequest} player${feesToRequest > 1 ? "s" : ""}? They'll pick their apparel on the pay page.`}
                  label={`Request fee + apparel (${feesToRequest})`}
                  className="btn-secondary w-full text-sm"
                />
              ) : (
                <ConfirmSubmit
                  action="/api/console/registrations"
                  fields={{ ticket, op: "resendAllFees", teamId: team.id }}
                  confirm={`Resend the season fee + apparel request to everyone on "${team.name}" who hasn't paid?`}
                  label="Resend fee + apparel"
                  className="btn-secondary w-full text-sm"
                />
              )}
            </div>
          </div>
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">3 · Waiver</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">{waiversNeeded === 0 ? "✓ All players signed." : `${waiversNeeded} not signed.`}</p>
            <div className="mt-auto">
              {team.members.length === 0 ? (
                <span className="text-xs text-slate-400">No players yet.</span>
              ) : waiversNeeded > 0 ? (
                <ConfirmSubmit
                  action="/api/console/teams"
                  fields={{ ticket, op: "sendTeamWaivers", teamId: team.id }}
                  confirm={`Send a waiver request to ${waiversNeeded} player${waiversNeeded > 1 ? "s" : ""} who haven't signed yet?`}
                  label={`Send waiver (${waiversNeeded})`}
                  className="btn-secondary w-full text-sm"
                />
              ) : (
                <ConfirmSubmit
                  action="/api/console/teams"
                  fields={{ ticket, op: "sendTeamWaivers", teamId: team.id, all: "1" }}
                  confirm={`Resend the waiver to everyone on "${team.name}"?`}
                  label="Resend waiver"
                  className="btn-secondary w-full text-sm"
                />
              )}
            </div>
          </div>
        </div>
        <p className="mt-3 text-xs text-slate-400">Publishing the team to families is in the Publication panel below.</p>
      </div>

      {/* Team apparel — what each player ordered + a size tally for the printer. */}
      <div className="card">
        <h2 className="font-semibold text-slate-900">Team apparel</h2>
        {apparelItems.length === 0 ? (
          <p className="mt-1 text-sm text-slate-400">No apparel orders yet — they come in with each player&apos;s season-fee payment.</p>
        ) : (
          <div className="mt-3 space-y-4">
            {/* Size tally for bulk ordering */}
            <div className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Order tally</div>
              <div className="mt-1 space-y-0.5 text-sm text-slate-700">
                {Object.entries(tally).map(([g, sizes]) => (
                  <div key={g}>
                    <span className="font-medium">{garmentLabel(g)}:</span>{" "}
                    {Object.entries(sizes).map(([s, n], i) => (
                      <span key={s}>{i > 0 ? ", " : ""}{sizeLabel(s)} ×{n}</span>
                    ))}
                  </div>
                ))}
              </div>
            </div>
            {/* Per-player breakdown */}
            <ul className="divide-y divide-slate-100 text-sm">
              {apparelItems.map((it) => (
                <li key={it.id} className="flex items-center justify-between gap-3 py-1.5">
                  <span className="text-slate-700">
                    <span className="font-medium text-slate-800">{nameById.get(it.personId ?? "") ?? "—"}</span>
                    <span className="text-slate-400"> · </span>
                    {it.quantity} × {garmentLabel(it.garment)} {sizeLabel(it.size)}
                  </span>
                  {it.payment.status !== "PAID" && (
                    <span className="badge bg-amber-100 text-amber-800">{it.payment.status === "PENDING" ? "pending" : "unpaid"}</span>
                  )}
                </li>
              ))}
            </ul>
            <p className="text-xs text-slate-400">Full order export: Reports → Apparel orders.</p>
          </div>
        )}
      </div>

      {/* Practices & schedule — see this team's sessions and add/remove one right
          here, without hunting through the Schedule page. */}
      <div className="card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-slate-900">Practices &amp; schedule</h2>
            <p className="mt-0.5 text-sm text-slate-500">
              {hasDayTimeFacility
                ? <>Meets {team.dayOfWeek} at {formatTime12(team.startTime)} · {team.facility?.name ?? "facility"}.</>
                : "Set this team's day, time, and facility in Team fields below, then generate the season."}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {teamPractices.length > 0 && hasDayTime && (
              <ConfirmSubmit
                action="/api/console/teams"
                fields={{ ticket, op: "realignPractices", teamId: team.id }}
                confirm={`Move this team's upcoming practices onto ${team.dayOfWeek} ${formatTime12(team.startTime)}? Use this if the day/time was changed but old practices are still on the wrong day.`}
                label="Realign to day/time"
                className="btn-secondary text-sm"
              />
            )}
            <Link href={`/console/schedule?view=calendar&team=${team.id}`} className="btn-secondary text-sm">Open full calendar →</Link>
          </div>
        </div>

        {/* Generate the whole season's practices in one click (when none yet). */}
        {canGenerate && (
          <div className="mt-3 rounded-lg border border-brand-200 bg-brand-50/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-slate-700">No practices yet. Generate the season&apos;s weekly practices from this team&apos;s day &amp; time.</p>
              <ConfirmSubmit
                action="/api/console/schedule"
                fields={{ ticket, op: "generate", teamId: team.id, returnTo: `/console/teams/${team.id}` }}
                confirm={`Generate the season's practices for "${team.name}" (${team.dayOfWeek} ${formatTime12(team.startTime)})? Skips blackout weeks.`}
                label="Generate practices"
                className="btn-primary text-sm"
              />
            </div>
          </div>
        )}

        {/* The list of this team's practices — open one to reschedule/relocate, or
            delete it right here. */}
        {teamPractices.length > 0 ? (
          <ul className="mt-3 divide-y divide-slate-100">
            {teamPractices.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <div className="text-slate-700">
                  <span className="font-medium text-slate-800">{formatDate(s.date)}</span>
                  <span className="text-slate-400"> · </span>
                  {formatTimeRange12(s.startTime, s.endTime)}
                  <span className="text-slate-400"> · </span>
                  {s.facility?.name ?? "no facility"}
                  {s.status !== "SCHEDULED" && <span className="ml-2 badge bg-slate-100 text-slate-600 lowercase">{s.status.toLowerCase()}</span>}
                </div>
                <div className="flex items-center gap-3">
                  <Link href={`/console/schedule/${s.id}`} className="btn-link text-xs">open / reschedule →</Link>
                  <ConfirmSubmit
                    action="/api/console/schedule"
                    fields={{ ticket, op: "deleteSession", sessionId: s.id, returnTo: `/console/teams/${team.id}` }}
                    confirm={`Delete the ${formatDate(s.date)} practice for "${team.name}"? The team is not notified. To call it off with a notice, open it and use Cancel instead.`}
                    label="delete"
                    className="btn-chip-danger"
                    danger
                  />
                </div>
              </li>
            ))}
          </ul>
        ) : !canGenerate ? (
          <p className="mt-3 text-sm text-slate-400">No practices scheduled yet.</p>
        ) : null}

        {/* Add a single practice (make-up or extra) right on the team page. */}
        <div className="mt-3 border-t border-slate-100 pt-3">
          <AddPracticeForm
            ticket={ticket}
            teams={[{ id: team.id, name: team.name, facilityId: team.facilityId }]}
            facilities={facilities.map((f) => ({ id: f.id, name: f.name }))}
            facilitySlots={slotsByFacility}
            returnTo={`/console/teams/${team.id}`}
          />
        </div>
      </div>

      </>)}

      {/* Team identity — photo + motto. Available to admins AND the team's coach. */}
      <div className="card">
        <h2 className="font-semibold text-slate-900">Team identity</h2>
        <p className="mb-3 mt-0.5 text-sm text-slate-500">
          The team name, photo, and motto show on the public team page. You can take a team photo right from your phone.
        </p>
        <TeamPhotoUploadForm ticket={ticket} teamId={team.id} currentUrl={team.photoUrl} />
        <form method="POST" action="/api/console/team-motto" className="mt-4 border-t border-slate-100 pt-4">
          <input type="hidden" name="ticket" value={ticket} />
          <input type="hidden" name="teamId" value={team.id} />
          <label className="label" htmlFor="motto">Team motto</label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="motto"
              name="motto"
              maxLength={120}
              defaultValue={team.motto ?? ""}
              placeholder="e.g. Dink responsibly."
              className="input max-w-md"
            />
            <button className="btn-secondary text-sm">Save motto</button>
          </div>
          <p className="mt-1 text-xs text-slate-400">A short tagline shown under the team name. Leave blank to remove it.</p>
        </form>
      </div>

      {/* Admins get the 3-column split (roster + team settings). A coach has no
          settings column, so the roster would sit alone in a third of the width;
          give it a comfortable full reading column instead (F-16). */}
      <div className={admin ? "grid gap-6 lg:grid-cols-3" : "max-w-2xl"}>
        {/* Roster */}
        <div className={admin ? "lg:col-span-1 space-y-4" : "space-y-4"}>
          <div className="card">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="font-semibold text-slate-900">Roster</h2>
              <span className={`text-sm ${roster.overCap ? "font-semibold text-amber-700" : "text-slate-500"}`}>
                {roster.effective}/{TEAM_CAP}{team.coachPlays ? " (coach plays)" : ""}{roster.overCap ? " · over cap" : ""}
              </span>
            </div>
            {roster.overCap && (
              <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                This team is over the target of {TEAM_CAP} (admin max {TEAM_MAX}). Move a player to another team to get back to {TEAM_CAP}.
              </p>
            )}
            {team.members.length > 0 && (
              <Link href={`/console/teams/${team.id}/progress`} className="mb-3 inline-flex items-center gap-1 rounded-md bg-brand-50 px-3 py-1.5 text-xs font-semibold text-brand-700 ring-1 ring-inset ring-brand-100 hover:bg-brand-100">
                Progress reports →
              </Link>
            )}
            <div className="mb-3 h-2 overflow-hidden rounded-full bg-slate-100">
              <div className={`h-full ${team.members.length > 0 ? "bg-emerald-500" : "bg-slate-300"}`}
                style={{ width: `${Math.min(100, (roster.effective / TEAM_CAP) * 100)}%` }} />
            </div>
            {team.members.length === 0 ? (
              <p className="text-sm text-slate-400">
                No players yet.{" "}
                {admin ? (
                  <>Assign from the <Link href="/console/pools" className="text-brand-600 hover:underline">pool board</Link>.</>
                ) : (
                  <>An admin assigns players to this team.</>
                )}
              </p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {team.members.map((m) => (
                  <li key={m.id} className="py-3">
                    {/* Player identity + status — full width, easy to scan. */}
                    <Link href={admin ? profileHref(m.personId) : `/console/teams/${team.id}/progress/${m.personId}`} className="text-sm font-semibold text-slate-900 hover:text-brand-700 hover:underline">
                      {m.person.firstName} {m.person.lastName}
                    </Link>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                      <span>
                        {m.person.duprRating
                          ? <>DUPR {m.person.duprRating} {m.person.duprVerified
                              ? <span className="font-medium text-emerald-600">✓ verified</span>
                              : <span className="text-amber-600">self-reported</span>}</>
                          : "no rating"}
                      </span>
                      {feeBadge(m.personId)}
                      {!hasFamilyEmail(m.person) && <span className="text-amber-600">⚠ no email</span>}
                      {!m.person.waiverSignedAt && <span className="text-amber-600">⚠ no waiver</span>}
                    </div>
                    {/* Apparel this player ordered — visible to coaches too. */}
                    {(apparelByPerson.get(m.personId)?.length ?? 0) > 0 ? (
                      <div className="mt-0.5 text-xs text-slate-500">
                        👕 {apparelByPerson.get(m.personId)!.map((a, i) => (
                          <span key={i}>{i > 0 ? ", " : ""}{a.label}{!a.paid ? <span className="text-amber-600"> (unpaid)</span> : ""}</span>
                        ))}
                      </div>
                    ) : (
                      <div className="mt-0.5 text-xs text-slate-300">No apparel ordered</div>
                    )}

                    {/* Actions — clear buttons. Simple actions on one row; the two
                        that open a panel sit below so they never crowd the row. */}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Link href={`/console/teams/${team.id}/progress/${m.personId}`} className="btn-chip-brand">Notes</Link>
                      {admin && (
                        <TextResetLinkButton personId={m.personId} ticket={ticket} returnTo={`/console/teams/${team.id}`} label="Reset link" />
                      )}
                      {admin && (
                        <ConfirmSubmit
                          action="/api/console/teams"
                          fields={{ ticket, op: "removePlayer", teamId: team.id, personId: m.personId }}
                          confirm={`Remove ${m.person.firstName} ${m.person.lastName} from this team? They go back to the pool (no email is sent to the family).`}
                          label="Remove"
                          className="btn-chip-danger"
                        />
                      )}
                    </div>
                    <div className="mt-1.5 space-y-1.5">
                      <details className="text-xs">
                        <summary className="btn-chip-brand inline-flex w-fit list-none cursor-pointer [&::-webkit-details-marker]:hidden">📷 Photo</summary>
                        <div className="mt-1.5">
                          {/* Coach or admin can snap/upload a photo for this player. */}
                          <ImageUploadForm
                            ticket={ticket}
                            personId={m.personId}
                            returnTo={`/console/teams/${team.id}`}
                            currentUrl={m.person.imageUrl}
                            name={`${m.person.firstName} ${m.person.lastName}`}
                            capture
                            compact
                            label="Save"
                          />
                        </div>
                      </details>
                      {/* DUPR rating — coach or admin only (players can't set their own). */}
                      <details className="text-xs">
                        <summary className="btn-chip-brand inline-flex w-fit list-none cursor-pointer [&::-webkit-details-marker]:hidden">🏓 DUPR</summary>
                        <div className="mt-1.5 rounded-lg border border-slate-200 bg-slate-50 p-2">
                          <form method="POST" action="/api/console/player-dupr" className="flex flex-wrap items-end gap-1.5">
                            <input type="hidden" name="ticket" value={ticket} />
                            <input type="hidden" name="teamId" value={team.id} />
                            <input type="hidden" name="personId" value={m.personId} />
                            <label className="block">
                              <span className="mb-0.5 block text-[11px] font-medium text-slate-500">Rating</span>
                              <input name="duprRating" type="number" step="0.001" min="2" max="8" inputMode="decimal" defaultValue={m.person.duprRating ?? ""} placeholder="e.g. 3.75" className="input w-24 py-1 text-xs" />
                            </label>
                            <label className="block">
                              <span className="mb-0.5 block text-[11px] font-medium text-slate-500">DUPR ID <span className="font-normal text-slate-400">(opt)</span></span>
                              <input name="duprId" defaultValue={m.person.duprId ?? ""} placeholder="profile id" className="input w-28 py-1 text-xs" />
                            </label>
                            <button className="btn-secondary py-1 text-xs">Save</button>
                          </form>
                        </div>
                      </details>
                      {admin && (
                        <details className="text-xs">
                          <summary className="btn-chip-brand inline-flex w-fit list-none cursor-pointer [&::-webkit-details-marker]:hidden">💳 Request payment</summary>
                          {/* One tap to send this player their season-fee + apparel
                              pay link. The poster picks the channel; the button they
                              click IS the choice (email / text / both). */}
                          <div className="mt-1.5 rounded-lg border border-slate-200 bg-slate-50 p-2">
                            <form method="POST" action="/api/console/registrations" className="flex flex-wrap items-center gap-1.5">
                              <input type="hidden" name="ticket" value={ticket} />
                              <input type="hidden" name="op" value="requestPayment" />
                              <input type="hidden" name="personId" value={m.personId} />
                              <input type="hidden" name="teamId" value={team.id} />
                              <input type="hidden" name="seasonId" value={team.seasonId} />
                              <input type="hidden" name="returnTo" value={`/console/teams/${team.id}`} />
                              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Send by</span>
                              <button name="channel" value="email" className="btn-chip-brand">Email</button>
                              <button name="channel" value="text" className="btn-chip-brand">Text</button>
                              <button name="channel" value="both" className="btn-chip-brand">Both</button>
                            </form>
                            <p className="mt-1 text-[11px] text-slate-400">Sends the season fee &amp; apparel pay link.</p>
                          </div>
                        </details>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {admin && <AddPlayerToTeam ticket={ticket} teamId={team.id} candidates={candidates} atCap={roster.atMax} overCap={roster.overCap} />}

            {/* Waitlist — people waiting for a spot (kept off the roster). Place
                one on the team when a spot opens, or remove them. */}
            {admin && (waitlist.length > 0 || roster.atMax) && (
              <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50/50 p-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-amber-800">Waitlist {waitlist.length > 0 ? `(${waitlist.length})` : ""}</h3>
                  {roster.atMax && <span className="text-[11px] font-medium uppercase tracking-wide text-amber-600">team is full</span>}
                </div>
                {waitlist.length === 0 ? (
                  <p className="mt-1 text-xs text-slate-500">No one waiting. When the team is full, use “+ Add players” below to add someone to the waitlist.</p>
                ) : (
                  <ul className="mt-2 space-y-2">
                    {waitlist.map((w, i) => (
                      <li key={w.personId} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2 text-sm">
                        <div className="min-w-0">
                          <span className="mr-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-amber-100 text-[11px] font-semibold text-amber-700">{i + 1}</span>
                          <span className="font-medium text-slate-800">{w.name}</span>
                          {w.offered && (
                            <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                              Offered{w.offerExpiresAt ? ` · expires ${formatStamp(w.offerExpiresAt)}` : ""}
                            </span>
                          )}
                          {w.contact && <div className="ml-7 text-xs text-slate-500">{w.contact}</div>}
                          {w.note && <div className="ml-7 text-xs italic text-slate-400">“{w.note}”</div>}
                        </div>
                        <div className="flex items-center gap-2">
                          <ConfirmSubmit
                            action="/api/console/teams"
                            fields={{ ticket, op: "waitlistPromote", teamId: team.id, personId: w.personId, ...(roster.atMax ? { force: "1" } : {}) }}
                            confirm={roster.atMax
                              ? `${w.name}: the team is already at the max of ${TEAM_MAX}. Place them anyway and override the cap?`
                              : `Place ${w.name} on ${team.name}? They'll be added to the roster and the family gets the welcome email.`}
                            label="Place on team"
                            className="btn-chip-brand"
                          />
                          <ConfirmSubmit
                            action="/api/console/teams"
                            fields={{ ticket, op: "waitlistRemove", teamId: team.id, personId: w.personId }}
                            confirm={`Remove ${w.name} from the waitlist?`}
                            label="Remove"
                            className="btn-chip-danger"
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {/* Publish gate + payment tools — admin only */}
          {admin && (<>
          <div className="card">
            <h2 className="mb-2 font-semibold text-slate-900">Publication</h2>
            {team.published ? (
              <>
                <p className="text-sm text-emerald-700">Published to families{team.publishedAt ? ` on ${formatStamp(team.publishedAt)}` : ""}.</p>
                <form method="POST" action="/api/console/teams" className="mt-3">
                  <input type="hidden" name="ticket" value={ticket} />
                  <input type="hidden" name="op" value="unpublishTeam" />
                  <input type="hidden" name="teamId" value={team.id} />
                  <button className="btn-ghost text-sm">Unpublish</button>
                </form>
              </>
            ) : (
              <div>
                {publish.ok ? (
                  <p className="mb-3 text-sm text-slate-600">Ready to publish. Families will see the team, coach, location, day, and time.</p>
                ) : (
                  <p className="mb-3 rounded-lg border-l-4 border-amber-400 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                    Heads up — {publish.reason} You can publish anyway.
                  </p>
                )}
                <ConfirmSubmit
                  action="/api/console/teams"
                  fields={{ ticket, op: "publishTeam", teamId: team.id }}
                  confirm={
                    publish.ok
                      ? `Publish "${team.name}" to families? It becomes visible to players and parents.`
                      : `Heads up — ${publish.reason} Publish "${team.name}" to families anyway?`
                  }
                  confirmLabel="Publish anyway"
                  danger={!publish.ok}
                  label="Publish to families"
                  className="btn-primary text-sm"
                />
              </div>
            )}
          </div>

          {/* Payment utilities only — the SEND actions (welcome, season fee +
              apparel, waiver, and Send all) live in the unified panel at the top
              of the page, matching the registration layout. This keeps just the
              admin extras: a blanket unpaid-reminder resend and no-charge pay-page
              previews. */}
          {team.members.length > 0 && (
            <div className="card">
              <h2 className="mb-2 font-semibold text-slate-900">Payments — reminders &amp; previews</h2>
              <p className="mb-2 text-xs text-slate-400">Send fee, waiver, and welcome from the panel at the top of this page.</p>
              <form method="POST" action="/api/console/registrations">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="resendAllFees" />
                <input type="hidden" name="teamId" value={team.id} />
                <button className="btn-chip-brand">Resend reminders to unpaid players</button>
              </form>
              {feePayments.length > 0 && (
                <div className="mt-3 border-t border-slate-100 pt-3">
                  <p className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-400">Preview / test pay page</p>
                  <ul className="space-y-1">
                    {feePayments.map((fp) => (
                      <li key={fp.id} className="flex items-center justify-between gap-2 text-sm">
                        <span className="text-slate-600">
                          {nameById.get(fp.partyId ?? "") ?? "Player"}
                          {(() => {
                            const d = feeStateDisplay(feeStateOf(fp));
                            const c = d.tone === "emerald" ? "text-emerald-600" : d.tone === "amber" ? "text-amber-600" : "text-slate-400";
                            return <span className={`ml-1 text-xs ${c}`}>{d.check ? "✓ " : ""}{d.label}</span>;
                          })()}
                        </span>
                        <a href={`/pay/${fp.id}?test=1`} target="_blank" rel="noreferrer" className="btn-link text-xs">Open pay page ↗</a>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-1 text-xs text-slate-400">Opens as admin test mode — no real charge.</p>
                </div>
              )}
            </div>
          )}
          </>)}
        </div>

        {/* Team fields, coaching staff, danger zone — admin only */}
        {admin && (
        <div className="lg:col-span-2">
          <form method="POST" action="/api/console/teams" className="card space-y-4">
            <input type="hidden" name="ticket" value={ticket} />
            <input type="hidden" name="op" value="updateTeam" />
            <input type="hidden" name="teamId" value={team.id} />
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-slate-900">Team fields</h2>
              {missing.length > 0 && <span className="text-xs text-amber-600">Missing: {missing.join(", ")}</span>}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Team name" name="name" defaultValue={team.name} />
              <Select label="Division" name="divisionId" defaultValue={team.divisionId ?? ""}
                options={[{ value: "", label: "—" }, ...team.season.divisions.map((d) => ({ value: d.id, label: d.name }))]} />
              <Field label="Level band" name="levelBand" defaultValue={team.levelBand ?? ""} placeholder="e.g. 4.0–4.5" />
              <Field label="Market" name="market" defaultValue={team.market ?? ""} />
              <Select label="Gender" name="gender" defaultValue={team.gender ?? ""}
                options={[{ value: "", label: "— coed / unspecified —" }, { value: "MALE", label: "Boys / Men's" }, { value: "FEMALE", label: "Girls / Women's" }, { value: "COED", label: "Coed" }]} />

              <div>
                <label className="label" htmlFor="color">Team color</label>
                <select id="color" name="color" defaultValue={team.color ?? ""} className="input">
                  <option value="">— none —</option>
                  {TEAM_COLOR_PALETTE.map((c) => {
                    const taken = usedColorSet.has(c.toLowerCase()) && c.toLowerCase() !== (team.color ?? "").toLowerCase();
                    return (
                      <option key={c} value={c} disabled={taken}>
                        {c}{taken ? " — taken in division" : ""}
                      </option>
                    );
                  })}
                </select>
                <p className="mt-1 text-xs text-slate-400">Every team in a gender+level group{team.divisionCode ? ` (${team.divisionCode})` : ""} needs a distinct color.</p>
              </div>

              <div>
                <label className="label" htmlFor="coachId">Coach {team.origin === "ACP_CLUB" && <span className="text-xs text-slate-400">(optional for outside teams)</span>}</label>
                <select id="coachId" name="coachId" defaultValue={team.coachId ?? ""} className="input">
                  <option value="">—</option>
                  {coaches.map((c) => {
                    const gate = coachAssignmentGate(c);
                    return (
                      <option key={c.id} value={c.id}>
                        {c.person.firstName} {c.person.lastName}{!gate.ok ? " (not cleared)" : ""}
                      </option>
                    );
                  })}
                </select>
              </div>

              <TeamScheduleFields
                facilities={facilities.map((f) => ({ id: f.id, name: f.name }))}
                slotsByFacility={slotsByFacility}
                initialFacilityId={team.facilityId ?? ""}
                initialDay={team.dayOfWeek ?? ""}
                initialStart={team.startTime ?? ""}
              />
            </div>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" name="coachPlays" defaultChecked={team.coachPlays} />
              Coach plays on this team (fills a roster slot; no second coach assigned)
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-500">
              <input type="checkbox" name="force" value="1" />
              Allow this coach to overlap another team&apos;s day/time
            </label>

            <div className="flex justify-end">
              <button className="btn-primary">Save team</button>
            </div>
          </form>

          {/* Coaching staff — head coach + additional/assistant coaches. */}
          <div className="card mt-4 space-y-3">
            <div>
              <h2 className="font-semibold text-slate-900">Coaching staff</h2>
              <p className="text-sm text-slate-500">
                The head coach is set above. Add a 2nd/3rd or assistant coach here — a coach may hold multiple teams
                as long as the day/times don&apos;t overlap.
              </p>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-sm ring-1 ring-slate-100">
                <span className="text-slate-700">
                  {team.coach ? `${team.coach.person.firstName} ${team.coach.person.lastName}` : "No head coach set"}
                </span>
                <span className="badge bg-brand-100 text-brand-800">Head</span>
              </div>
              {team.assistantCoaches.map((tc) => (
                <div key={tc.id} className="flex items-center justify-between rounded-lg px-3 py-2 text-sm ring-1 ring-slate-100">
                  <Link href={`/console/coaches/${tc.coach.person.id}`} className="text-slate-700 hover:text-brand-700 hover:underline">{tc.coach.person.firstName} {tc.coach.person.lastName}</Link>
                  <span className="flex items-center gap-2">
                    <span className="badge bg-slate-100 text-slate-600 capitalize">{tc.role.toLowerCase()}</span>
                    <form method="POST" action="/api/console/teams">
                      <input type="hidden" name="ticket" value={ticket} />
                      <input type="hidden" name="op" value="removeTeamCoach" />
                      <input type="hidden" name="teamId" value={team.id} />
                      <input type="hidden" name="coachId" value={tc.coachId} />
                      <button className="btn-chip-danger">Remove</button>
                    </form>
                  </span>
                </div>
              ))}
            </div>

            {team.coach && (
              <form method="POST" action="/api/console/teams" className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="syncPracticeCoaches" />
                <input type="hidden" name="teamId" value={team.id} />
                <p className="mb-2 text-[11px] text-slate-600">
                  Changed the head coach but the practices still show the old one? Set every practice&apos;s coach to
                  <strong> {team.coach.person.firstName} {team.coach.person.lastName}</strong> (the current head coach). Any
                  practice a substitute covered is left as-is.
                </p>
                <button className="btn-secondary py-1 text-xs">Sync practices to head coach</button>
              </form>
            )}

            <form method="POST" action="/api/console/teams" className="grid gap-2 sm:grid-cols-6 sm:items-end">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="addTeamCoach" />
              <input type="hidden" name="teamId" value={team.id} />
              <div className="sm:col-span-3">
                <label className="label">Add coach</label>
                <select name="coachId" className="input" required>
                  <option value="">—</option>
                  {coaches
                    .filter((c) => c.id !== team.coachId && !team.assistantCoaches.some((tc) => tc.coachId === c.id))
                    .map((c) => {
                      const gate = coachAssignmentGate(c);
                      return (
                        <option key={c.id} value={c.id}>
                          {c.person.firstName} {c.person.lastName}{!gate.ok ? " (not cleared)" : ""}
                        </option>
                      );
                    })}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="label">Role</label>
                <select name="role" className="input">
                  <option value="ASSISTANT">Assistant</option>
                  <option value="ADDITIONAL">Additional coach</option>
                </select>
              </div>
              <div className="sm:col-span-1">
                <button className="btn-secondary w-full">Add</button>
              </div>
              <label className="sm:col-span-6 flex items-center gap-2 text-xs text-slate-500">
                <input type="checkbox" name="force" value="1" />
                Add even if it overlaps another team&apos;s day/time
              </label>
            </form>
          </div>

          {/* Refund each member a fixed amount — e.g. crediting back cancelled
              practices. Preview first (no money moves), then confirm. ADMIN only. */}
          {canRefund && (
            <div className="card mt-4 space-y-3">
              <div>
                <h2 className="font-semibold text-slate-900">Refund each member</h2>
                <p className="text-sm text-slate-500">
                  Issue the same refund to every player on this team — e.g. crediting back cancelled practices. The money
                  goes back to the card that paid each season fee. You&apos;ll see a preview before anything is refunded.
                </p>
              </div>

              {rfdone && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
                  Refunded <strong>{rfdid}</strong> member{rfdid === "1" ? "" : "s"} ({formatCents(Number(rfcents ?? 0))}){Number(rfskip ?? 0) > 0 ? ` · ${rfskip} skipped` : ""}{Number(rffail ?? 0) > 0 ? ` · ${rffail} failed` : ""}. Refunds go back to the original card and take a few days to appear.
                </div>
              )}
              {rferr && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800">
                  Couldn&apos;t run the refund: {rferr === "auth" ? "you don't have permission." : rferr === "amount" ? "enter a dollar amount." : rferr}
                </div>
              )}

              {!refundPreview ? (
                <form method="GET" className="grid gap-2 sm:grid-cols-6 sm:items-end">
                  <div className="sm:col-span-2">
                    <label className="label">Amount per member ($)</label>
                    <input name="rfplan" type="number" step="0.01" min="0" placeholder="123.75" className="input" required />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="label">Reason (shown on the refund)</label>
                    <input name="rfreason" placeholder="Refund for 3 cancelled practices" className="input" />
                  </div>
                  <div className="sm:col-span-1">
                    <button className="btn-secondary w-full">Preview</button>
                  </div>
                </form>
              ) : (
                <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <p className="text-sm text-slate-700">
                    About to refund <strong>{formatCents(rfAmountCents)}</strong> to each of <strong>{refundPreview.eligibleCount}</strong> eligible member{refundPreview.eligibleCount === 1 ? "" : "s"} — total <strong>{formatCents(refundPreview.totalCents)}</strong>.
                    {refundPreview.rows.length - refundPreview.eligibleCount > 0 ? ` ${refundPreview.rows.length - refundPreview.eligibleCount} will be skipped.` : ""}
                  </p>
                  <ul className="divide-y divide-slate-200 text-sm">
                    {refundPreview.rows.map((r) => (
                      <li key={r.personId} className="flex items-center justify-between gap-3 py-1.5">
                        <span className="text-slate-700">
                          {r.name}
                          {r.payerName && r.payerName !== r.name ? <span className="text-slate-400"> (paid by {r.payerName})</span> : null}
                          <span className="ml-2 text-xs text-slate-400">{r.payNote}</span>
                        </span>
                        {r.eligible
                          ? <span className="badge bg-emerald-100 text-emerald-800 whitespace-nowrap">{formatCents(rfAmountCents)}</span>
                          : <span className="text-right text-xs text-amber-700">skip — {r.reason}</span>}
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap items-center gap-3">
                    <form method="POST" action="/api/console/team-refund">
                      <input type="hidden" name="ticket" value={ticket} />
                      <input type="hidden" name="teamId" value={team.id} />
                      <input type="hidden" name="amount" value={(rfAmountCents / 100).toFixed(2)} />
                      <input type="hidden" name="reason" value={rfreason ?? ""} />
                      <button disabled={refundPreview.eligibleCount === 0} className="rounded-lg bg-rose-600 px-3 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50">
                        Confirm &amp; issue {formatCents(refundPreview.totalCents)} in refunds
                      </button>
                    </form>
                    <Link href={`/console/teams/${team.id}`} className="text-sm text-slate-500 hover:underline">Cancel</Link>
                  </div>
                  <p className="text-[11px] text-slate-400">Re-running the same amount won&apos;t double-refund (each charge is refunded once).</p>
                </div>
              )}
            </div>
          )}

          {/* Danger zone */}
          <div className="mt-4 flex items-center justify-between rounded-xl border border-rose-200 bg-rose-50/50 px-5 py-4">
            <div>
              <div className="text-sm font-semibold text-slate-800">Delete this team</div>
              <div className="text-xs text-slate-500">Players return to the pool; fixtures for this team are removed.</div>
            </div>
            <DeleteTeamButton teamId={team.id} ticket={ticket} teamName={team.name} />
          </div>
        </div>
        )}
      </div>
    </div>
  );
}

function ReadyChip({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${ok ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-500"}`}>
      <span>{ok ? "✓" : "○"}</span>
      {label}
    </span>
  );
}

function Field({ label, name, defaultValue, placeholder, type = "text" }: { label: string; name: string; defaultValue?: string; placeholder?: string; type?: string }) {
  return (
    <div>
      <label className="label" htmlFor={name}>{label}</label>
      <input id={name} name={name} type={type} defaultValue={defaultValue} placeholder={placeholder} className="input" />
    </div>
  );
}

function Select({ label, name, defaultValue, options }: { label: string; name: string; defaultValue: string; options: { value: string; label: string }[] }) {
  return (
    <div>
      <label className="label" htmlFor={name}>{label}</label>
      <select id={name} name={name} defaultValue={defaultValue} className="input">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
}
