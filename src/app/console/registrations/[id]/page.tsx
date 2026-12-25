import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { mintConsoleTicket } from "@/lib/auth";
import { backHref } from "@/lib/nav";
import { StatusBadge } from "@/components/StatusBadge";
import { formatCents } from "@/lib/money";
import { decryptField } from "@/lib/crypto";
import { ACADEMY_MARKETS } from "@/lib/enums";
import { formatDate, formatTime12 } from "@/lib/time";
import { CustomPaymentForm } from "@/components/CustomPaymentForm";
import { ApparelRequestForm } from "@/components/ApparelRequestForm";
import { ApparelItemEditor } from "@/components/ApparelItemEditor";
import { feeStateOf } from "@/lib/domain/feeStatus";
import { seasonFeeQuote } from "@/lib/payments/familyFee";

// Short day + start time for a team, e.g. "Wed 5:00 PM", so staff can pick a
// team whose schedule works for the player when assigning/moving them.
const SHORT_DAY: Record<string, string> = { MON: "Mon", TUE: "Tue", WED: "Wed", THU: "Thu", FRI: "Fri", SAT: "Sat", SUN: "Sun" };
function teamDayTime(t: { dayOfWeek: string | null; startTime: string | null }): string | null {
  const day = t.dayOfWeek ? SHORT_DAY[t.dayOfWeek] ?? t.dayOfWeek : null;
  const time = t.startTime ? formatTime12(t.startTime) : null;
  return [day, time].filter(Boolean).join(" ") || null;
}
import { CopyLinkButton } from "@/components/CopyLinkButton";
import { RecipientChecklist } from "@/components/RecipientChecklist";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { TextResetLinkButton } from "@/components/TextResetLinkButton";
import { RESET_STATUS } from "@/lib/domain/resetStatus";
import { SearchableSelect } from "@/components/SearchableSelect";

// Sensitive fields are encrypted at rest and only decrypted for staff here.
// A key mismatch yields a marker — show blank so we never re-save the marker.
function dec(v: string | null): string {
  if (!v) return "";
  const d = decryptField(v);
  return d === "[unable to decrypt]" ? "" : d;
}

export const dynamic = "force-dynamic";

const OK: Record<string, string> = {
  edit: "Registration saved.",
  resent: "Notification resent.",
  assign: "Player assigned.",
  fee: "Season fee requested.",
  feeset: "Season fee set to the custom amount — once it's paid, the season shows fully paid.",
  feesetsent: "Custom season fee set and the pay request sent — once it's paid, the season shows fully paid.",
  refund: "Refund issued in Stripe — the money is on its way back to the payer.",
  refundmanual: "Refund recorded. This fee was collected offline (not a Stripe charge), so there's nothing to refund in Stripe — return the money the same way it was paid.",
  waiverSent: "Waiver request emailed.",
  sentall: "Sent — welcome, season fee + apparel, and waiver, in one combined email to the family.",
  welcomeSent: "Welcome sent.",
  feeexists: "This player's season fee was already invoiced — nothing new sent.",
  split: "Split onto its own record. This registration now has its own contact info — edit the name and details below so they're correct.",
  apparelReq: "Apparel order link created and emailed — they pick their gear and pay from the link.",
  itemedited: "Apparel choice updated.",
  paidoffline: "Marked paid. Recorded how it was paid.",
  subscription: "Marked as paying by plan — shows as an active subscription now.",
  waived: "Season fee waived — no charge ($0). Any outstanding fee was settled and they won't be re-invoiced when placed.",
  unwaived: "Fee waiver removed — this player will be charged the season fee normally.",
  refundstop: "Refund issued and payment plan cancelled — no further installments will be charged.",
  markrefunded: "Marked refunded in the portal (reflecting the Stripe refund) — no second refund was issued. They'll stop showing as paying.",
  refundedOffTeam: "Marked refunded and pulled from their team + waitlist — the fee left the revenue total and they're off the roster. No second refund was issued.",
  prorated: "Season fee prorated to the weeks remaining. The pay page and reminders now show the reduced amount.",
  proratedsame: "Already prorated — the invoice already matches the weeks remaining.",
};
const ERR: Record<string, string> = {
  dupr: "Enter a DUPR rating between 2.0 and 8.0, or leave it blank.",
  notassigned: "This player isn't on a team yet — assign them first.",
  nopayment: "No outstanding fee to resend.",
  fields: "Missing information.",
  noemail: "No email on file for this player — add one before sending the waiver.",
  nosplit: "This registration already has its own record — nothing to split.",
  apemail: "Enter a valid email to send the apparel order link.",
  nonote: "Add a short note of how they paid (check, Class Wallet, cash…) before marking paid.",
  amount: "Enter a valid dollar amount they paid.",
  alreadypaid: "This player's season fee is already marked paid.",
  cap: "That team is already full. Tick “Add even if the team is full” to place them anyway.",
  norefund: "No collected fee or active plan found to refund for this player.",
  refundfail: "The refund didn't go through at Stripe — check the payment in Stripe and try again.",
  refundnostripe: "Couldn't find this charge in Stripe to refund automatically (no Stripe reference on file). Refund it directly in the Stripe dashboard, then use “Already refunded in Stripe?” below to mark it here.",
  noprorate: "No unpaid season-fee invoice to prorate — it may already be paid or on a plan.",
  prorateshared: "That invoice covers more than one player. Split it into per-player invoices first, then prorate.",
};

const STATUSES = ["SUBMITTED", "ASSIGNED", "WAITLISTED", "WITHDRAWN", "DUPLICATE"];
const GENDERS = ["", "Male", "Female"];

