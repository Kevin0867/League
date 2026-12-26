import "server-only";
import { prisma } from "@/lib/db";
import { arizonaDate, readXlsx, type Cell } from "@/lib/xlsx";

// Loads the preregistration export from purepickleball.com into the Spring season.
// Silent: nobody is emailed or texted, and nothing is charged. Each player becomes a
// person (their existing record when they have one) with a registration marked
// PREREGISTERED, which their real sign-up later fills in rather than doubling up.
// Their waiver on the other site isn't carried over: they sign ours when they join.

export const PREREGISTERED = "PREREGISTERED";

export type Prereg = {
  firstName: string; lastName: string; isChild: boolean; guardian: string; email: string; phone: string | null; submittedAt: Date | null;
  division: string; skill: string; areas: string[]; slots: string; times: string; days: string; daysOut: string | null;
  comments: string | null; reference: string | null; returning: boolean; fallTeam: string | null; howHeard: string | null; emailOk: boolean; textOk: boolean;
};

const REQUIRED = ["Player first name", "Player last name", "Child or adult", "Email", "Division"];

/** The rows of the export, newest first where someone signed up more than once.
 *  Null when the file isn't that export. */
export function readPreregistrations(buf: Buffer): { rows: Prereg[]; repeats: string[]; skipped: number } | null {
  let cells: Cell[][];
  try { cells = readXlsx(buf); } catch { return null; }
  const head = (cells[0] ?? []).map((c) => String(c ?? "").trim());
  if (REQUIRED.some((h) => !head.includes(h))) return null;
  const rows: Prereg[] = [];
  let skipped = 0;
  for (const c of cells.slice(1)) {
    const raw = (h: string) => { const i = head.indexOf(h); return i < 0 ? null : c[i] ?? null; };
    const g = (h: string) => String(raw(h) ?? "").trim();
    if (c.every((x) => x === null || x === "")) continue;
    const email = g("Email").toLowerCase();
    if (!g("Player first name") || !g("Player last name") || !/.+@.+\..+/.test(email)) { skipped++; continue; }
    const when = raw("Submitted (Arizona)");
    const parsed = typeof when === "number" ? arizonaDate(when) : when ? new Date(String(when)) : null;
    rows.push({
      firstName: g("Player first name"), lastName: g("Player last name"), isChild: g("Child or adult").toLowerCase() === "child",
      guardian: g("Parent / guardian or registrant"), email, phone: g("Phone") || null, submittedAt: parsed && !isNaN(parsed.getTime()) ? parsed : null,
      division: g("Division"), skill: g("Skill level"), areas: g("Locations (ranked)").split(">").map((x) => x.trim()).filter(Boolean),
      slots: g("Days and times (ranked)"), times: g("Practice times (ranked)"), days: g("Days (ranked)"), daysOut: g("Days that don't work") || null,
      comments: g("Comments") || null, reference: g("Reference") || null, returning: g("Self-reported returning").toLowerCase() === "yes",
      fallTeam: g("Fall team") || null, howHeard: g("How heard") || null, emailOk: g("Email opt-in").toLowerCase() === "yes", textOk: g("Text opt-in").toLowerCase() === "yes",
    });
  }
  rows.sort((a, b) => (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0));
  const seen = new Set<string>();
  const repeats: string[] = [];
  const latest = rows.filter((r) => {
    const key = `${r.firstName}|${r.lastName}|${r.email}`.toLowerCase();
    if (seen.has(key)) { repeats.push(`${r.firstName} ${r.lastName}`); return false; }
    seen.add(key);
    return true;
  });
  return { rows: latest, repeats, skipped };
}

/** The Spring division a preregistration belongs in: school level for youth, else
 *  gender and rating. Bands are named for their top rating; anything above the top
 *  band, or marked elite, goes in 4.5+. */
export function preregDivision(division: string, skill: string, names: string[]): string | null {
  const d = division.toLowerCase();
  const has = (s: string) => names.find((n) => n.toLowerCase().includes(s)) ?? null;
  for (const level of ["elementary", "middle", "high school"]) if (d.includes(level)) return has(level);
  const who = d.includes("women") ? "women's" : d.includes("men") ? "men's" : null;
  if (!who) return null;
  const mine = names.filter((n) => n.toLowerCase().startsWith(who));
  const rating = /elite/i.test(skill) ? 5 : parseFloat(/\d(\.\d)?/.exec(skill)?.[0] ?? "");
  if (isNaN(rating)) return null;
  const bands = mine.map((n) => ({ n, top: n.includes("+") ? Infinity : parseFloat(/\d\.\d/.exec(n)?.[0] ?? "NaN") })).filter((b) => !isNaN(b.top)).sort((a, b) => a.top - b.top);
  return bands.find((b) => rating <= b.top)?.n ?? null;
}

/** The Spring season preregistrations go into, live or not. */
export async function preregSeason() {
  return prisma.season.findFirst({
    where: { program: "PURE_ACADEMY", matchFormat: "ROTATION", isTest: false }, orderBy: { startDate: "desc" },
    select: { id: true, name: true, divisions: { select: { id: true, name: true } } },
  });
}

const same = (s: string) => ({ equals: s, mode: "insensitive" as const });

