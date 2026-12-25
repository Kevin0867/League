import Link from "next/link";
import { Attachment } from "@/components/Attachment";
import { MediaAttach } from "@/components/MediaAttach";
import { requireUser } from "@/lib/rbac";
import { prisma } from "@/lib/db";
import { StatusBadge } from "@/components/StatusBadge";
import { formatCents } from "@/lib/money";
import { mintConsoleTicket } from "@/lib/auth";
import { NOTICE_DAYS } from "@/lib/domain/availability";
import { MessageFrame } from "@/components/MessageFrame";
import { ROTATION_TYPE } from "@/lib/domain/rotation";
import { formatTime12, fixtureWhen, formatDate, formatStamp, formatSessionDay, phoenixDateInput } from "@/lib/time";
import { STAFF_ONLY_TRIGGERS } from "@/lib/messaging";
import { Notice } from "@/components/Notice";
import { ImageUploadForm } from "@/components/ImageUploadForm";
import { PayButtons } from "./PayButtons";
import { INSTALLMENT_INTERVAL_DAYS, installmentChargeDates, planChargeDates } from "@/lib/payments/receipt";
import { decryptField } from "@/lib/crypto";
import { PortalPersonForm, type PortalPerson } from "@/components/PortalPersonForm";
import { CopyLink } from "@/components/CopyLink";
import { appUrl } from "@/lib/stripe";
import { signWaiverToken } from "@/lib/domain/waiverRenewal";
import { ensureFamilyCalendarToken } from "@/lib/domain/familyCalendar";
import { feeStateOf } from "@/lib/domain/feeStatus";
import { playerSubSessions } from "@/lib/domain/subbing";
import { SubbingList } from "@/components/SubbingList";

const PAY_ERRORS: Record<string, { title: string; detail: string }> = {
  notfound: { title: "We couldn't find that invoice", detail: "The payment link may be out of date. Refresh the page and try again, or contact us if it persists." },
  auth: { title: "That invoice isn't on your account", detail: "You can only pay invoices for your own household. Please contact us if you think this is a mistake." },
  stripe: { title: "Checkout couldn't start", detail: "Our payment provider didn't respond. No charge was made. Please try again in a moment — if it keeps happening, contact us and we'll help." },
};

export const dynamic = "force-dynamic";

