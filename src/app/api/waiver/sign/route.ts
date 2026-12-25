import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyWaiverToken } from "@/lib/domain/waiverRenewal";
import { audit } from "@/lib/audit";
import { clearSubsAfterWaiver } from "@/lib/domain/matchSubs";
import { encryptField } from "@/lib/crypto";
import { ageFromDob } from "@/lib/domain/messaging-acl";

const digits = (s: string) => s.replace(/\D/g, "");

// Add an email to a person's notification addresses (email → email2 → email3),
// skipping if it's already on file (case-insensitive) or all slots are full.
async function ensureEmailOnPerson(personId: string, email: string): Promise<void> {
  const e = email.trim();
  if (!e) return;
  const p = await prisma.person.findUnique({ where: { id: personId }, select: { email: true, email2: true, email3: true } });
  if (!p) return;
  const existing = [p.email, p.email2, p.email3].map((v) => (v ?? "").trim().toLowerCase());
  if (existing.includes(e.toLowerCase())) return;
  const data: { email?: string; email2?: string; email3?: string } = {};
  if (!p.email) data.email = e;
  else if (!p.email2) data.email2 = e;
  else if (!p.email3) data.email3 = e;
  else return; // all three slots taken
  await prisma.person.update({ where: { id: personId }, data });
}