async function adult(first: string, last: string, r: Prereg): Promise<string> {
  // By name and email. A parent also matches on last name and email, since the form may
  // have a nickname; a player never does, or they could be taken for their spouse.
  const at = { isMinor: false, OR: [{ email: same(r.email) }, { email2: same(r.email) }, { email3: same(r.email) }] };
  const found = (await prisma.person.findFirst({ where: { ...at, firstName: same(first), lastName: same(last) }, select: { id: true } }))
    ?? (r.isChild ? await prisma.person.findFirst({ where: { ...at, lastName: same(last) }, select: { id: true } }) : null);
  if (found) return found.id;
  return (await prisma.person.create({ data: { firstName: first, lastName: last, email: r.email, phone: r.phone, howHeard: r.howHeard }, select: { id: true } })).id;
}

/** The first parent named, as first and last: "Ann and Bo Lee" is Ann Lee. */
export function guardianName(full: string): string[] {
  const words = full.split(/\s+/).filter(Boolean);
  const first = full.split(/\s+(?:and|&)\s+|\s*[/,&]\s*/i)[0].split(/\s+/).filter(Boolean);
  return first.length === 1 && words.length > 1 ? [first[0], words[words.length - 1]] : first;
}

export type PreregResult = { added: number; already: number; matched: number; noDivision: string[] };

export async function loadPreregistrations(rows: Prereg[], season: { id: string; divisions: { id: string; name: string }[] }): Promise<PreregResult> {
  const out: PreregResult = { added: 0, already: 0, matched: 0, noDivision: [] };
  const names = season.divisions.map((d) => d.name);
  for (const r of rows) {
    // A form filled in under the child's own name leaves the parent's name unknown.
    const parts = r.guardian.toLowerCase() === `${r.firstName} ${r.lastName}`.toLowerCase() ? [] : guardianName(r.guardian);
    const before = new Date();
    const contactId = r.isChild
      ? await adult(parts[0] ?? "Parent", parts.slice(1).join(" ") || r.lastName, r)
      : await adult(r.firstName, r.lastName, r);
    let personId = contactId;
    if (r.isChild) {
      const kid = await prisma.person.findFirst({
        where: { firstName: same(r.firstName), lastName: same(r.lastName), isMinor: true, OR: [{ guardianId: contactId }, { email: same(r.email) }, { email2: same(r.email) }] },
        select: { id: true, guardianId: true },
      });
      if (kid && !kid.guardianId) await prisma.person.update({ where: { id: kid.id }, data: { guardianId: contactId } });
      personId = kid?.id ?? (await prisma.person.create({
        data: { firstName: r.firstName, lastName: r.lastName, isMinor: true, guardianId: contactId, email2: r.email, email2Label: `Parent/guardian (${parts[0] ?? "Parent"})`, phone: r.phone, howHeard: r.howHeard },
        select: { id: true },
      })).id;
    }
    if (await prisma.registration.findFirst({ where: { personId, seasonId: season.id }, select: { id: true } })) { out.already++; continue; }
    const person = await prisma.person.findUniqueOrThrow({ where: { id: personId }, select: { createdAt: true } });
    if (person.createdAt < before) out.matched++;

    const division = preregDivision(r.division, r.skill, names);
    if (!division) out.noDivision.push(`${r.firstName} ${r.lastName}`);
    await prisma.registration.create({
      data: {
        personId, seasonId: season.id, divisionId: season.divisions.find((d) => d.name === division)?.id ?? null, status: "SUBMITTED", sourceStatus: PREREGISTERED,
        ...(r.submittedAt ? { submittedAt: r.submittedAt } : {}), skillLevel: r.skill || null, programInterest: [r.division, r.skill].filter(Boolean).join(" — ") || null,
        practiceTimePref: r.times || null, schedule: r.days || null, daysThatDontWork: r.daysOut, partnerRequests: r.comments,
        importRaw: { source: "purepickleball.com preregistration", reference: r.reference, daysAndTimes: r.slots, saysReturning: r.returning, fallTeam: r.fallTeam, emailOk: r.emailOk, textOk: r.textOk },
        locationPrefs: { create: r.areas.map((marketName, i) => ({ marketName, rank: i + 1 })) },
      },
    });
    out.added++;

    // Their yes to email and texts on the preregistration form, kept with the date.
    if (r.emailOk || r.textOk) {
      const at = r.submittedAt ?? new Date();
      const has = await prisma.person.findUniqueOrThrow({ where: { id: contactId }, select: { emailConsentAt: true, smsConsentAt: true, firstName: true, lastName: true } });
      await prisma.person.update({ where: { id: contactId }, data: { ...(r.emailOk && !has.emailConsentAt ? { emailConsentAt: at } : {}), ...(r.textOk && !has.smsConsentAt ? { smsConsentAt: at } : {}) } });
      await prisma.messagingConsent.create({
        data: {
          personId: contactId, name: `${has.firstName} ${has.lastName}`, email: r.email, phone: r.phone, emailOptIn: r.emailOk, smsOptIn: r.textOk, createdAt: at,
          consentText: `Opted in to ${[r.emailOk && "email", r.textOk && "texts"].filter(Boolean).join(" and ")} on the Spring 2027 preregistration form at purepickleball.com.`,
          consentVersion: "prereg-2027", source: "preregistration",
        },
      });
    }
  }
  return out;
}
