"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { Logo, PadelLogo } from "@/components/Brand";
import { CommandPalette, CommandPaletteButton } from "@/components/CommandPalette";
import { AskBrett } from "@/components/AskBrett";
import type { Role } from "@/lib/enums";
import { ROLE_LABELS } from "@/lib/enums";

type NavItem = { href: string; label: string; roles?: Role[]; match?: string[] };
type NavSection = { title: string; items: NavItem[] };

const DASHBOARD: NavItem = { href: "/console", label: "Dashboard" };
// Coaches lead with "Today" — their day-of home (today's classes + check-in).
const TODAY: NavItem = { href: "/console/today", label: "Today", roles: ["COACH"] };

// Grouped into logical clusters so a first-time admin can find where a task
// lives instead of scanning one long flat list.
const SECTIONS: NavSection[] = [
  {
    title: "Season structure",
    items: [
      { href: "/console/setup", label: "Season Setup", roles: ["COO", "DIRECTOR"] },
      { href: "/console/calendar", label: "Season Calendar", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/season-plan", label: "Season Plan", roles: ["COO", "DIRECTOR"] },
      { href: "/console/registrations", label: "Registrations", roles: ["COO", "DIRECTOR"] },
      { href: "/console/import", label: "Import", roles: ["COO", "DIRECTOR"] },
    ],
  },
  {
    title: "Players & teams",
    items: [
      // One destination that opens on the Teams list, with Board / Pools as
      // in-page views — instead of three near-identically-named "board" routes.
      // Labeled "Teams" because that's the word admins look for.
      { href: "/console/teams", label: "Teams", roles: ["COO", "DIRECTOR", "COACH"], match: ["/console/pools", "/console/board", "/console/teams"] },
      { href: "/console/team-calendar", label: "Team calendar", roles: ["COO", "DIRECTOR", "COACH"], match: ["/console/team-calendar"] },
      { href: "/console/team-import", label: "Team import", roles: ["COO", "DIRECTOR"] },
      { href: "/console/requests", label: "Placement requests", roles: ["COO", "DIRECTOR"] },
      { href: "/console/photos", label: "Team Photos", roles: ["COO", "DIRECTOR"], match: ["/console/photos"] },
    ],
  },
  {
    title: "People",
    items: [
      { href: "/console/coaches", label: "Coaches", roles: ["COO", "DIRECTOR"], match: ["/console/coaches", "/console/coach-import"] },
      { href: "/console/coach-import", label: "Import coaches", roles: ["COO", "DIRECTOR"] },
      { href: "/console/matching", label: "Coach matching", roles: ["COO", "DIRECTOR"] },
      { href: "/console/writeups", label: "Write-ups", roles: ["COO", "DIRECTOR"], match: ["/console/writeups"] },
      { href: "/console/users", label: "Access", roles: ["COO", "DIRECTOR"] },
      { href: "/console/portal-access", label: "Portal access", roles: ["COO", "DIRECTOR"], match: ["/console/portal-access"] },
      { href: "/console/profile", label: "My Profile", roles: ["COACH"] },
      // Lesson setup/pricing — coaches edit their own; admins pick a coach. One
      // entry point for both so it's never buried.
      { href: "/console/profile/lessons", label: "Lesson pricing", roles: ["COO", "DIRECTOR", "COACH"], match: ["/console/profile/lessons"] },
      { href: "/console/writeups/mine", label: "My write-ups", roles: ["COACH"] },
    ],
  },
  {
    title: "Coaching",
    items: [
      { href: "/console/handbook", label: "Coaching Handbook", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/forms", label: "Player tracking documents", roles: ["COO", "DIRECTOR", "COACH"], match: ["/console/forms"] },
      { href: "/console/training", label: "Training Videos", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/incident-report", label: "Incident Report", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/sign-waiver", label: "Sign a Waiver", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/agreement", label: "My Agreement", roles: ["COACH"] },
      { href: "/console/agreements", label: "Agreements", roles: ["COO", "DIRECTOR"] },
    ],
  },
  {
    title: "Operations",
    items: [
      { href: "/console/facilities", label: "Facilities", roles: ["COO", "CEO", "DIRECTOR"] },
      { href: "/console/locations", label: "Locations", roles: ["COACH"] },
      { href: "/console/schedule", label: "Schedule", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/league", label: "League", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/championship", label: "Championship", roles: ["COO", "DIRECTOR"] },
      { href: "/console/ladder", label: "Ladder", roles: ["COO", "DIRECTOR"] },
      { href: "/console/acp", label: "ACP Entries", roles: ["COO", "DIRECTOR"] },
      { href: "/console/alacarte", label: "Private Lessons", roles: ["COO", "DIRECTOR"] },
      { href: "/console/open-spots", label: "Open Spots", roles: ["COO", "DIRECTOR"] },
      { href: "/console/subs", label: "Session Subs", roles: ["COO", "DIRECTOR"], match: ["/console/subs"] },
    ],
  },
  {
    title: "Money & comms",
    items: [
      { href: "/console/payments", label: "Payments", roles: ["COO", "CEO", "DIRECTOR"] },
      { href: "/console/apparel", label: "Apparel", roles: ["COO", "DIRECTOR"] },
      { href: "/console/sponsorships", label: "Sponsorships", roles: ["COO", "DIRECTOR"], match: ["/console/sponsorships"] },
      { href: "/console/inbox", label: "Inbox", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/announcements", label: "Messages", roles: ["COO", "DIRECTOR", "COACH"] },
      { href: "/console/lounge", label: "Coaches' Lounge", roles: ["ADMIN", "COO", "CEO", "DIRECTOR", "COACH"] },
      { href: "/console/messages", label: "Messaging", roles: ["COO", "DIRECTOR"] },
      { href: "/console/compliance", label: "Compliance", roles: ["COO", "DIRECTOR"] },
      { href: "/console/consent", label: "Consent log", roles: ["COO", "DIRECTOR"] },
      { href: "/console/feedback", label: "Feedback", roles: ["COO", "DIRECTOR"] },
      { href: "/console/stats", label: "Stats", roles: ["COO", "CEO", "DIRECTOR"], match: ["/console/stats"] },
      { href: "/console/pnl", label: "P&L", roles: ["COO", "CEO", "DIRECTOR"], match: ["/console/pnl"] },
      { href: "/console/reports", label: "Reports", roles: ["COO", "CEO", "DIRECTOR"] },
      { href: "/console/system", label: "System", roles: ["COO", "DIRECTOR"] },
      { href: "/console/organizations", label: "Mission Control", roles: ["COO", "DIRECTOR"], match: ["/console/organizations"] },
    ],
  },
];

export function ConsoleShell({
  role,
  roles,
  name,
  children,
  ask,
  unread = 0,
  announcements = 0,
  agreementAction = false,
  agreementsPending = 0,
  photoReview = 0,
  unreadHref = "/console/inbox",
}: {
  /** Primary role — used only for the sidebar badge label. */
  role: Role;
  /** Every role the user holds — drives nav visibility so a multi-role user
   *  (e.g. a parent who also coaches) sees the items for ALL their roles. */
  roles?: Role[];
  name: string;
  children: React.ReactNode;
  /** When present (admin only), floats the "Ask Brett" assistant on every page. */
  ask?: { ticket: string; configured: boolean } | null;
  /** Unread direct-message threads — drives the top banner + Inbox nav badge. */
  unread?: number;
  /** Unread broadcast announcements — drives its own banner + nav badge. */
  announcements?: number;
  /** Coach's agreement was returned for correction — flags "Needs attention"
   *  on the My Agreement nav item and a banner. */
  agreementAction?: boolean;
  /** Agreements signed by a coach and awaiting an admin countersignature —
   *  drives the Agreements nav badge + banner (admins only). */
  agreementsPending?: number;
  /** New team gallery uploads since the admin last opened the Team Photos page —
   *  drives the Team Photos nav badge (admins only). */
  photoReview?: number;
  /** Where the unread-DM banner links — the unread thread itself when there is
   *  one, so tapping it opens and marks it read (falls back to the inbox list). */
  unreadHref?: string;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const held = roles && roles.length ? roles : [role];
  // A coach who holds no admin role lands on Today and has no admin dashboard —
  // so the "Dashboard" link is hidden for them (it would just bounce to Today).
  const coachOnly = held.includes("COACH") && !held.some((r) => r === "ADMIN" || r === "COO" || r === "CEO" || r === "DIRECTOR");
  const roleVisible = (n: NavItem) => {
    if (!n.roles) return true;
    // Visible if the user holds ANY role the item allows.
    if (n.roles.some((r) => held.includes(r))) return true;
    // ADMIN inherits every admin-scoped item (any legacy admin role present).
    if (held.includes("ADMIN") && n.roles.some((r) => r === "COO" || r === "CEO" || r === "DIRECTOR")) return true;
    return false;
  };
  const sections = SECTIONS.map((s) => ({ title: s.title, items: s.items.filter(roleVisible) })).filter(
    (s) => s.items.length > 0
  );

  // A prefix matches the current path on an exact hit or a path boundary (so
  // /console/profile does NOT swallow /console/profile/lessons).
  const matchesPrefix = (p: string) => (p === "/console" ? pathname === "/console" : pathname === p || pathname.startsWith(p + "/"));
  // How specifically an item matches the current path (longest matching prefix,
  // across its href + any `match` paths); -1 if it doesn't match at all.
  const itemMatchLen = (item: NavItem) => {
    let best = -1;
    for (const p of [item.href, ...(item.match ?? [])]) if (matchesPrefix(p) && p.length > best) best = p.length;
    return best;
  };
  // Only the MOST specific matching item lights up, so /console/profile/lessons
  // highlights "Lesson pricing" alone, not "My Profile" too.
  const allNavItems = [TODAY, DASHBOARD, ...SECTIONS.flatMap((s) => s.items)];
  const bestMatchLen = Math.max(-1, ...allNavItems.map(itemMatchLen));
  const isActiveItem = (item: NavItem) => { const l = itemMatchLen(item); return l >= 0 && l === bestMatchLen; };
  const pageTitle = allNavItems.find(isActiveItem)?.label ?? "Console";
  // Every item renders as a squared button block. The active section is
  // illuminated with the lime fill; inactive items are quiet outlined buttons on
  // the navy rail. No icons — the label carries it.
  const linkClass = (active: boolean) =>
    `block w-full rounded-md px-3 py-2 text-sm font-semibold ring-1 ring-inset transition-colors ${
      active
        ? "bg-accent-500 text-brand-900 ring-accent-400 shadow-lg shadow-accent-500/20"
        : "bg-white/[0.04] text-brand-100 ring-white/10 hover:bg-white/10 hover:text-white hover:ring-white/20"
    }`;

  const chip = "inline-flex items-center rounded-lg bg-white px-2 py-1 shadow-sm";
  return (
    <div className="min-h-screen bg-slate-50">
      <CommandPalette />
      {/* Top bar (mobile-first) — navy chrome with a lime underline */}
      <div className="sticky top-0 z-40 flex items-center justify-between border-b-2 border-accent-500 bg-brand-900 px-4 py-3 md:hidden">
        <div className="flex items-center gap-2">
          <button onClick={() => setOpen((v) => !v)} className="rounded-lg px-2 py-1 text-white hover:bg-white/10" aria-label="Menu">
            ☰
          </button>
          <span className={chip}><Logo href="/console" className="h-6" /></span>
        </div>
        <div className="flex items-center gap-3">
          <CommandPaletteButton />
          <span className={chip}><PadelLogo className="h-9" /></span>
          <Link href="/logout" prefetch={false} className="text-sm font-semibold text-white/80 hover:text-white">Sign out</Link>
        </div>
      </div>

      <div className="mx-auto flex max-w-7xl">
        {/* Sidebar — dark navy rail */}
        <aside
          className={`${open ? "block" : "hidden"} w-full shrink-0 bg-brand-900 md:sticky md:top-0 md:block md:h-screen md:w-64 md:self-start md:overflow-y-auto`}
        >
          <Link href="/console" className="hidden items-center gap-3 px-5 py-4 md:flex" aria-label="PURE Academy Console">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/brand/pure-icon.png" alt="PURE" className="h-10 w-10" />
            <div className="leading-tight">
              <div className="text-sm font-extrabold uppercase tracking-wide text-white">Academy Console</div>
              <div className="text-[11px] text-brand-200">{ROLE_LABELS[role]}</div>
            </div>
          </Link>
          <nav className="px-3 pb-6 pt-2">
            {roleVisible(TODAY) && (
              <Link href={TODAY.href} onClick={() => setOpen(false)} className={`${linkClass(isActiveItem(TODAY))} mb-1.5`}>
                {TODAY.label}
              </Link>
            )}
            {!coachOnly && (
              <Link href={DASHBOARD.href} onClick={() => setOpen(false)} className={linkClass(isActiveItem(DASHBOARD))}>
                {DASHBOARD.label}
              </Link>
            )}
            {sections.map((section) => (
              <div key={section.title} className="mt-4">
                <div className="px-1 pb-1.5 text-[10px] font-bold uppercase tracking-wider text-brand-300/70">
                  {section.title}
                </div>
                <div className="space-y-1.5">
                  {section.items.map((item) => (
                    <Link key={item.href} href={item.href} onClick={() => setOpen(false)} className={`${linkClass(isActiveItem(item))} flex items-center justify-between`}>
                      <span>{item.label}</span>
                      {((item.href === "/console/inbox" && unread > 0) || (item.href === "/console/announcements" && announcements > 0)) && (
                        <span className="ml-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-rose-500 px-1.5 text-xs font-bold text-white">{item.href === "/console/inbox" ? unread : announcements}</span>
                      )}
                      {item.href === "/console/agreement" && agreementAction && (
                        <span className="ml-2 inline-flex items-center rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-brand-900">Needs attention</span>
                      )}
                      {item.href === "/console/agreements" && agreementsPending > 0 && (
                        <span className="ml-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-rose-500 px-1.5 text-xs font-bold text-white">{agreementsPending}</span>
                      )}
                      {item.href === "/console/photos" && photoReview > 0 && (
                        <span className="ml-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-rose-500 px-1.5 text-xs font-bold text-white">{photoReview}</span>
                      )}
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </nav>
        </aside>

        {/* Main */}
        <main className="min-w-0 flex-1">
          <div className="sticky top-0 z-30 hidden items-center justify-between gap-4 border-b-2 border-accent-500 bg-brand-900 px-6 py-3 md:flex">
            {/* The current page name — the sidebar already carries the logo and
                "Academy Console", so the bar names where you are instead. */}
            <h2 className="min-w-0 truncate text-base font-extrabold uppercase tracking-wide text-white">{pageTitle}</h2>
            <div className="flex items-center gap-4 whitespace-nowrap">
              <CommandPaletteButton />
              <span className="hidden text-sm text-brand-200 xl:inline">
                Signed in as <span className="font-semibold text-white">{name}</span>
              </span>
              <Link href="/logout" prefetch={false} className="whitespace-nowrap text-sm font-semibold text-white/80 hover:text-white">Sign out</Link>
            </div>
          </div>
          <div className="overflow-x-clip p-4 md:p-6">
            {agreementAction && (
              <Link
                href="/console/agreement"
                className="mb-4 flex items-center gap-3 rounded-lg border border-amber-400 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 hover:bg-amber-100"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-500 text-xs font-bold text-white">!</span>
                Your coaching agreement needs correction — open it to fix the details and re-sign →
              </Link>
            )}
            {agreementsPending > 0 && (
              <Link
                href="/console/agreements"
                className="mb-4 flex items-center gap-3 rounded-lg border border-amber-400 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 hover:bg-amber-100"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-500 text-xs font-bold text-white">{agreementsPending}</span>
                {agreementsPending === 1 ? "A coaching agreement is" : `${agreementsPending} coaching agreements are`} signed and waiting for your countersignature — review {agreementsPending === 1 ? "it" : "them"} →
              </Link>
            )}
            {unread > 0 && (
              <Link
                href={unreadHref}
                className="mb-4 flex items-center gap-3 rounded-lg border border-accent-400 bg-accent-50 px-4 py-3 text-sm font-medium text-brand-900 hover:bg-accent-100"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-900 text-xs font-bold text-white">{unread}</span>
                You have {unread} unread direct {unread === 1 ? "message / reply" : "messages / replies"} — open your inbox →
              </Link>
            )}
            {announcements > 0 && (
              <Link
                href="/console/announcements"
                className="mb-4 flex items-center gap-3 rounded-lg border border-brand-300 bg-brand-50 px-4 py-3 text-sm font-medium text-brand-900 hover:bg-brand-100"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-700 text-xs font-bold text-white">{announcements}</span>
                You have {announcements} unread {announcements === 1 ? "message" : "messages"} — read {announcements === 1 ? "it" : "them"} →
              </Link>
            )}
            {children}
          </div>
        </main>
      </div>
      {ask && <AskBrett ticket={ask.ticket} configured={ask.configured} />}
    </div>
  );
}