// Records a waiver signed from an admin-sent link and stamps the person as
// waiver-current with the signed date/time. For a minor, the signer is the
// parent/guardian (parentalConsent = true).
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const origin = new URL(req.url).origin;
  const formData = await req.formData();
  const token = formData.get("token")?.toString();
  const back = (qs: string) =>
    NextResponse.redirect(new URL(`/waiver/sign?token=${encodeURIComponent(token ?? "")}&${qs}${nextQs}`, origin), 303);

  // Where to land after signing — only same-site console/portal paths are honored
  // (used by the coach waiver gate to return them to the console).
  const nextRaw = String(formData.get("next") ?? "");
  const safeNext = nextRaw.startsWith("/console") || nextRaw.startsWith("/portal") ? nextRaw : null;
  const nextQs = safeNext ? `&next=${encodeURIComponent(safeNext)}` : "";

  const personId = await verifyWaiverToken(token);
  if (!personId) return NextResponse.redirect(new URL("/waiver/sign?err=token", origin), 303);

  const signatureName = String(formData.get("signatureName") ?? "").trim();
  if (formData.get("agree") !== "on") return back("err=agree");
  if (!signatureName) return back("err=name");
  const mediaOptOut = formData.get("mediaOptOut") === "on";

  const person = await prisma.person.findUnique({
    where: { id: personId },
    select: { id: true, isMinor: true, guardianId: true },
  });

  // Contact email + mobile are required for everyone — it's how we reach the
  // family about teams, payments, and progress — and we always retain them.
  const contactEmail = String(formData.get("contactEmail") ?? "").trim().toLowerCase();
  const contactMobile = String(formData.get("contactMobile") ?? "").trim();
  if (!contactEmail || !/.+@.+\..+/.test(contactEmail)) return back("err=email");
  if (digits(contactMobile).length < 10) return back("err=mobile");

  // Emergency contact is required on the waiver (name, phone, email).
  const emergencyName = String(formData.get("emergencyName") ?? "").trim();
  const emergencyPhone = String(formData.get("emergencyPhone") ?? "").trim();
  const emergencyEmail = String(formData.get("emergencyEmail") ?? "").trim();
  if (!emergencyName || digits(emergencyPhone).length < 10 || !/.+@.+\..+/.test(emergencyEmail)) return back("err=emergency");
  const emergency = {
    emergencyName: encryptField(emergencyName),
    emergencyPhone: encryptField(emergencyPhone),
    emergencyEmail: encryptField(emergencyEmail),
  };
  const dobFor = (id: string): Date | null => {
    const v = String(formData.get(`dob_${id}`) ?? "").trim();
    const d = v ? new Date(v) : null;
    return d && !isNaN(d.getTime()) ? d : null;
  };
  const now = new Date();
  const version = String(formData.get("waiverVersion") ?? "2026-08");

  // One waiver covers the whole household. The signer is the paying adult
  // (guardian) — from any household member's link we resolve up to that adult,
  // then sign for the adult AND every dependent in a single action, so a parent
  // never has to complete a separate waiver per child.
  const rootId = person?.guardianId ?? personId;
  const root = await prisma.person.findUnique({
    where: { id: rootId },
    select: { id: true, isMinor: true, dependents: { select: { id: true } } },
  });
  const family = root
    ? [{ id: root.id, minor: !!root.isMinor }, ...root.dependents.map((d) => ({ id: d.id, minor: true }))]
    : [{ id: personId, minor: !!person?.isMinor }];

  // Gender is collected on the waiver for the parent/guardian AND every child
  // (per-person field gender_<id>) to help place players in the correct
  // division. It is OPTIONAL — a legal signature must never be blocked by a
  // demographic dropdown. We save it when provided and leave it otherwise (an
  // admin can set it later on the roster).
  const genderFor = (id: string): "MALE" | "FEMALE" | null => {
    const v = String(formData.get(`gender_${id}`) ?? "").trim().toUpperCase();
    return v === "MALE" || v === "FEMALE" ? v : null;
  };

  // Persist everything inside a guard so an unexpected DB error becomes a
  // visible message on the form instead of a blank 500 that looks like the
  // button "did nothing".
  try {
    for (const member of family) {
      await prisma.waiver.create({
        data: {
          personId: member.id,
          signedAt: now,
          signatureName,
          mediaConsent: !mediaOptOut,
          // The adult signs on a dependent's behalf → parental consent; and for the
          // adult themselves only if they are (unusually) a minor.
          parentalConsent: member.id !== rootId || member.minor,
          documentVersion: version,
        },
      });
      const g = genderFor(member.id);
      const dob = dobFor(member.id);
      // DOB captured on the waiver — keep the minor flag in step with it.
      const dobData: { dob?: Date; isMinor?: boolean } = {};
      if (dob) {
        dobData.dob = dob;
        const age = ageFromDob(dob);
        if (age !== null) dobData.isMinor = age < 18;
      }
      await prisma.person.update({
        where: { id: member.id },
        data: {
          waiverSignedAt: now,
          waiverRenewalRequiredAt: null,
          mediaOptOut,
          ...(g ? { gender: g } : {}),
          ...dobData,
          // Emergency contact captured on the waiver, stored on every member.
          ...emergency,
        },
      });
    }
    // Store the signer's contact and reach every minor in the household by the
    // same email so updates about a child always reach the parent.
    await ensureEmailOnPerson(rootId, contactEmail);
    const rootP = await prisma.person.findUnique({ where: { id: rootId }, select: { phone: true } });
    if (rootP && !rootP.phone) await prisma.person.update({ where: { id: rootId }, data: { phone: contactMobile } });
    for (const member of family) {
      if (member.minor) await ensureEmailOnPerson(member.id, contactEmail);
    }

    await audit({
      entityType: "Person",
      entityId: rootId,
      action: "WAIVER_SIGNED",
      summary: `Waiver signed by ${signatureName} for ${family.length} household member${family.length === 1 ? "" : "s"}`,
    });
  } catch (e) {
    console.error("waiver sign failed", e);
    return back("err=server");
  }
  // Anyone waiting on this waiver to sub in an ACP match is now cleared.
  await clearSubsAfterWaiver(family.map((m) => m.id)).catch((e) => console.error("clearing subs after waiver failed", e));

  // Coaches gated into the waiver return straight to where they were headed;
  // everyone else sees the confirmation screen.
  return NextResponse.redirect(new URL(safeNext ?? "/waiver/sign?done=1", origin), 303);
}