export default async function PortalHome({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const session = await requireUser();
  const ticket = await mintConsoleTicket();

  // The logged-in adult, plus any dependents they manage.
  const me = session.personId
    ? await prisma.person.findUnique({
        where: { id: session.personId },
        include: { dependents: true },
      })
    : null;

  const peopleIds = [
    ...(me ? [me.id] : []),
    ...(me?.dependents.map((d) => d.id) ?? []),
  ];

  const registrations = peopleIds.length
    ? await prisma.registration.findMany({
        where: { personId: { in: peopleIds } },
        include: { person: true, division: true },
        orderBy: { submittedAt: "desc" },
      })
    : [];

  // Dates this household is subbing in for (added as a one-date sub) — shown up
  // top so a sub sees where to be, with directions, even though they're not on
  // the team roster.
  const subbing = await playerSubSessions(peopleIds);

  const memberships = peopleIds.length
    ? await prisma.teamMember.findMany({
        where: { personId: { in: peopleIds } },
        include: {
          team: { include: { coach: { include: { person: true } }, facility: true } },
          person: true,
        },
      })
    : [];

  // Match a fee to this household whether they PAID it (partyId) or are COVERED
  // by it (coveredPersonIds) — a minor's fee is billed to a guardian, and after
  // an account merge/cleanup the payer may be a different person than the one
  // logging in. This mirrors how the console decides "paid", so the two agree.
  //
  // A minor logging in with their OWN login would otherwise miss the fee their
  // guardian paid for them (partyId = guardian), and wrongly show as unpaid — so
  // include the guardian in the fee lookup.
  const paymentPeopleIds = [...peopleIds, ...(me?.guardianId ? [me.guardianId] : [])];
  const payments = paymentPeopleIds.length
    ? await prisma.payment.findMany({
        where: {
          direction: "IN",
          OR: [
            { partyId: { in: paymentPeopleIds } },
            ...paymentPeopleIds.map((id) => ({ coveredPersonIds: { array_contains: id } })),
          ],
        },
        orderBy: { createdAt: "desc" },
        include: { season: { select: { installmentDays: true } } },
      })
    : [];
  // An active 3-payment plan (first installment in) is PENDING but NOT "due" —
  // it auto-charges on schedule, so it must never show as a balance owed with a
  // "pay now" button (that's how a player on a plan was told to pay $495 again).
  // Split it out and show it as a plan-status card instead. Mirrors the console's
  // feeStateOf so the portal and admin agree.
  const isActiveSub = (p: (typeof payments)[number]) => feeStateOf(p) === "subscription";
  const subscriptionPayments = payments.filter((p) => p.status === "PENDING" && isActiveSub(p));
  // Outstanding fees drive a top-of-page call to action; the rest is history.
  const outstandingPayments = payments.filter((p) => (p.status === "REQUESTED" || p.status === "PENDING") && !isActiveSub(p));
  const failedPayments = payments.filter((p) => p.status === "FAILED");
  const paymentHistory = payments.filter((p) => !["REQUESTED", "PENDING", "FAILED"].includes(p.status));
  // Whether to offer self-service billing (Stripe Billing Portal): the family has
  // a payment plan, a saved card for lessons, a stored Stripe customer, or a
  // failed charge to fix. Cheap signals only — the route resolves the real
  // customer and errors gracefully if there's nothing on file.
  const hasBilling =
    payments.some((p) => !!p.stripeSubscriptionId) ||
    failedPayments.length > 0 ||
    !!me?.stripeCustomerId ||
    (peopleIds.length > 0 && (await prisma.lessonSeries.count({ where: { clientId: { in: peopleIds }, stripeCustomerId: { not: null }, status: "ACTIVE" } })) > 0);
  const totalOutstanding = outstandingPayments.reduce((s, p) => s + p.amountCents, 0);
  const totalPaid = paymentHistory.filter((p) => p.status === "PAID").reduce((s, p) => s + p.amountCents, 0);
  // Match a payment-request announcement to the person's outstanding fee so the
  // announcement itself is clickable to pay.
  const outstandingByPerson = new Map(outstandingPayments.filter((p) => p.partyId).map((p) => [p.partyId as string, p]));

  // Upcoming league fixtures for the household's teams (§14 — 7-day notice + 48h).
  const teamIds = memberships.map((m) => m.teamId);

  // Calendar subscription feed for this household (practices & matches) — so a
  // family can add their player's schedule to Apple/Google Calendar.
  let calFeedUrl: string | null = null;
  let calWebcalUrl: string | null = null;
  if (memberships.length > 0 && session.personId) {
    const calToken = await ensureFamilyCalendarToken(session.personId);
    calFeedUrl = `${appUrl()}/api/calendar/${calToken}`;
    calWebcalUrl = calFeedUrl.replace(/^https?:\/\//, "webcal://");
  }

  // The next practice date per team, for a glance on each team card.
  const nextPracticeByTeam = new Map<string, { date: Date; startTime: string }>();
  if (teamIds.length) {
    const todayStr = phoenixDateInput(new Date());
    const ups = await prisma.session.findMany({
      where: { teams: { some: { teamId: { in: teamIds } } }, type: "PRACTICE", status: { in: ["SCHEDULED", "RESCHEDULED"] } },
      orderBy: { date: "asc" },
      select: { date: true, startTime: true, teams: { select: { teamId: true } } },
    });
    for (const s of ups) {
      if (phoenixDateInput(s.date) < todayStr) continue;
      for (const t of s.teams) {
        if (teamIds.includes(t.teamId) && !nextPracticeByTeam.has(t.teamId)) {
          nextPracticeByTeam.set(t.teamId, { date: s.date, startTime: s.startTime });
        }
      }
    }
  }

  const now = new Date();
  const horizon = new Date(now.getTime() + NOTICE_DAYS * 24 * 60 * 60 * 1000);
  const fixtures = teamIds.length
    ? await prisma.fixture.findMany({
        where: {
          status: { in: ["SCHEDULED", "CONFIRMED", "RESCHEDULED"] },
          // Match times are stored as Phoenix wall time, so compare whole days: a
          // match stays listed all through its own day.
          scheduledAt: { gte: new Date(`${phoenixDateInput(now)}T00:00:00Z`), lte: horizon },
          OR: [{ homeTeamId: { in: teamIds } }, { awayTeamId: { in: teamIds } }],
        },
        include: {
          homeTeam: true, awayTeam: true, facility: true,
          confirmations: { where: { personId: { in: peopleIds } } },
        },
        orderBy: { scheduledAt: "asc" },
      })
    : [];

  // Which household member is on each fixture's team?
  const memberByTeam = new Map(memberships.map((m) => [m.teamId, m.person]));

  // Search announcements by subject or body when a term is present.
  const annQ = (sp.q ?? "").trim();
  const inbox = peopleIds.length
    ? await prisma.messageRecipient.findMany({
        // Only in-app announcements belong in the portal inbox; email-only
        // sends (e.g. fee-request resends) deliver by email without cluttering it.
        // Staff-only coordination (sub requests, coach scheduling) is filtered out
        // so it never shows to a family — even a coach who is also a parent.
        where: {
          personId: { in: peopleIds },
          message: {
            channels: { contains: "IN_APP" },
            OR: [{ triggerType: null }, { triggerType: { notIn: [...STAFF_ONLY_TRIGGERS] } }],
            ...(annQ ? { AND: [{ OR: [{ subject: { contains: annQ, mode: "insensitive" } }, { body: { contains: annQ, mode: "insensitive" } }] }] } : {}),
          },
        },
        include: { message: { include: { sender: { select: { personId: true, person: { select: { firstName: true, lastName: true } } } } } } },
        orderBy: { message: { sentAt: "desc" } },
        take: annQ ? 100 : 20,
      })
    : [];
  const unread = inbox.filter((r) => !r.readAt).length;

  // One waiver covers the whole household — a parent signing once signs for
  // themselves and every player they manage. Show the prompt whenever anyone in
  // the household is unsigned, and give a signing link keyed to the account
  // holder (the root) so a single signature clears everyone.
  const household = me ? [me, ...me.dependents] : [];
  const waiverUnsigned = household.filter((p) => !p.waiverSignedAt);
  const waiverOutstanding = waiverUnsigned.length > 0;
  const waiverSignHref = me
    ? `/waiver/sign?token=${encodeURIComponent(await signWaiverToken(me.id))}&next=${encodeURIComponent("/portal?waiver=signed")}`
    : "#";

  return (
    <div className="space-y-6">
      {/* Family equipment discount — links out to the shop. */}
      <a
        href="https://purepickleball.com/shop/"
        target="_blank"
        rel="noopener noreferrer"
        className="block rounded-xl bg-blue-600 px-5 py-4 text-white shadow-sm transition hover:bg-blue-700"
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-base font-bold">Players and family members get 30% off equipment</div>
            <div className="mt-0.5 text-sm text-blue-100">Click here to start shopping — use code <span className="font-semibold text-white">PURE30</span> at checkout.</div>
          </div>
          <span className="shrink-0 rounded-full bg-white px-4 py-2 text-sm font-bold text-blue-700">Shop →</span>
        </div>
      </a>

      <div>
        <h1 className="text-2xl font-bold text-slate-900">Welcome, {session.name.split(" ")[0]}</h1>
        <p className="text-slate-500">Your season at a glance.</p>
      </div>

      {/* Book a private lesson or clinic — a prominent CTA straight to the form. */}
      <Link
        href="/portal/lessons"
        className="block rounded-xl border border-emerald-200 bg-emerald-50 px-5 py-4 shadow-sm transition hover:bg-emerald-100"
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-base font-bold text-emerald-900">Book a private lesson or clinic</div>
            <div className="mt-0.5 text-sm text-emerald-700">One-on-one, semi-private, or a clinic — pick the type, a coach, and a time.</div>
          </div>
          <span className="shrink-0 rounded-full bg-emerald-600 px-4 py-2 text-sm font-bold text-white">Book →</span>
        </div>
      </Link>

      {/* You're subbing — where to be, when, and directions (in next-practice order). */}
      <SubbingList sessions={subbing} />

      {/* Team Calendar — practices/events + let the team know if you can't make it. */}
      {teamIds.length > 0 && (
        <Link
          href={`/portal/team/${teamIds[0]}/calendar`}
          className="block rounded-xl border border-brand-200 bg-white px-5 py-4 shadow-sm transition hover:bg-brand-50"
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-base font-bold text-slate-900">📅 Team Calendar</div>
              <div className="mt-0.5 text-sm text-slate-500">Notify the team if you can&apos;t make a practice.</div>
            </div>
            <span className="shrink-0 text-brand-600">→</span>
          </div>
        </Link>
      )}

      {/* Leave feedback — a note for the office and/or the coach, with optional media. */}
      <Link
        href="/portal/feedback"
        className="block rounded-xl border border-brand-200 bg-white px-5 py-4 shadow-sm transition hover:bg-brand-50"
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-base font-bold text-slate-900">💬 Leave feedback</div>
            <div className="mt-0.5 text-sm text-slate-500">Share how it&apos;s going or a shout-out for your coach — add a photo or video too.</div>
          </div>
          <span className="shrink-0 text-brand-600">→</span>
        </div>
      </Link>

      {sp.ok === "info" && <Notice kind="success" title="Saved">Your details are updated.</Notice>}
      {sp.waiver === "signed" && <Notice kind="success" title="Waiver signed">Thank you — the waiver is on file for your whole household.</Notice>}
      {sp.msgreply === "1" && <Notice kind="success" title="Reply sent">The sender got your reply in their inbox and by text.</Notice>}
      {sp.msgreply && sp.msgreply !== "1" && (
        <Notice kind="error" title="Couldn't send reply">{sp.msgreply === "nosender" ? "That message was automated — there's no one to reply to." : "Please try again."}</Notice>
      )}

      {sp.payerr && PAY_ERRORS[sp.payerr] && (
        <Notice kind="error" title={PAY_ERRORS[sp.payerr].title}>{PAY_ERRORS[sp.payerr].detail}</Notice>
      )}
      {sp.paid && <Notice kind="success" title="You're all set">This fee is already paid — thank you!</Notice>}
      {sp.ok === "billing" && <Notice kind="success" title="Billing updated">Your payment details were saved. Upcoming charges will use your updated card.</Notice>}
      {sp.err === "nocard" && <Notice kind="error" title="Nothing to manage yet">We don&apos;t have a saved card or payment plan on file for your household. When you pay a fee and choose a plan, you&apos;ll be able to manage your card here.</Notice>}
      {sp.err === "billing" && <Notice kind="error" title="Couldn't open billing">We couldn&apos;t open the billing page just now. Please try again, or contact us and we&apos;ll help.</Notice>}
      {failedPayments.length > 0 && (
        <Notice kind="error" title="A payment didn't go through">
          Your last payment attempt was unsuccessful (often an expired card or a bank decline). No place is lost — please try again below, or update your card now. If it keeps failing, contact us and we&apos;ll sort it out.
          <form method="POST" action="/api/portal" className="mt-3">
            <input type="hidden" name="ticket" value={ticket} />
            <input type="hidden" name="op" value="billingPortal" />
            <button className="btn-primary">Update payment method</button>
          </form>
        </Notice>
      )}

      {/* Balance summary — one clear figure for the household */}
      {outstandingPayments.length > 0 && (
        <div className="card border-l-4 border-brand-500">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">Balance due</div>
              <div className="text-3xl font-extrabold text-slate-900">{formatCents(totalOutstanding)}</div>
              {totalPaid > 0 && <div className="mt-0.5 text-xs text-slate-400">{formatCents(totalPaid)} paid so far</div>}
            </div>
          </div>
        </div>
      )}

      {/* Self-service billing — update card, view invoices, manage a payment plan.
          Only shown when there's something on file (a plan, saved card, or a
          failed charge to fix). */}
      {hasBilling && failedPayments.length === 0 && (
        <div className="card flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-slate-800">Payment method &amp; billing</div>
            <p className="mt-0.5 text-sm text-slate-500">Update your card, view receipts, or manage your payment plan — handled securely by Stripe.</p>
          </div>
          <form method="POST" action="/api/portal">
            <input type="hidden" name="ticket" value={ticket} />
            <input type="hidden" name="op" value="billingPortal" />
            <button className="btn-secondary whitespace-nowrap">Manage billing</button>
          </form>
        </div>
      )}

      {waiverOutstanding && (
        <div className="card border-l-4 border-amber-400">
          <p className="text-sm font-medium text-amber-800">Waiver outstanding</p>
          <p className="mt-1 text-sm text-slate-600">
            A signed waiver is required before appearing on a court-ready roster.
            {me && me.dependents.length > 0
              ? ` One waiver covers your whole household — signing once signs for you and ${me.dependents.length === 1 ? "your player" : "all your players"}: ${waiverUnsigned.map((p) => p.firstName).join(", ")}.`
              : ""}
          </p>
          <Link href={waiverSignHref} className="btn-primary mt-3 inline-flex text-sm">
            {me && me.dependents.length > 0 ? "Sign the household waiver" : "Sign the waiver"}
          </Link>
        </div>
      )}

      {sp.imgok && <Notice kind="success" title="Photo saved">Looks great — the photo is updated.</Notice>}
      {sp.imgerr && <Notice kind="error" title="Couldn't upload the photo">{decodeURIComponent(sp.imgerr)}</Notice>}

      {/* My household — photo, contact, emergency & medical for the account
          holder and each player they manage. Editable by the family themselves. */}
      {me && (
        <section className="card">
          <h2 className="font-semibold text-slate-900">My details {me.dependents.length ? "& players" : ""}</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Keep your {me.dependents.length ? "household's" : ""} contact, emergency contacts, and medical info current — and add a photo (it shows on the team roster).
          </p>
          <div className="mt-3 space-y-3">
            {[me, ...me.dependents].map((person) => {
              const pp: PortalPerson = {
                id: person.id,
                firstName: person.firstName,
                lastName: person.lastName,
                email: person.email ?? "",
                phone: person.phone ?? "",
                address: decryptField(person.address) ?? "",
                dob: person.dob ? new Date(person.dob).toISOString().slice(0, 10) : "",
                emergencyName: decryptField(person.emergencyName) ?? "",
                emergencyRelation: decryptField(person.emergencyRelation) ?? "",
                emergencyPhone: decryptField(person.emergencyPhone) ?? "",
                emergencyName2: decryptField(person.emergencyName2) ?? "",
                emergencyRelation2: decryptField(person.emergencyRelation2) ?? "",
                emergencyPhone2: decryptField(person.emergencyPhone2) ?? "",
                medical: decryptField(person.medicalNotes) ?? "",
              };
              return (
                <div key={person.id} className="border-t border-slate-100 pt-3 first:border-0 first:pt-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-slate-700">{person.firstName} {person.lastName}</span>
                    <ImageUploadForm
                      ticket={ticket}
                      personId={person.id}
                      returnTo="/portal"
                      currentUrl={person.imageUrl}
                      name={`${person.firstName} ${person.lastName}`}
                      capture
                      label="Add / change photo"
                    />
                  </div>
                  <div className="mt-2">
                    <PortalPersonForm ticket={ticket} person={pp} isSelf={person.id === me.id} />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ── Pinned to the top: Payments, Registrations, Teams ── */}

      {/* Outstanding season fees — top-of-page call to action */}
      {outstandingPayments.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">
            {outstandingPayments.length > 1 ? "Season fees due" : "Season fee due"}
          </h2>
          <div className="space-y-3">
            {outstandingPayments.map((p) => (
              <div key={p.id} className="card border-l-4 border-brand-500 ring-1 ring-brand-100">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-lg font-bold text-slate-900">{formatCents(p.amountCents)}</div>
                    <div className="text-xs text-slate-500">
                      {p.description ?? p.category.replace(/_/g, " ")}
                      {p.installmentPlan ? " · 3-payment plan" : ""}
                    </div>
                  </div>
                  <PayButtons ticket={ticket} paymentId={p.id} amountCents={p.amountCents} />
                </div>
                <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
                  <p>
                    This is your season fee for playing on your team this season. Choose{" "}
                    <span className="font-medium">pay in full</span>, or the{" "}
                    <span className="font-medium">3-payment plan</span>. Secure checkout is hosted by Stripe —
                    we never see your card details.
                  </p>
                  <p className="mt-1.5">
                    <span className="font-medium">3-payment plan:</span>{" "}
                    {installmentChargeDates(new Date(), p.season?.installmentDays ?? INSTALLMENT_INTERVAL_DAYS).map((d, i) => (
                      <span key={i}>
                        {i > 0 ? " · " : ""}
                        {formatCents(Math.round(p.amountCents / 3))} on {i === 0 ? "today" : formatStamp(d)}
                      </span>
                    ))}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* On a payment plan — informational, no "pay now" (it auto-charges). */}
      {subscriptionPayments.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">Payment plan</h2>
          <div className="space-y-3">
            {subscriptionPayments.map((p) => {
              const total = p.installmentsTotal ?? 3;
              const per = Math.round(p.amountCents / total);
              const paid = p.installmentsPaid ?? 0;
              const remaining = Math.max(0, total - paid);
              const dates = planChargeDates(p, p.season?.installmentDays ?? INSTALLMENT_INTERVAL_DAYS);
              const nextDate = paid < total ? dates[paid] : null;
              return (
                <div key={p.id} className="card border-l-4 border-emerald-500">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-lg font-bold text-slate-900">You&apos;re on the {total}-payment plan</div>
                      <div className="text-xs text-slate-500">{p.description ?? p.category.replace(/_/g, " ")}</div>
                    </div>
                    <span className="inline-flex items-center rounded-full bg-emerald-100 px-3 py-1 text-sm font-semibold text-emerald-800">
                      {formatCents(per * paid)} paid
                    </span>
                  </div>
                  <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                    {paid} of {total} payments made{remaining > 0 ? `, ${remaining} to go` : ""}.
                    {nextDate
                      ? ` Your next payment of ${formatCents(per)} is scheduled for ${formatStamp(nextDate)} — it's charged automatically, so there's nothing you need to do.`
                      : " All payments complete. Thank you!"}
                  </p>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Placement / registration status */}
      <section>
        <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">Registrations</h2>
        <div className="space-y-3">
          {registrations.length === 0 && (
            <div className="card text-sm text-slate-500">
              No registrations yet.{" "}
              <Link href="/open-spots" className="btn-link">Register for the season →</Link>
            </div>
          )}
          {registrations.map((r) => (
            <div key={r.id} className="card">
              <div className="flex items-center justify-between">
                <div>
                  <div className="font-semibold text-slate-800">{r.person.firstName} {r.person.lastName}</div>
                  <div className="text-sm text-slate-500">{r.division?.name ?? "Awaiting placement"}</div>
                </div>
                <StatusBadge status={r.status} />
              </div>
              {r.status !== "ASSIGNED" && (
                <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
                  You&apos;ll be placed on a team after the Week-1 assessment. We&apos;ll notify
                  you with your team, coach, location, day, and time — then request payment.
                </p>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Teams */}
      {memberships.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">My teams</h2>

          {/* Calendar subscription — practices & matches stay in sync on the
              family's phone. */}
          {calFeedUrl && (
            <div className="card mb-3">
              <h3 className="font-semibold text-slate-900">📅 Add the schedule to your calendar</h3>
              <p className="mt-0.5 text-sm text-slate-500">Subscribe once and your player&apos;s practices &amp; matches stay in sync automatically.</p>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {calWebcalUrl && (
                  <a href={calWebcalUrl} className="flex min-h-[48px] items-center justify-center rounded-xl bg-brand-600 px-4 py-3 text-sm font-semibold text-white active:bg-brand-700">Add to phone (Apple)</a>
                )}
                <a href={calFeedUrl} className="flex min-h-[48px] items-center justify-center rounded-xl bg-slate-100 px-4 py-3 text-sm font-semibold text-slate-700 active:bg-slate-200">Download .ics</a>
              </div>
              <div className="mt-3">
                <p className="mb-1 text-xs text-slate-500">Google Calendar → Settings → Add calendar → <span className="font-medium">From URL</span>, then paste:</p>
                <CopyLink value={calFeedUrl} />
              </div>
            </div>
          )}

          <div className="space-y-3">
            {memberships.map((m) => (
              <div key={m.id} className="card">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-slate-800">{m.team.name}</div>
                  <Link href={`/portal/team/${m.teamId}`} className="btn-link">
                    View team →
                  </Link>
                </div>
                <dl className="mt-2 grid grid-cols-2 gap-2 text-sm text-slate-600">
                  <div><dt className="text-xs text-slate-500">Coach</dt><dd>{m.team.coach ? `${m.team.coach.person.firstName} ${m.team.coach.person.lastName}` : "TBA"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Location</dt><dd>{m.team.facility?.name ?? "TBA"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Day / time</dt><dd>{m.team.dayOfWeek ?? "TBA"} {formatTime12(m.team.startTime)}</dd></div>
                  <div><dt className="text-xs text-slate-500">Player</dt><dd>{m.person.firstName}</dd></div>
                </dl>
                {(() => {
                  const f = m.team.facility;
                  if (!f) return null;
                  const addr = f.exactAddress || f.crossStreets || f.generalArea || null;
                  const q = f.exactAddress || [f.crossStreets, f.generalArea, f.market].filter(Boolean).join(" ") || f.name;
                  if (!addr && !q) return null;
                  return (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
                      <span className="text-slate-600">{addr ?? f.name}</span>
                      <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`} target="_blank" rel="noreferrer" className="btn-chip-brand shrink-0">Directions →</a>
                    </div>
                  );
                })()}
                {nextPracticeByTeam.get(m.teamId) && (
                  <div className="mt-2 rounded-lg bg-brand-50 px-3 py-2 text-sm text-brand-800">
                    <span className="font-semibold">Next practice:</span> {formatSessionDay(nextPracticeByTeam.get(m.teamId)!.date, "long")} · {formatTime12(nextPracticeByTeam.get(m.teamId)!.startTime)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── Announcements ── */}
      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-slate-400">
            Announcements
            {unread > 0 && <span className="badge bg-brand-100 text-brand-800">{unread} new</span>}
          </h2>
          {inbox.length > 0 && (
            <div className="flex items-center gap-3">
              {unread > 0 && (
                <form method="POST" action="/api/portal">
                  <input type="hidden" name="ticket" value={ticket} />
                  <input type="hidden" name="op" value="markAllMessagesRead" />
                  <button className="btn-chip-brand">Mark all read</button>
                </form>
              )}
              {inbox.some((r) => r.readAt) && (
                <form method="POST" action="/api/portal">
                  <input type="hidden" name="ticket" value={ticket} />
                  <input type="hidden" name="op" value="clearReadMessages" />
                  <button className="btn-chip-muted">Clear read</button>
                </form>
              )}
            </div>
          )}
        </div>
        {/* Search announcements by subject or text. */}
        <form method="GET" action="/portal" className="mb-2 flex gap-2">
          <input type="search" name="q" defaultValue={annQ} placeholder="Search announcements…" className="input flex-1" aria-label="Search announcements" />
          <button className="btn-secondary text-sm">Search</button>
          {annQ && <Link href="/portal" className="btn-back">Clear</Link>}
        </form>
        {annQ && <p className="mb-2 text-xs text-slate-500">{inbox.length} result{inbox.length === 1 ? "" : "s"} for &ldquo;{annQ}&rdquo;.</p>}
        {inbox.length === 0 ? (
          <div className="card text-sm text-slate-500">{annQ ? "No announcements match that search." : "No messages yet."}</div>
        ) : (
          <div className="space-y-2">
            {inbox.map((r) => {
              const pay = r.message.triggerType === "PAYMENT_REQUEST" && r.message.audienceRef
                ? outstandingByPerson.get(r.message.audienceRef)
                : null;
              return (
                <div key={r.id} id={`msg-${r.id}`} className={`card scroll-mt-20 ${!r.readAt ? "bg-brand-50 ring-2 ring-brand-300" : ""}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-800">{r.message.subject ?? "Message from PURE Academy"}</div>
                      <div className="mt-0.5 text-xs text-slate-400">
                        {formatDate(r.message.sentAt)} · {r.message.channels.replace(/,/g, ", ")}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <form method="POST" action="/api/portal">
                        <input type="hidden" name="ticket" value={ticket} />
                        <input type="hidden" name="op" value={r.readAt ? "markMessageUnread" : "markMessageRead"} />
                        <input type="hidden" name="recipientId" value={r.id} />
                        <button className="btn-ghost text-xs whitespace-nowrap">{r.readAt ? "Mark unread" : "Mark read"}</button>
                      </form>
                      <form method="POST" action="/api/portal">
                        <input type="hidden" name="ticket" value={ticket} />
                        <input type="hidden" name="op" value="deleteMessage" />
                        <input type="hidden" name="recipientId" value={r.id} />
                        <button className="btn-chip-danger">Delete</button>
                      </form>
                    </div>
                  </div>

                  {/* A payment-due announcement is clickable straight to checkout. */}
                  {pay && (
                    <Link href={`/pay/${pay.id}`} className="btn-primary mt-3 inline-flex text-sm">
                      Pay {formatCents(pay.amountCents)} now →
                    </Link>
                  )}

                  {/* Replicate the emailed notification in HTML when we have it. */}
                  {r.message.html ? (
                    <div className="mt-3">
                      <MessageFrame html={r.message.html} />
                    </div>
                  ) : (
                    <p className="mt-2 whitespace-pre-line text-sm text-slate-600">{r.message.body}</p>
                  )}
                  {r.message.attachmentUrl && <Attachment url={r.message.attachmentUrl} type={r.message.attachmentType} />}
                  {r.message.sender?.personId && r.message.sender.personId !== session.personId && (
                    <details className="mt-3 border-t border-slate-100 pt-2">
                      <summary className="cursor-pointer text-xs font-semibold text-brand-700">
                        Reply{r.message.sender.person ? ` to ${r.message.sender.person.firstName}` : ""} →
                      </summary>
                      <form method="POST" action="/api/messages" className="mt-2 space-y-2">
                        <input type="hidden" name="ticket" value={ticket} />
                        <input type="hidden" name="op" value="replyToMessage" />
                        <input type="hidden" name="broadcastMessageId" value={r.messageId} />
                        <input type="hidden" name="returnTo" value="/portal" />
                        <textarea name="body" rows={2} className="input" placeholder="Write your reply…" />
                        <MediaAttach label="Add a photo / video" />
                        <button className="btn-secondary text-sm">Send reply</button>
                      </form>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Upcoming matches — availability confirmation (§14) */}
      {fixtures.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">Upcoming matches</h2>
          <div className="space-y-3">
            {fixtures.map((f) => {
              const myTeamId = teamIds.find((id) => id === f.homeTeamId || id === f.awayTeamId)!;
              const person = memberByTeam.get(myTeamId);
              if (!person) return null;
              const current = f.confirmations.find((c) => c.personId === person.id)?.status ?? "UNCONFIRMED";
              // A rotation match has a real start time, in Phoenix (UTC−7).
              const startsAt = f.scheduledAt.getTime() + (f.matchType === ROTATION_TYPE ? 7 * 3.6e6 : 0);
              const hoursOut = Math.round((startsAt - now.getTime()) / 3.6e6);
              return (
                <div key={f.id} className="card">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-slate-800">
                        {f.homeTeam?.name} <span className="text-slate-400">vs</span> {f.awayTeam?.name}
                      </div>
                      <div className="text-xs text-slate-400">
                        {fixtureWhen(f)} · {f.facility?.name ?? "location to come"} · {person.firstName}
                        {hoursOut <= 48 && hoursOut > 0 && <span className="ml-2 text-amber-600">confirm within {hoursOut}h</span>}
                      </div>
                      {f.matchType === ROTATION_TYPE && <Link href="/portal/matches" className="mt-1 inline-block text-xs font-medium text-brand-700 hover:underline">Line-up and scores →</Link>}
                    </div>
                    <div className="flex gap-2">
                      {["PLAYING", "NOT_PLAYING"].map((opt) => (
                        <form key={opt} method="POST" action="/api/portal">
                          <input type="hidden" name="ticket" value={ticket} />
                          <input type="hidden" name="op" value="confirmAvailability" />
                          <input type="hidden" name="fixtureId" value={f.id} />
                          <input type="hidden" name="personId" value={person.id} />
                          <input type="hidden" name="status" value={opt} />
                          <button
                            className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                              current === opt
                                ? opt === "PLAYING" ? "bg-emerald-600 text-white" : "bg-rose-600 text-white"
                                : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                            }`}
                          >
                            {opt === "PLAYING" ? "Playing" : "Not playing"}
                          </button>
                        </form>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Payment history (paid / refunded) */}
      {paymentHistory.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">Payment history</h2>
          <div className="space-y-3">
            {paymentHistory.map((p) => (
              <div key={p.id} className="card">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="font-medium text-slate-800">{formatCents(p.amountCents)}</div>
                    <div className="text-xs text-slate-400">
                      {p.description ?? p.category.replace(/_/g, " ")}
                      {p.installmentPlan ? " · monthly plan" : ""}
                    </div>
                  </div>
                  <StatusBadge status={p.status} />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