export default async function RegistrationDetail({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  const ticket = await mintConsoleTicket();

  const reg = await prisma.registration.findUnique({
    where: { id },
    include: {
      person: { include: { guardian: true } },
      division: true,
      season: { include: { divisions: { orderBy: { name: "asc" }, select: { id: true, name: true } } } },
      locationPrefs: { orderBy: { rank: "asc" }, include: { facility: true } },
    },
  });
  if (!reg) redirect("/console/registrations?err=notfound");

  const p = reg.person;
  const guardian = p.isMinor ? p.guardian : null;
  // Potential parents/guardians for the linker. Be generous so no real parent is
  // hidden: everyone except this player who is NOT a known minor, OR already has
  // dependents (an existing guardian), OR has a portal login. Filtering by
  // isMinor alone wrongly hid a parent whose record was flagged minor.
  const guardianCandidates = await prisma.person.findMany({
    where: {
      id: { not: p.id },
      OR: [
        { NOT: { isMinor: true } },
        { dependents: { some: {} } },
        { NOT: { user: null } },
      ],
    },
    select: { id: true, firstName: true, lastName: true },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
    take: 5000,
  });
  const [teams, membership, payments, sharedRegs] = await Promise.all([
    prisma.team.findMany({ where: { seasonId: reg.seasonId }, orderBy: { name: "asc" }, select: { id: true, name: true, dayOfWeek: true, startTime: true } }),
    prisma.teamMember.findFirst({ where: { personId: p.id, team: { seasonId: reg.seasonId } }, include: { team: true } }),
    // Season fee(s) for THIS player — matched by who the fee covers (a minor is
    // billed through a guardian, so partyId alone would miss it) as well as
    // partyId for legacy single-player rows.
    prisma.payment.findMany({
      where: {
        seasonId: reg.seasonId,
        category: "PLAYER_FEE",
        OR: [{ partyId: p.id }, { coveredPersonIds: { array_contains: p.id } }],
      },
      orderBy: { createdAt: "desc" },
    }),
    // Other registrations on the SAME person record — renaming this person would
    // rename those too, so surface a "split onto its own record" fix when present.
    prisma.registration.findMany({
      where: { personId: p.id, id: { not: reg.id } },
      orderBy: { createdAt: "desc" },
      include: { division: { select: { name: true } }, season: { select: { name: true } } },
    }),
  ]);
  const paid = payments.find((x) => x.status === "PAID");
  // On the 3-payment plan, signed up and paying — distinct from an unpaid fee.
  const subscription = !paid ? payments.find((x) => feeStateOf(x) === "subscription") : undefined;
  const outstanding = !paid && !subscription ? payments.find((x) => ["REQUESTED", "PENDING"].includes(x.status)) : undefined;
  // A season fee that was refunded (e.g. in Stripe) — the player no longer counts
  // as paid, and we say so explicitly instead of showing a bare "not requested".
  // Siblings on the same invoice: a refund returns the whole charge.
  const feeCovers = paid ?? subscription;
  const otherIds = (Array.isArray(feeCovers?.coveredPersonIds) ? (feeCovers.coveredPersonIds as unknown[]) : []).map(String).filter((id) => id !== reg.personId);
  const alsoCovers = otherIds.length ? (await prisma.person.findMany({ where: { id: { in: otherIds } }, select: { firstName: true } })).map((x) => x.firstName) : [];
  const refunded = !paid && !subscription && !outstanding ? payments.find((x) => x.status === "REFUNDED") : undefined;

  // Mid-season proration: what this player SHOULD owe if invoiced today. Surfaced
  // so an unpaid invoice created at (or reused from) the full price can be
  // repriced to the weeks remaining. Only meaningful for a single-player REQUESTED
  // invoice that's currently priced above the prorated amount.
  const prorateRate = await prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" }, select: { seasonFeeCents: true } });
  const proration = await seasonFeeQuote(reg.personId, reg.seasonId, prorateRate?.seasonFeeCents ?? 49500);
  const outstandingCovers = outstanding && Array.isArray(outstanding.coveredPersonIds) ? (outstanding.coveredPersonIds as unknown[]).length : 1;
  const canProrate = !!outstanding && outstanding.status === "REQUESTED" && outstandingCovers <= 1 && proration.prorated && outstanding.amountCents > proration.feeCents;

  // Apparel this player ordered (tagged to them, or paid on their behalf) — so a
  // wrong size/garment can be corrected right here.
  const apparelItems = await prisma.apparelOrderItem.findMany({
    where: { OR: [{ personId: p.id }, { payment: { partyId: p.id } }] },
    // installmentPlan/installmentsPaid so apparel reads PAID on a subscription too —
    // team apparel is charged on the first installment, so a started plan covers it.
    select: { id: true, garment: true, size: true, quantity: true, payment: { select: { status: true, installmentPlan: true, installmentsPaid: true } } },
    orderBy: { createdAt: "asc" },
  });

  // When each thing was last sent — read from the message log (audienceRef is the
  // player or, for fee/launch, the paying guardian), so admins can see the
  // history without a schema change. Latest per trigger type.
  const audienceRefs = [p.id, ...(p.guardianId ? [p.guardianId] : [])];
  const sentMsgs = await prisma.message.findMany({
    where: { audienceRef: { in: audienceRefs }, triggerType: { in: ["TEAM_ASSIGNMENT", "PAYMENT_REQUEST", "WAIVER_REQUEST", "TEAM_LAUNCH"] } },
    orderBy: { createdAt: "desc" },
    select: { triggerType: true, createdAt: true },
  });
  const latest = (t: string) => sentMsgs.find((m) => m.triggerType === t)?.createdAt ?? null;
  const lastSent = {
    welcome: latest("TEAM_ASSIGNMENT"),
    fee: latest("PAYMENT_REQUEST"),
    waiver: latest("WAIVER_REQUEST"),
    launch: latest("TEAM_LAUNCH"),
  };
  const raw = (reg.importRaw && typeof reg.importRaw === "object" ? reg.importRaw : null) as Record<string, string> | null;

  const currentMarkets = reg.locationPrefs.map((l) => l.marketName ?? l.facility?.market ?? "").filter(Boolean);
  const marketOptions = Array.from(new Set([...ACADEMY_MARKETS, ...currentMarkets]));
  const dollars = (c: number | null | undefined) => (c != null ? (c / 100).toFixed(2) : "");

  const hidden = (
    <>
      <input type="hidden" name="ticket" value={ticket} />
      <input type="hidden" name="personId" value={p.id} />
      <input type="hidden" name="registrationId" value={reg.id} />
    </>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href={backHref(sp.back, "/console/registrations")} className="btn-back">← {sp.back ? "Back to results" : "Registrations"}</Link>
          <h1 className="text-2xl font-bold text-slate-900">{p.firstName} {p.lastName}
            {reg.trial && <span className="ml-2 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 align-middle text-xs font-semibold text-amber-800">Trial</span>}
          </h1>
          <p className="text-sm text-slate-500">{reg.season?.name} · <StatusBadge status={reg.status} /></p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={`/console/messages?to=${p.id}#compose`} className="rounded-md border border-brand-200 bg-brand-50 px-3 py-1.5 text-sm font-semibold text-brand-700 hover:bg-brand-100">✉️ Message {p.firstName}</Link>
          <TextResetLinkButton personId={p.id} ticket={ticket} returnTo={`/console/registrations/${reg.id}`} label="Text portal reset link" className="rounded-md border border-brand-200 bg-brand-50 px-3 py-1.5 text-sm font-semibold text-brand-700 hover:bg-brand-100" />
        </div>
      </div>

      {(() => { const r = RESET_STATUS(sp.reset, sp.resetVia, sp.resetNew); return r ? <p className={`rounded-lg px-3 py-2 text-sm ${r.tone === "ok" ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-700"}`}>{r.text}</p> : null; })()}
      {sp.ok === "trialconverted" && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">Converted to a paying registration — a season-fee invoice (prorated to the weeks remaining) is now on file. Use “Send all” or the waiver/fee cards below to send apparel &amp; the pay link.</p>}
      {reg.trial && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
          <p className="text-sm font-semibold text-amber-900">Trial player — not yet charged</p>
          <p className="mt-1 text-sm text-amber-800">{p.firstName} is trying a class with an account and waiver, but no season fee has been requested. If they&apos;re continuing, convert them — this files their season fee (auto-prorated to the weeks remaining); then send apparel &amp; the pay link.</p>
          <form method="POST" action="/api/console/registrations" className="mt-2">
            <input type="hidden" name="ticket" value={ticket} />
            <input type="hidden" name="op" value="convertTrial" />
            <input type="hidden" name="personId" value={p.id} />
            <input type="hidden" name="registrationId" value={reg.id} />
            <button className="btn-primary text-sm">They&apos;re continuing — convert to paying</button>
          </form>
        </div>
      )}
      {sp.ok === "guardianset" && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">Parent/guardian link updated — {p.firstName} now shows in that parent&apos;s portal.</p>}
      {sp.ok === "guardiancreated" && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">Parent created and {p.firstName} linked to them{sp.movedlogin ? " — their login was moved to the parent, so signing in there now shows all their children" : ""}. Link each additional child from that child&apos;s page too.</p>}

      {/* Parent / guardian link — a player only appears in a parent's portal
          household when their guardian is set to that parent. Fixes "I can't see
          my other child in my portal". */}
      <div className="card">
        <h2 className="font-semibold text-slate-900">Parent / guardian</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          {guardian
            ? <>Linked to <span className="font-medium text-slate-700">{guardian.firstName} {guardian.lastName}</span> — {p.firstName} shows in their portal household. Change it below if needed.</>
            : <>No parent/guardian is linked, so {p.firstName} won&apos;t appear in any parent&apos;s portal. Link the parent so they can see this player.</>}
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <form method="POST" action="/api/console/people" className="flex flex-1 flex-wrap items-end gap-2">
            <input type="hidden" name="ticket" value={ticket} />
            <input type="hidden" name="op" value="setGuardian" />
            <input type="hidden" name="personId" value={p.id} />
            <input type="hidden" name="returnTo" value={`/console/registrations/${reg.id}`} />
            <div className="min-w-[16rem] flex-1">
              <SearchableSelect
                name="guardianId"
                placeholder="Search for the parent/guardian by name…"
                defaultId={p.guardianId ?? ""}
                options={guardianCandidates.map((c) => ({ id: c.id, name: `${c.firstName} ${c.lastName}` }))}
              />
            </div>
            <button className="btn-primary text-sm">Save link</button>
          </form>
          {p.guardianId && (
            <form method="POST" action="/api/console/people">
              <input type="hidden" name="ticket" value={ticket} />
              <input type="hidden" name="op" value="setGuardian" />
              <input type="hidden" name="personId" value={p.id} />
              <input type="hidden" name="guardianId" value="" />
              <input type="hidden" name="returnTo" value={`/console/registrations/${reg.id}`} />
              <button className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-500 hover:bg-slate-50">Unlink</button>
            </form>
          )}
        </div>

        {/* Parent has no record of their own yet (common when the child was
            registered with the parent's email). Create them and link in one step. */}
        {(() => {
          const emName = dec(p.emergencyName);
          const parts = emName.split(/\s+/).filter(Boolean);
          const gFirst = parts[0] ?? "";
          const gLast = parts.slice(1).join(" ") || (p.lastName ?? "");
          const gPhone = dec(p.emergencyPhone) || p.phone || "";
          return (
            <details className="mt-3 border-t border-slate-100 pt-3">
              <summary className="cursor-pointer text-sm font-semibold text-brand-700">Can&apos;t find the parent? Add them →</summary>
              <p className="mt-2 text-xs text-slate-500">
                Creates a parent record (from the emergency contact / email on file) and links {p.firstName} to them. If the parent&apos;s email already has a login on a child, it moves to the parent so they sign in as themselves and see all their kids.
              </p>
              <form method="POST" action="/api/console/people" className="mt-2 grid gap-2 sm:grid-cols-2">
                <input type="hidden" name="ticket" value={ticket} />
                <input type="hidden" name="op" value="createGuardian" />
                <input type="hidden" name="personId" value={p.id} />
                <input type="hidden" name="returnTo" value={`/console/registrations/${reg.id}`} />
                <div><label className="label">Parent first name</label><input name="gFirst" defaultValue={gFirst} required className="input" /></div>
                <div><label className="label">Parent last name</label><input name="gLast" defaultValue={gLast} required className="input" /></div>
                <div><label className="label">Parent email</label><input name="gEmail" type="email" defaultValue={p.email ?? ""} className="input" /></div>
                <div><label className="label">Parent phone</label><input name="gPhone" type="tel" defaultValue={gPhone} className="input" /></div>
                <div className="sm:col-span-2 flex justify-end"><button className="btn-primary text-sm">Create parent &amp; link</button></div>
              </form>
            </details>
          );
        })()}
      </div>

      {reg.status === "WAITLISTED" && (
        <div className="rounded-xl border-l-4 border-amber-400 bg-amber-50 px-4 py-3">
          <p className="font-semibold text-amber-900">★ On the waitlist — not placed yet.</p>
          <p className="mt-0.5 text-sm text-amber-800">
            To take {p.firstName} off the waitlist: <strong>assign a team below</strong> — that moves them to Placed. Then hit
            <strong> &ldquo;Send all&rdquo;</strong> to email the welcome, the pay link (fee + apparel), and the waiver in one go —
            or send each from the checklist below.
          </p>
        </div>
      )}
      {sp.ok && OK[sp.ok] && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{OK[sp.ok]}</p>}
      {sp.ok === "requested" && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <p className="font-medium">Custom payment request created.</p>
          <p className="mt-1">
            {sp.cpunsent
              ? "Email delivery didn't complete — copy the pay link and send it directly:"
              : "We emailed a secure Stripe pay link. You can also copy it:"}
          </p>
          {sp.pid && <div className="mt-2"><CopyLinkButton path={`/pay/${sp.pid}`} label="Copy pay link" /></div>}
        </div>
      )}
      {sp.err === "cpname" && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Enter the recipient&apos;s name.</p>}
      {sp.err === "cpemail" && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Enter a valid recipient email.</p>}
      {sp.err === "cpamount" && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Enter an amount greater than $0.50.</p>}
      {sp.err && !["cpname", "cpemail", "cpamount"].includes(sp.err) && (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{ERR[sp.err] ?? "Something went wrong."}</p>
      )}

      {/* Shared contact record — this person has more than one registration, so
          the name/email/phone here are shared with those. Split this registration
          onto its own record to give it a different name (e.g. a parent whose
          registration was saved under their child's name). */}
      {sharedRegs.length > 0 && (
        <div className="rounded-lg border-l-4 border-amber-400 bg-amber-50 px-4 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">⚠ Shared contact record</p>
          <p className="mt-1 text-sm text-slate-700">
            This person also has {sharedRegs.length === 1 ? "another registration" : `${sharedRegs.length} other registrations`} on the
            same contact record — {sharedRegs.map((r) => r.division?.name ?? r.programInterest ?? r.season?.name ?? "registration").join(", ")}.
            Editing the name, email, or phone below changes it on all of them. If this registration is really a different
            person (for example a parent whose registration was saved under their child&apos;s name), split it onto its own
            record first, then edit the name.
          </p>
          <div className="mt-3">
            <ConfirmSubmit
              action="/api/console/registrations"
              fields={{ ticket, op: "splitPerson", personId: p.id, registrationId: reg.id }}
              confirm={`Give this registration its own contact record, separate from ${p.firstName} ${p.lastName}'s other registration${sharedRegs.length === 1 ? "" : "s"}? You can then rename it without affecting the others.`}
              label="Split onto its own record"
              className="rounded-lg border border-amber-500 bg-white px-3 py-2 text-sm font-semibold text-amber-800 hover:bg-amber-100"
            />
          </div>
        </div>
      )}

      {/* Signup comments / placement requests — surfaced prominently. */}
      {reg.partnerRequests && reg.partnerRequests.trim() && (
        <div className="rounded-lg border-l-4 border-amber-400 bg-amber-50 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">💬 Signup comments / requests</p>
            <Link href="/console/requests" className="text-xs text-amber-700 underline">Placement requests →</Link>
          </div>
          <p className="mt-1 text-sm text-slate-700">“{reg.partnerRequests.trim()}”</p>
        </div>
      )}

      {/* Placement preferences — what the family told us so we can match them to
          a team (especially one not shown on the open-spots page). */}
      {(currentMarkets.length > 0 || (reg.schedule && reg.schedule.trim()) || (reg.practiceTimePref && reg.practiceTimePref.trim())) && (
        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">📍 Placement preferences</p>
          <div className="mt-1.5 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
            <div><span className="text-slate-400">Location:</span> <span className="text-slate-700">{currentMarkets.length ? currentMarkets.join(", ") : "—"}</span></div>
            <div><span className="text-slate-400">Days:</span> <span className="text-slate-700">{reg.schedule?.trim() || "—"}</span></div>
            <div><span className="text-slate-400">Times:</span> <span className="text-slate-700">{reg.practiceTimePref?.trim() || "—"}</span></div>
          </div>
        </div>
      )}

      {/* Send to family — the per-registration mirror of the team launch panel:
          one combined "Send all" plus a backup button for each piece. */}
      <div className="card">
        <div className="rounded-lg border border-brand-200 bg-brand-50/50 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-slate-900">Send all — one combined email</div>
              <p className="mt-0.5 text-xs text-slate-500">Welcome + pick apparel &amp; pay the season fee + complete the waiver, to {p.firstName}&apos;s family.{lastSent.launch ? ` Last sent ${formatDate(lastSent.launch)}.` : ""}</p>
            </div>
            <ConfirmSubmit
              action="/api/console/registrations"
              fields={{ ticket, op: "launchRegistration", personId: p.id, registrationId: reg.id }}
              confirm={`Send everything (welcome + apparel & fee + waiver) to ${p.firstName}'s family in one email?`}
              label="Send all"
              className="btn-primary text-sm"
            />
          </div>
        </div>

        <p className="mt-4 text-xs font-medium uppercase tracking-wide text-slate-400">Or send individually (backup)</p>
        <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">1 · Welcome</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">
              {membership ? `Placement email — ${membership.team.name}.` : "Generic welcome (no team yet)."}
              {lastSent.welcome ? ` Last sent ${formatDate(lastSent.welcome)}.` : ""}
            </p>
            <div className="mt-auto">
              <ConfirmSubmit
                action="/api/console/registrations"
                fields={{ ticket, op: "sendWelcome", personId: p.id, registrationId: reg.id }}
                confirm={`Send the welcome ${membership ? "/ placement " : ""}email to ${p.firstName}'s family?`}
                label="Send welcome"
                className="btn-secondary w-full text-sm"
              />
            </div>
          </div>
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">2 · Season fee + apparel</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">
              {paid
                ? "✓ Paid in full."
                : subscription
                ? `✓ Subscription — paying in ${subscription.installmentsTotal ?? 3} (${subscription.installmentsPaid ?? 1} in).`
                : outstanding
                ? `${outstanding.status.toLowerCase()} — not yet paid.`
                : refunded
                ? `↩ Refunded${refunded.amountCents ? ` (${formatCents(refunded.amountCents)})` : ""} — this fee was refunded, so the player is no longer paid.`
                : "Not requested yet."}
              {lastSent.fee ? ` Last sent ${formatDate(lastSent.fee)}.` : ""}
            </p>
            <div className="mt-auto">
              {paid ? (
                <span className="text-xs text-emerald-600">Paid — nothing to send.</span>
              ) : subscription ? (
                <span className="text-xs text-emerald-600">On the payment plan — nothing to send.</span>
              ) : outstanding ? (
                <ConfirmSubmit
                  action="/api/console/registrations"
                  fields={{ ticket, op: "resendPayment", personId: p.id, registrationId: reg.id }}
                  confirm={`Resend the season fee + apparel request to ${p.firstName}'s family?`}
                  label="Resend fee + apparel"
                  className="btn-secondary w-full text-sm"
                />
              ) : refunded ? (
                <ConfirmSubmit
                  action="/api/console/registrations"
                  fields={{ ticket, op: "requestFee", personId: p.id, registrationId: reg.id }}
                  confirm={`This fee was refunded. Re-request the season fee + apparel from ${p.firstName}'s family?`}
                  label="Re-request fee"
                  className="btn-secondary w-full text-sm"
                />
              ) : (
                <ConfirmSubmit
                  action="/api/console/registrations"
                  fields={{ ticket, op: "requestFee", personId: p.id, registrationId: reg.id }}
                  confirm={`Email the season fee + apparel request to ${p.firstName}'s family? They pick apparel on the pay page.`}
                  label="Request fee + apparel"
                  className="btn-secondary w-full text-sm"
                />
              )}
            </div>
          </div>
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">3 · Waiver</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">
              {p.waiverSignedAt ? `✓ Signed ${formatDate(p.waiverSignedAt)}.` : "Not signed."}
              {lastSent.waiver ? ` Request last sent ${formatDate(lastSent.waiver)}.` : ""}
            </p>
            <div className="mt-auto">
              <ConfirmSubmit
                action="/api/console/registrations"
                fields={{ ticket, op: "sendWaiver", personId: p.id, registrationId: reg.id }}
                confirm={p.waiverSignedAt ? `Resend the waiver link to ${p.firstName}'s family?` : `Send the waiver request to ${p.firstName}'s family?`}
                label={p.waiverSignedAt ? "Resend waiver" : "Send waiver"}
                className="btn-secondary w-full text-sm"
              />
            </div>
          </div>
          <div className="flex flex-col rounded-lg border border-slate-200 p-3">
            <div className="text-sm font-medium text-slate-800">4 · Portal access</div>
            <p className="mb-2 mt-0.5 text-xs text-slate-500">
              Send a set/reset-password link so they can sign in. For a minor it goes to the parent/guardian.
            </p>
            <div className="mt-auto">
              <TextResetLinkButton personId={p.id} ticket={ticket} returnTo={`/console/registrations/${reg.id}`} label="Text reset link" className="btn-secondary w-full text-sm" />
            </div>
          </div>
        </div>
        <p className="mt-3 text-xs text-slate-400">One waiver covers the whole household — signing for a child signs for the parent and every sibling at once.</p>
      </div>

      {/* Team & fee actions */}
      <div className="card space-y-4">
        <h2 className="font-semibold text-slate-900">Placement &amp; payments</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <p className="text-xs uppercase tracking-wide text-slate-400">Team</p>
            <p className="text-sm font-medium text-slate-800">
              {membership?.team?.name ?? "Unassigned"}
              {membership?.team && teamDayTime(membership.team) ? (
                <span className="ml-2 font-normal text-slate-500">· {teamDayTime(membership.team)}</span>
              ) : null}
            </p>
            <form method="POST" action="/api/console/registrations" className="mt-2">
              {hidden}
              <input type="hidden" name="op" value="assignToTeam" />
              <div className="flex gap-2">
                <select name="teamId" defaultValue={membership?.teamId ?? ""} className="input py-1 text-sm">
                  <option value="">— Select a team —</option>
                  {teams.map((t) => {
                    const dt = teamDayTime(t);
                    return <option key={t.id} value={t.id}>{t.name}{dt ? ` · ${dt}` : ""}</option>;
                  })}
                </select>
                <button className="btn-primary py-1 text-xs whitespace-nowrap">{membership ? "Move" : "Assign"}</button>
              </div>
              {/* Cap is a soft limit for admins — tick to place onto a full team. */}
              <label className="mt-1.5 flex items-center gap-1.5 text-xs text-slate-500">
                <input type="checkbox" name="override" value="1" className="h-3.5 w-3.5" />
                Add even if the team is full (override the cap)
              </label>
            </form>
            {membership && (
              <div className="mt-2 flex gap-3">
                <form method="POST" action="/api/console/registrations">
                  {hidden}<input type="hidden" name="op" value="unassign" />
                  <button className="btn-chip-muted">Send back to pool</button>
                </form>
                <form method="POST" action="/api/console/registrations">
                  {hidden}<input type="hidden" name="op" value="resendAssignment" />
                  <button className="btn-chip-brand">Resend assignment email</button>
                </form>
              </div>
            )}
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-slate-400">Season fee</p>
            <p className="text-sm font-medium text-slate-800">
              {reg.feeWaived
                ? "No charge — waived ($0)"
                : paid
                ? `Paid ${formatCents(paid.amountCents)}${paid.method === "MANUAL" ? " · offline" : ""}`
                : subscription
                ? `Subscription · ${subscription.installmentsPaid ?? 1} of ${subscription.installmentsTotal ?? 3} paid`
                : outstanding
                ? `${outstanding.status.toLowerCase()} · ${formatCents(outstanding.amountCents)}`
                : "Not requested"}
            </p>
            {paid?.manualNote && (
              <p className="mt-0.5 text-xs text-slate-500">Paid by: {paid.manualNote}</p>
            )}
            <div className="mt-2 flex flex-wrap gap-3">
              {!outstanding && !paid && !subscription && (
                <form method="POST" action="/api/console/registrations">
                  {hidden}<input type="hidden" name="op" value="requestFee" />
                  <button className="btn-secondary py-1 text-xs">Request season fee</button>
                </form>
              )}
              {outstanding && (
                <details className="w-full">
                  <summary className="cursor-pointer text-xs font-semibold text-brand-700 hover:underline">Resend fee request…</summary>
                  <form method="POST" action="/api/console/registrations" className="mt-2 space-y-2 rounded-lg bg-slate-50 p-3">
                    {hidden}<input type="hidden" name="op" value="resendPayment" />
                    <RecipientChecklist person={p} guardian={guardian} purpose="all" legend="Send reminder to" />
                    <button className="btn-secondary py-1 text-xs">Send reminder</button>
                  </form>
                </details>
              )}
              {/* Prorate a mid-season join — reprice an unpaid full-price invoice
                  down to the weeks remaining. Shows only when it would lower it. */}
              {canProrate && (
                <form method="POST" action="/api/console/registrations" className="w-full rounded-lg bg-brand-50 p-3">
                  {hidden}<input type="hidden" name="op" value="prorateFee" />
                  <p className="text-xs font-medium text-brand-900">
                    Joined mid-season — currently invoiced {formatCents(outstanding!.amountCents)}, but only {proration.weeksRemaining} of {proration.totalWeeks} weeks remain.
                  </p>
                  <button className="btn-primary mt-2 py-1 text-xs">Prorate to {formatCents(proration.feeCents)} ({proration.weeksRemaining} wks left)</button>
                </form>
              )}

              {/* Set a custom / discounted season fee — reprices this player's
                  actual season-fee invoice, so paying it (online or offline)
                  shows the season fully paid at what they really owe. */}
              {!paid && (
                <details className="w-full">
                  <summary className="cursor-pointer text-xs font-semibold text-brand-700 hover:underline">Set a custom / discounted season fee…</summary>
                  <form method="POST" action="/api/console/registrations" className="mt-2 space-y-2 rounded-lg bg-brand-50 p-3">
                    {hidden}<input type="hidden" name="op" value="setSeasonFee" />
                    <label className="block text-xs font-medium text-brand-900">
                      Season fee for {p.firstName} ($)
                      <input name="amount" type="number" min="0" step="0.01" required placeholder="e.g. 350.00" className="input mt-1 py-1 text-sm" />
                    </label>
                    <p className="text-[11px] text-brand-800/80">
                      Sets this player&apos;s season fee to this exact amount (a discount, scholarship, etc.). It replaces the standard rate on their invoice, so once it&apos;s paid they show fully paid for the season.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button name="send" value="1" className="btn-primary py-1 text-xs">Set &amp; send pay request</button>
                      <button className="btn-secondary py-1 text-xs">Set amount only</button>
                    </div>
                  </form>
                </details>
              )}

              {/* Mark paid outside Stripe — check, Class Wallet, cash, in-kind.
                  Available until the fee is settled in full; records HOW it was paid. */}
              {!paid && (
                <details className="w-full">
                  <summary className="cursor-pointer text-xs font-semibold text-emerald-700 hover:underline">Mark paid (offline)…</summary>
                  <form method="POST" action="/api/console/registrations" className="mt-2 space-y-2 rounded-lg bg-emerald-50 p-3">
                    {hidden}<input type="hidden" name="op" value="markPaidOffline" />
                    <label className="block text-xs font-medium text-emerald-900">
                      Amount paid ($)
                      <input
                        name="amount"
                        type="number"
                        min="0"
                        step="0.01"
                        defaultValue={((outstanding?.amountCents ?? subscription?.amountCents ?? 0) / 100 || "").toString()}
                        placeholder="e.g. 495.00"
                        className="input mt-1 py-1 text-sm"
                      />
                    </label>
                    <label className="block text-xs font-medium text-emerald-900">
                      How did they pay?
                      <input
                        name="note"
                        required
                        maxLength={300}
                        placeholder="e.g. Check #1042 · Class Wallet · Cash"
                        className="input mt-1 py-1 text-sm"
                      />
                    </label>
                    <p className="text-[11px] text-emerald-800/80">
                      Records the fee as paid in the roster, reports and reminders. No card is charged and no email is sent.
                      {subscription ? " This settles the remaining subscription balance." : ""}
                    </p>
                    <button className="btn-secondary py-1 text-xs">Mark paid</button>
                  </form>
                </details>
              )}
              {/* Paying by a Stripe 3-payment plan the app lost the link to — record
                  it as a subscription so it reads "✓ subscription" everywhere. */}
              {!paid && !subscription && (
                <details className="w-full">
                  <summary className="cursor-pointer text-xs font-semibold text-emerald-700 hover:underline">Mark as paying by plan…</summary>
                  <form method="POST" action="/api/console/registrations" className="mt-2 space-y-2 rounded-lg bg-emerald-50 p-3">
                    {hidden}<input type="hidden" name="op" value="markSubscription" />
                    <label className="block text-xs font-medium text-emerald-900">
                      Installments cleared (of 3)
                      <select name="installmentsPaid" defaultValue="1" className="input mt-1 py-1 text-sm">
                        <option value="1">1 of 3 paid</option>
                        <option value="2">2 of 3 paid</option>
                        <option value="3">3 of 3 — paid in full</option>
                      </select>
                    </label>
                    <p className="text-[11px] text-emerald-800/80">
                      For a Stripe 3-payment plan the app isn&apos;t tracking. Marks the fee as an active
                      subscription (green ✓) so it matches the money in Stripe.
                    </p>
                    <button className="btn-secondary py-1 text-xs">Mark as subscription</button>
                  </form>
                </details>
              )}
              {/* Waive the season fee — comped / no charge ($0). For a coach who
                  plays on their own team, a scholarship, etc. Settles any
                  outstanding fee at $0 and stops re-invoicing on placement. */}
              {reg.feeWaived ? (
                <form method="POST" action="/api/console/registrations" className="w-full rounded-lg bg-slate-50 p-3">
                  {hidden}<input type="hidden" name="op" value="unwaiveFee" />
                  <p className="text-xs font-medium text-slate-700">✓ No charge — season fee waived ($0).</p>
                  <button className="btn-secondary mt-2 py-1 text-xs">Un-waive (charge normally)</button>
                </form>
              ) : !paid ? (
                <details className="w-full">
                  <summary className="cursor-pointer text-xs font-semibold text-slate-600 hover:underline">No charge / waive fee ($0)…</summary>
                  <form method="POST" action="/api/console/registrations" className="mt-2 space-y-2 rounded-lg bg-slate-50 p-3">
                    {hidden}<input type="hidden" name="op" value="waiveFee" />
                    <p className="text-[11px] text-slate-600">
                      Marks {p.firstName} as no charge for the season fee ($0) — e.g. a coach playing on their own team. Any outstanding fee is settled at $0 (marked paid){subscription ? ", and their active payment plan is cancelled so no further installments are charged" : ""}. They won&apos;t be re-invoiced when placed on a team.
                    </p>
                    <button className="btn-secondary py-1 text-xs">Waive fee — no charge</button>
                  </form>
                </details>
              ) : null}
              {alsoCovers.length > 0 && (
                <p className="w-full rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  This payment also covers {alsoCovers.join(" and ")}. A refund here returns the whole payment, for everyone on it. To refund {p.firstName} only, issue a partial refund in Stripe.
                </p>
              )}
              {paid && (
                <form method="POST" action="/api/console/registrations">
                  {hidden}<input type="hidden" name="op" value="refund" />
                  <button className="btn-chip-danger">Start refund</button>
                </form>
              )}
              {/* No longer participating: refund everything collected AND cancel
                  the payment plan (so no further installments bill). Available for
                  a paid fee or an active subscription. */}
              {(paid || subscription) && (
                <form method="POST" action="/api/console/registrations">
                  {hidden}<input type="hidden" name="op" value="refundStopPlan" />
                  <button className="btn-chip-danger">Refund &amp; stop plan</button>
                </form>
              )}
              {/* Already refunded directly in Stripe — just reflect it here (no
                  second refund, no plan change), so they stop showing as paying. */}
              {(paid || subscription || outstanding) && (
                <details className="w-full">
                  <summary className="cursor-pointer text-xs font-semibold text-slate-600 hover:underline">Already refunded in Stripe?</summary>
                  <div className="mt-2 space-y-3 rounded-lg bg-slate-50 p-3">
                    <p className="text-[11px] text-slate-600">
                      Use these only if {p.firstName} was <strong>already refunded directly in Stripe</strong>. They mark the fee refunded in the portal so they stop showing as paying and leave the revenue total — neither issues another refund or touches Stripe.
                    </p>
                    <form method="POST" action="/api/console/registrations" className="space-y-1">
                      {hidden}<input type="hidden" name="op" value="markRefundedExternal" />
                      <button className="btn-secondary py-1 text-xs">Mark refunded (stays on team)</button>
                    </form>
                    <form method="POST" action="/api/console/registrations" className="space-y-1 border-t border-slate-200 pt-3">
                      {hidden}<input type="hidden" name="op" value="refundedRemoveFromTeam" />
                      <p className="text-[11px] text-slate-600">
                        Also take {p.firstName} off {membership?.team ? `“${membership.team.name}”` : "their team"} and any waitlist for {reg.season?.name ?? "this season"}. Keeps their registration + the refunded payment as a record.
                      </p>
                      <button className="btn-secondary py-1 text-xs">Mark refunded &amp; remove from team</button>
                    </form>
                  </div>
                </details>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Request a one-off custom payment for this person — no need to detour to
          the Payments tab. Any amount + optional discount, emailed as a Stripe
          pay link. Pre-filled with this player's name and email. */}
      <div className="card">
        <h2 className="font-semibold text-slate-900">Request a custom payment</h2>
        <p className="mb-3 mt-0.5 text-sm text-slate-500">
          Charge {p.firstName} any amount by card — a private lesson, a make-up, an ACP entry, any one-off. Add a
          discount if you like; we email a secure Stripe pay link and you can copy it here too.
        </p>
        <CustomPaymentForm
          ticket={ticket}
          returnTo={`/console/registrations/${reg.id}`}
          category="CUSTOM"
          defaults={{ name: `${p.firstName} ${p.lastName}`.trim(), email: p.email ?? "" }}
        />
      </div>

      {/* This player's apparel — fix a wrong size/garment right here. */}
      {apparelItems.length > 0 && (
        <div className="card">
          <h2 className="font-semibold text-slate-900">Team apparel</h2>
          <p className="mb-2 mt-0.5 text-sm text-slate-500">Picked the wrong size? Tap an item to change the garment, size (youth ↔ adult), or quantity.</p>
          <ul className="divide-y divide-slate-100">
            {apparelItems.map((a) => (
              <li key={a.id} className="py-2">
                <ApparelItemEditor
                  ticket={ticket}
                  item={{ id: a.id, garment: a.garment, size: a.size, quantity: a.quantity }}
                  paid={a.payment.status === "PAID" || (!!a.payment.installmentPlan && (a.payment.installmentsPaid ?? 0) >= 1)}
                  returnTo={`/console/registrations/${reg.id}`}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Send an apparel-only order link — for additional or replacement gear
          after the season fee is paid, or gear on its own. The family picks
          items and sees the total at checkout; no fixed amount here. */}
      <div className="card">
        <h2 className="font-semibold text-slate-900">Send an apparel order link</h2>
        <p className="mb-3 mt-0.5 text-sm text-slate-500">
          Let {p.firstName} order team apparel on its own — extra shirts, a tank, a replacement size. They pick styles
          and sizes and pay securely; it lands on the same fulfillment report as season-fee apparel.
        </p>
        <ApparelRequestForm
          ticket={ticket}
          personId={p.id}
          returnTo={`/console/registrations/${reg.id}`}
          defaults={{ name: `${p.firstName} ${p.lastName}`.trim(), email: p.email ?? "" }}
        />
      </div>

      {/* Editable details */}
      <form method="POST" action="/api/console/registrations" className="card space-y-5">
        {hidden}
        <input type="hidden" name="op" value="editRegistration" />
        <h2 className="font-semibold text-slate-900">Player &amp; registration details</h2>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First name" name="firstName" defaultValue={p.firstName} />
          <Field label="Last name" name="lastName" defaultValue={p.lastName} />
          <Field label="Email" name="email" type="email" defaultValue={p.email ?? ""} />
          <Field label="Phone" name="phone" type="tel" defaultValue={p.phone ?? ""} />
          <Field label="Date of birth" name="dob" type="date" defaultValue={p.dob ? p.dob.toISOString().slice(0, 10) : ""} />
          <Select label="Gender" name="gender" defaultValue={p.gender ?? ""} options={GENDERS.map((g) => ({ value: g, label: g || "—" }))} />
          <Field label="Address" name="address" defaultValue={dec(p.address)} />
          <Field label="How heard" name="howHeard" defaultValue={p.howHeard ?? ""} />
          <div className="sm:col-span-2 grid gap-3 rounded-lg border-l-4 border-brand-300 bg-slate-50 p-3 sm:grid-cols-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 sm:col-span-3">Emergency contact 1 — encrypted at rest</p>
            <Field label="Name" name="emergencyName" defaultValue={dec(p.emergencyName)} />
            <Field label="Relationship" name="emergencyRelation" defaultValue={dec(p.emergencyRelation)} />
            <Field label="Phone" name="emergencyPhone" type="tel" defaultValue={dec(p.emergencyPhone)} />
            <Field label="Email" name="emergencyEmail" type="email" defaultValue={dec(p.emergencyEmail)} />
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 sm:col-span-3">Emergency contact 2</p>
            <Field label="Name" name="emergencyName2" defaultValue={dec(p.emergencyName2)} />
            <Field label="Relationship" name="emergencyRelation2" defaultValue={dec(p.emergencyRelation2)} />
            <Field label="Phone" name="emergencyPhone2" type="tel" defaultValue={dec(p.emergencyPhone2)} />
            <div className="sm:col-span-3">
              <label className="label">Medical disclosures</label>
              <textarea name="medical" rows={2} className="input" defaultValue={dec(p.medicalNotes)} />
            </div>
          </div>
        </div>

        {/* Notification emails — up to three addresses, each with a name/label,
            so staff can choose per-email who receives what (both parents, the
            player). */}
        <div className="border-t border-slate-100 pt-4">
          <h3 className="text-sm font-semibold text-slate-700">Notification emails</h3>
          <p className="mb-3 mt-0.5 text-xs text-slate-500">
            Both parents and the player can each get a copy. Label each address with a name so you can choose who
            receives each email — a progress report to parents, a payment reminder to just the paying parent, and so on.
          </p>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Primary email label (e.g. Mom)" name="emailLabel" defaultValue={p.emailLabel ?? ""} />
              <div className="hidden sm:block" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Additional email" name="email2" type="email" defaultValue={p.email2 ?? ""} />
              <Field label="Its label (e.g. Dad)" name="email2Label" defaultValue={p.email2Label ?? ""} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Additional email" name="email3" type="email" defaultValue={p.email3 ?? ""} />
              <Field label="Its label (e.g. Player)" name="email3Label" defaultValue={p.email3Label ?? ""} />
            </div>
          </div>
        </div>

        <div className="grid gap-4 border-t border-slate-100 pt-4 sm:grid-cols-2">
          <Select label="Division" name="divisionId" defaultValue={reg.divisionId ?? ""}
            options={[{ value: "", label: "— Unassigned —" }, ...reg.season!.divisions.map((d) => ({ value: d.id, label: d.name }))]} />
          <Select label="Status" name="status" defaultValue={reg.status} options={STATUSES.map((s) => ({ value: s, label: s }))} />
          <Field label="Skill level" name="skillLevel" defaultValue={reg.skillLevel ?? ""} />
          <div>
            <label className="label">
              DUPR rating <span className="font-normal text-slate-400">(shows on the team)</span>
              {p.duprRating != null && (p.duprVerified
                ? <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700">✓ Verified</span>
                : <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700">Self-reported</span>)}
            </label>
            <input name="duprRating" type="number" step="0.001" min="2" max="8" inputMode="decimal" className="input" defaultValue={p.duprRating != null ? String(p.duprRating) : ""} placeholder="e.g. 3.75" />
            <p className="mt-0.5 text-xs text-slate-400">Saving here marks it verified. Players&apos; self-reported ratings stay &quot;self-reported&quot; until a coach or admin confirms.</p>
          </div>
          <Field label="DUPR ID (optional)" name="duprId" defaultValue={p.duprId ?? ""} />
          <Field label="Program interest" name="programInterest" defaultValue={reg.programInterest ?? ""} />
          <Field label="Practice time pref" name="practiceTimePref" defaultValue={reg.practiceTimePref ?? ""} />
          <Field label="Schedule" name="schedule" defaultValue={reg.schedule ?? ""} />
          <Field label="Days that don't work" name="daysThatDontWork" defaultValue={reg.daysThatDontWork ?? ""} />
          <div className="sm:col-span-2">
            <label className="label">Notes / partner requests / comments</label>
            <textarea name="partnerRequests" rows={2} className="input" defaultValue={reg.partnerRequests ?? ""} />
          </div>
        </div>

        {/* Intake & preferences — editable */}
        <div className="border-t border-slate-100 pt-4">
          <h3 className="mb-3 text-sm font-semibold text-slate-700">Intake &amp; preferences</h3>
          <div className="grid gap-4 sm:grid-cols-3">
            {[1, 2, 3].map((rank) => (
              <div key={rank}>
                <label className="label">Location #{rank}</label>
                <select name={`locationPref${rank}`} defaultValue={currentMarkets[rank - 1] ?? ""} className="input">
                  <option value="">—</option>
                  {marketOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
            ))}
          </div>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field label="Per-class rate ($)" name="perClassRate" type="number" defaultValue={dollars(reg.perClassRateCents)} />
            <Field label="Enrollment fee ($)" name="enrollmentFee" type="number" defaultValue={dollars(reg.enrollmentFeeCents)} />
            <Field label="Source status" name="sourceStatus" defaultValue={reg.sourceStatus ?? ""} />
            <Field label="Submitted date" name="submittedAt" type="date" defaultValue={reg.submittedAt ? reg.submittedAt.toISOString().slice(0, 10) : ""} />
            <Field label="Stripe customer ID" name="stripeCustomerId" defaultValue={p.stripeCustomerId ?? ""} />
            <Field label="Stripe subscription ID" name="stripeSubscriptionId" defaultValue={reg.stripeSubscriptionId ?? ""} />
          </div>
          <label className="mt-4 flex items-center gap-2 text-sm">
            <input type="checkbox" name="waiverSigned" defaultChecked={!!p.waiverSignedAt} />
            <span>Waiver on file{p.waiverSignedAt ? ` (signed ${formatDate(p.waiverSignedAt)})` : ""}</span>
          </label>
        </div>

        <button type="submit" className="btn-primary">Save changes</button>
      </form>

      {/* Waiver request — email a no-login signing link to the player/parent. */}
      <div className="card space-y-3">
        <div>
          <h2 className="font-semibold text-slate-900">Participation waiver</h2>
          <p className="text-sm text-slate-500">
            {p.waiverSignedAt
              ? `On file — signed ${formatDate(p.waiverSignedAt)}.`
              : p.isMinor
                ? "Not on file. Sends a link for a parent/guardian to sign on this minor's behalf."
                : "Not on file. Sends the player a link to complete their waiver."}
          </p>
        </div>
        <form method="POST" action="/api/console/registrations" className="space-y-3">
          <input type="hidden" name="ticket" value={ticket} />
          <input type="hidden" name="op" value="sendWaiver" />
          <input type="hidden" name="personId" value={p.id} />
          <input type="hidden" name="registrationId" value={reg.id} />
          <RecipientChecklist person={p} guardian={guardian} purpose={p.isMinor ? "report" : "all"} legend="Send the signing link to" />
          <button className="btn-secondary text-sm">
            {p.waiverSignedAt ? "Resend waiver link" : "Send waiver request"}
          </button>
        </form>
      </div>

      {raw && (
        <details className="card">
          <summary className="cursor-pointer font-semibold text-slate-900">Original enrollment data ({Object.keys(raw).length} fields)</summary>
          <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            {Object.entries(raw).map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3 border-b border-slate-50 py-1">
                <dt className="text-slate-400">{k}</dt>
                <dd className="text-right text-slate-700">{String(v) || "—"}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}

      {/* Danger zone — remove THIS registration. When the player holds another
          registration in the same season (a duplicate signup, e.g. the same
          person registered in two divisions), the delete keeps their team
          placement, payments, and waiver — those live on the person, not the
          registration — so it cleanly clears the extra without disturbing the
          real one. Only when this is their sole registration in the season does
          the delete also pull them off their team. */}
      {(() => {
        const otherSameSeason = sharedRegs.filter((r) => r.seasonId === reg.seasonId);
        const isDuplicate = otherSameSeason.length > 0;
        const divLabel = reg.division?.name ? `${reg.division.name} ` : "";
        return (
          <div className="card border border-rose-200">
            <h2 className="font-semibold text-rose-700">Remove {isDuplicate ? "this duplicate registration" : "registration"}</h2>
            {isDuplicate ? (
              <p className="mt-1 text-sm text-slate-600">
                Deletes {p.firstName}&apos;s {divLabel}registration for {reg.season?.name ?? "this season"}. Because they also
                have {otherSameSeason.length === 1 ? "another registration" : `${otherSameSeason.length} other registrations`} this
                season ({otherSameSeason.map((r) => r.division?.name ?? "—").join(", ")}), this <strong>keeps</strong> their
                account, waiver, payments, and their team placement{membership?.team ? ` on “${membership.team.name}”` : ""} — it
                only removes the extra signup. This can&apos;t be undone.
              </p>
            ) : (
              <p className="mt-1 text-sm text-slate-600">
                Deletes this {reg.season?.name ?? "season"} registration and removes {p.firstName} from
                {membership?.team ? ` “${membership.team.name}.”` : " any team in this season."} Their account,
                waiver, and any payment history are kept. This can&apos;t be undone.
              </p>
            )}
            <div className="mt-3">
              <ConfirmSubmit
                action="/api/console/registrations"
                fields={{ ticket, op: "deleteRegistration", registrationId: reg.id, personId: p.id }}
                confirm={
                  isDuplicate
                    ? `Remove ${p.firstName} ${p.lastName}'s duplicate ${divLabel}registration? Their team spot, payments, and waiver stay. This can't be undone.`
                    : `Remove ${p.firstName} ${p.lastName}'s registration${membership?.team ? ` and take them off “${membership.team.name}”` : ""}? This can't be undone.`
                }
                label={isDuplicate ? "Remove duplicate registration" : "Remove registration"}
                className="rounded-lg bg-rose-600 px-3 py-2 text-sm font-semibold text-white hover:bg-rose-700"
              />
            </div>
            {/* Full removal for a withdrawn player: refund + cancel any plan, then
                delete their registration, placement, payments, and apparel so they
                disappear from every list. Keeps only an empty account record. */}
            <div className="mt-4 border-t border-rose-100 pt-4">
              <p className="text-sm font-medium text-rose-700">No longer participating — remove everything</p>
              <p className="mt-1 text-sm text-slate-600">
                Refunds anything collected, cancels any payment plan, and <strong>deletes</strong> {p.firstName}&apos;s
                registration, team spot, season-fee &amp; apparel payments, and apparel orders for {reg.season?.name ?? "this season"}.
                They&apos;ll drop off every roster and payment list. This can&apos;t be undone.
              </p>
              <div className="mt-3">
                <ConfirmSubmit
                  action="/api/console/registrations"
                  fields={{ ticket, op: "removePlayerEntirely", registrationId: reg.id, personId: p.id }}
                  confirm={`Remove ${p.firstName} ${p.lastName} ENTIRELY? This refunds & cancels any plan and deletes their registration, payments, and apparel for ${reg.season?.name ?? "this season"}. This can't be undone.`}
                  label="Refund & remove player entirely"
                  className="rounded-lg bg-rose-700 px-3 py-2 text-sm font-semibold text-white hover:bg-rose-800"
                />
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

function Field({ label, name, type = "text", defaultValue }: { label: string; name: string; type?: string; defaultValue?: string }) {
  return (
    <div>
      <label className="label" htmlFor={name}>{label}</label>
      <input id={name} name={name} type={type} defaultValue={defaultValue} className="input" />
    </div>
  );
}

function Select({ label, name, defaultValue, options }: { label: string; name: string; defaultValue?: string; options: { value: string; label: string }[] }) {
  return (
    <div>
      <label className="label" htmlFor={name}>{label}</label>
      <select id={name} name={name} defaultValue={defaultValue} className="input">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
}

