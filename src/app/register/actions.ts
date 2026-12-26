"use server";

import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { hashPassword } from "@/lib/auth";
import { formatDate } from "@/lib/time";
import { CONSENT_VERSION, consentRecordText } from "@/lib/consent";
import { encryptField } from "@/lib/crypto";
import {
  sendRegistrationConfirmation,
  sendOpenSpotSignupConfirmation,
  notifyTeamOfRegistration,
  type EnrolledPlayer,
} from "@/lib/domain/registrationEmail";
import { pushContactToZoho } from "@/lib/integrations/zoho";
import { placementPayLink } from "@/lib/payments/familyFee";
import { sendSms } from "@/lib/notify";
import { appUrl } from "@/lib/stripe";

export type RegisterState = { error?: string };

// --- Program Interest → Division matching -----------------------------------
// The public form captures a "track" (youth school level or adult Men's/Women's)
// plus a skill band. Prod division names vary, so we match loosely by name and
// fall back to leaving the registration unassigned (staff place them). The chosen
// track is always preserved verbatim in Registration.programInterest.

function genderFromTeam(team: string): string | null {
  const t = team.toLowerCase();
  if (t.includes("women")) return "Female";
  if (t.includes("men")) return "Male";
  return null;
}

function programLabel(team: string, skill: string): string {
  return [team, skill].filter(Boolean).join(" — ") || (skill ? skill : "");
}

function matchDivisionId(
  divisions: { id: string; name: string }[],
  team: string,
  skill: string
): string | null {
  const find = (pred: (n: string) => boolean) =>
    divisions.find((d) => pred(d.name.toLowerCase()))?.id ?? null;
  const t = team.toLowerCase();

  const skillBand = skill ? skill.replace("+", "") : "";
  const bySkill = () => (skillBand ? find((n) => n.includes(skillBand)) : null);
  // Spring 2027's top band is "4.5+", so a 5.0+ player belongs there rather than
  // in whichever division of that gender happens to sort first.
  const topBand = (women: boolean) =>
    parseFloat(skillBand) > 4.5 ? find((n) => n.includes("women") === women && n.includes("4.5+")) : null;

  // Youth levels match by school level only (never fall through to an adult band).
  if (t.includes("high school")) return find((n) => n.includes("high school") || /\bhs\b/.test(n));
  if (t.includes("middle")) return find((n) => n.includes("middle"));
  if (t.includes("elementary")) return find((n) => n.includes("elementary") || n.includes("elem"));

  // Adult tracks: prefer a gendered division, else fall back to the skill band.
  if (t.includes("women"))
    return (
      find((n) => n.includes("women") && (!skillBand || n.includes(skillBand))) ||
      topBand(true) ||
      find((n) => n.includes("women")) ||
      bySkill()
    );
  if (t.includes("men"))
    return (
      find((n) => /\bmen('s)?\b/.test(n) && !n.includes("women") && (!skillBand || n.includes(skillBand))) ||
      topBand(false) ||
      find((n) => /\bmen('s)?\b/.test(n) && !n.includes("women")) ||
      bySkill()
    );

  // No team chosen — last resort match by skill band.
  return bySkill();
}

type PlayerInput = {
  firstName: string;
  lastName: string;
  dob: string;
  team: string;
  skill: string;
  isChild: boolean;
};

// Creates the Person, a signed Waiver, and one Registration for a single player.
async function enrollPlayer(opts: {
  player: PlayerInput;
  seasonId: string;
  divisions: { id: string; name: string }[];
  signatureName: string;
  mediaOptOut: boolean;
  waiverVersion: string;
  locations: string[];
  practiceTimes: string[];
  practiceDays: string[];
  comments: string;
  // Emergency contact fields, already encrypted, stored on every player.
  emergency?: {
    emergencyName: string | null;
    emergencyEmail: string | null;
    emergencyPhone: string | null;
    emergencyRelation: string | null;
  };
  // For an adult who is also the contact, reuse that Person instead of creating one.
  existingPersonId?: string;
  guardianId?: string;
  email?: string;
  phone?: string;
  // For a minor without their own email, the guardian's email is carried onto the
  // minor's record as a secondary (labeled) address so the child is reachable from
  // their own registration. Kept OUT of the primary `email` field so contact
  // lookups that match an adult by email never resolve to a child.
  guardianEmail?: string;
  guardianContactLabel?: string;
  // Grouping the family clicked on the Programs page (division name → id), used
  // as a fallback when the player's own track doesn't resolve a division.
  preferredDivisionId?: string | null;
  preferredDivisionName?: string | null;
  // A specific facility chosen from the Locations page — stored as the top-ranked
  // location preference so the registration is placed at that court.
  preferredFacilityId?: string | null;
  preferredFacilityMarket?: string | null;
  // Past the registration deadline: file the registration on the waitlist.
  waitlisted?: boolean;
  // A "fill this team" link tagged the whole signup to a specific team; recorded
  // on the registration so staff see who was recruited for which team.
  targetTeamId?: string | null;
}): Promise<{ personId: string; registrationId: string }> {
  const { player } = opts;
  const dob = player.dob ? new Date(player.dob) : null;
  const isMinor = player.isChild;

  let personId = opts.existingPersonId ?? "";
  if (personId) {
    await prisma.person.update({
      where: { id: personId },
      data: {
        dob: dob ?? undefined,
        isMinor,
        gender: genderFromTeam(player.team) ?? undefined,
        waiverSignedAt: new Date(),
        ...(opts.emergency ?? {}),
      },
    });
  } else {
    const person = await prisma.person.create({
      data: {
        firstName: player.firstName,
        lastName: player.lastName,
        email: opts.email || null,
        // Minor without their own email → carry the guardian's email as a labeled
        // secondary address so the child's own record is reachable.
        email2: opts.email ? null : opts.guardianEmail || null,
        email2Label: opts.email ? null : opts.guardianEmail ? opts.guardianContactLabel ?? "Parent/guardian" : null,
        phone: opts.phone || null,
        dob,
        isMinor,
        gender: genderFromTeam(player.team),
        mediaOptOut: opts.mediaOptOut,
        guardianId: opts.guardianId ?? null,
        waiverSignedAt: new Date(),
        ...(opts.emergency ?? {}),
      },
    });
    personId = person.id;
  }

  await prisma.waiver.create({
    data: {
      personId,
      seasonId: opts.seasonId,
      signedAt: new Date(),
      signatureName: opts.signatureName,
      mediaConsent: !opts.mediaOptOut,
      // A minor's registration is consented to by the signing guardian.
      parentalConsent: isMinor,
      documentVersion: opts.waiverVersion,
    },
  });

  // Someone who preregistered already has a registration this season: fill that one in
  // instead of adding a second.
  const prereg = await prisma.registration.findFirst({ where: { personId, seasonId: opts.seasonId, sourceStatus: "PREREGISTERED" }, select: { id: true, status: true } });
  const details = {
    divisionId: matchDivisionId(opts.divisions, player.team, player.skill) ?? opts.preferredDivisionId ?? null,
    skillLevel: player.skill || null,
    programInterest: programLabel(player.team, player.skill) || opts.preferredDivisionName || null,
    practiceTimePref: opts.practiceTimes.join(", ") || null,
    // "schedule" holds the days that work (Mon, Wed…); practiceTimePref holds
    // the time of day. Together they drive matching to an unlisted team.
    schedule: opts.practiceDays.join(", ") || opts.practiceTimes.join(", ") || null,
    partnerRequests: opts.comments || null,
    mediaOptOut: opts.mediaOptOut,
    status: opts.waitlisted ? "WAITLISTED" : "SUBMITTED",
    targetTeamId: opts.targetTeamId ?? null,
  };
  if (prereg) await prisma.locationPreference.deleteMany({ where: { registrationId: prereg.id } });
  const registration = prereg
    ? await prisma.registration.update({ where: { id: prereg.id }, data: { ...details, status: prereg.status === "ASSIGNED" ? "ASSIGNED" : details.status, sourceStatus: "REGISTERED", submittedAt: new Date() } })
    : await prisma.registration.create({ data: { personId, seasonId: opts.seasonId, ...details } });

  // Top-rank the specific facility if one was chosen, then the market prefs —
  // skipping the facility's own market to avoid a duplicate.
  let rank = 1;
  if (opts.preferredFacilityId) {
    await prisma.locationPreference.create({
      data: { registrationId: registration.id, facilityId: opts.preferredFacilityId, marketName: opts.preferredFacilityMarket ?? null, rank: rank++ },
    });
  }
  for (const market of opts.locations) {
    if (opts.preferredFacilityMarket && market.toLowerCase() === opts.preferredFacilityMarket.toLowerCase()) continue;
    await prisma.locationPreference.create({
      data: { registrationId: registration.id, marketName: market, rank: rank++ },
    });
  }

  return { personId, registrationId: registration.id };
}

// PURE Academy enrollment — mirrors the public PURE website form. One waiver
// signing covers up to one adult (the person filling it out, if playing) plus
// up to four children. Each enrolled player gets a Person, a signed Waiver, and
// a Registration matched to a division by their chosen program track.
export async function registerAction(
  _prev: RegisterState | undefined,
  formData: FormData
): Promise<RegisterState> {
  const g = (k: string) => String(formData.get(k) ?? "").trim();
  const getAll = (k: string) => formData.getAll(k).map((v) => String(v).trim());

  const seasonId = g("seasonId");
  if (!seasonId) return { error: "No active season is open for registration." };

  // Re-check the registration window server-side — the form may have been open
  // in a browser tab when the season closed (or hasn't opened yet).
  const windowSeason = await prisma.season.findUnique({ where: { id: seasonId } });
  if (!windowSeason || !windowSeason.active) return { error: "This season is no longer accepting registrations." };
  const nowTs = new Date();
  if (windowSeason.opensOn && windowSeason.opensOn > nowTs) return { error: `Registration opens on ${formatDate(windowSeason.opensOn)}.` };
  // Past the deadline — OR whenever waitlist mode is switched on — we don't turn
  // people away: we accept them onto the WAITLIST and tell them registration has
  // closed. Only the "not open yet" window above is a hard stop.
  let waitlisted = !!windowSeason.waitlistMode || !!(windowSeason.closesOn && windowSeason.closesOn < nowTs);

  const mode = g("mode") || "adult"; // "adult" | "child" | "both"
  const adultPlaying = mode === "adult" || mode === "both";
  const hasChildren = mode === "child" || mode === "both";

  // Contact / primary person (adult player in adult|both mode; guardian in child mode).
  const firstName = g("primaryFirst");
  const lastName = g("primaryLast");
  const email = g("primaryEmail").toLowerCase();
  const phone = g("primaryPhone");
  const comments = g("comments");
  // Emergency contact (required for everyone). Stored encrypted on each player's
  // record.
  const emergencyName = g("emergencyName");
  const emergencyEmail = g("emergencyEmail");
  const emergencyPhone = g("emergencyPhone");
  const emergencyRelation = g("emergencyRelation");
  const password = g("password");
  const passwordConfirm = g("passwordConfirm");

  const waiverSigned = formData.get("waiver") === "on";
  const signatureName = g("signatureName");
  const mediaOptOut = formData.get("mediaOptOut") === "on";
  const waiverVersion = g("waiverVersion") || "2026-08";
  const emailOptIn = formData.get("emailOptIn") === "on";
  const smsOptIn = formData.get("smsOptIn") === "on";

  if (!firstName || !lastName)
    return { error: hasChildren && !adultPlaying ? "Parent/guardian name is required." : "Your name is required." };
  if (!email) return { error: "An email is required." };
  if (!phone) return { error: "A phone number is required." };
  if (!emergencyName || !emergencyEmail || !emergencyPhone)
    return { error: "An emergency contact name, email, and phone number are required." };
  if (!/.+@.+\..+/.test(emergencyEmail))
    return { error: "Enter a valid emergency contact email." };
  if (!waiverSigned || !signatureName)
    return { error: "The liability waiver must be read, agreed to, and signed." };
  // Portal access is required — everyone gets an account so we can text them a
  // sign-in link and they can get familiar with the app.
  if (!password || password.length < 8)
    return { error: "Choose a password (at least 8 characters) to create your portal login." };
  if (password !== passwordConfirm)
    return { error: "Passwords don't match." };

  // Emergency contact, encrypted at rest like the other protected fields — set on
  // every enrolled player and the primary contact.
  const emergency = {
    emergencyName: encryptField(emergencyName),
    emergencyEmail: encryptField(emergencyEmail),
    emergencyPhone: encryptField(emergencyPhone),
    emergencyRelation: encryptField(emergencyRelation || null),
  };

  // Shared preferences.
  const locations = getAll("location").filter(Boolean);
  const practiceTimes = getAll("practiceTime").filter(Boolean);
  const practiceDays = getAll("practiceDay").filter(Boolean);

  const season = await prisma.season.findUnique({
    where: { id: seasonId },
    include: { divisions: { select: { id: true, name: true } } },
  });
  const divisions = season?.divisions ?? [];

  // Grouping preselected from the Programs page (division name via ?division=).
  const preferredDivisionName = g("preferredDivision") || null;
  const preferredDivisionId = preferredDivisionName
    ? divisions.find((d) => d.name.toLowerCase() === preferredDivisionName.toLowerCase())?.id ?? null
    : null;

  // Specific facility chosen from the Locations page.
  const preferredFacilityId = g("preferredFacilityId") || null;
  const preferredFacility = preferredFacilityId
    ? await prisma.facility.findUnique({ where: { id: preferredFacilityId }, select: { id: true, market: true } }).catch(() => null)
    : null;
  const preferredFacilityMarket = preferredFacility?.market ?? null;

  // "Fill this team" / open-spots link — the signup is tagged to a specific team
  // (?team=<id>). Only honored when the team is accepting signups; the recruit is
  // placed on it when their payment clears (auto-assign on payment). Validate it
  // belongs to this season, isn't a test team, and is advertising open spots.
  const targetTeamIdRaw = g("targetTeamId") || null;
  const targetTeam = targetTeamIdRaw
    ? await prisma.team
        .findFirst({ where: { id: targetTeamIdRaw, seasonId, isTest: false, acceptingSignups: true }, select: { id: true } })
        .catch(() => null)
    : null;
  const targetTeamId = targetTeam?.id ?? null;
  // An open-spots signup is a real, open signup even after the general window
  // closed — we're advertising those spots — so it never files as a waitlist.
  if (targetTeamId) waitlisted = false;

  // Reuse an existing adult person by email so families don't create duplicates.
  // Scoped to non-minors: a child may now carry the guardian's email as a
  // secondary address, and the primary contact here is always an adult.
  const existing = await prisma.person.findFirst({ where: { email, isMinor: false } });
  let primaryId: string;
  if (existing) {
    primaryId = existing.id;
    await prisma.person.update({
      where: { id: existing.id },
      data: {
        firstName: existing.firstName || firstName,
        lastName: existing.lastName || lastName,
        phone: existing.phone ?? (phone || null),
        mediaOptOut,
        ...emergency,
      },
    });
  } else {
    const primary = await prisma.person.create({
      data: { firstName, lastName, email: email || null, phone: phone || null, mediaOptOut, ...emergency },
    });
    primaryId = primary.id;
  }

  // Express email/SMS consent (TCPA / Twilio A2P). Recorded against the primary
  // contact with the exact language and an auditable consent row.
  if (emailOptIn || smsOptIn) {
    const now = new Date();
    await prisma.person.update({
      where: { id: primaryId },
      data: { ...(emailOptIn ? { emailConsentAt: now } : {}), ...(smsOptIn ? { smsConsentAt: now } : {}) },
    });
    await prisma.messagingConsent.create({
      data: {
        personId: primaryId,
        name: `${firstName} ${lastName}`.trim(),
        email: email || null,
        phone: phone || null,
        emailOptIn,
        smsOptIn,
        consentText: consentRecordText(emailOptIn, smsOptIn),
        consentVersion: CONSENT_VERSION,
        source: "registration",
      },
    });
  }

  const enrolled: EnrolledPlayer[] = [];
  // The recruit to auto-place on a "fill this team" link: the adult if they're
  // playing, otherwise the first enrolled child.
  let recruit: { personId: string; registrationId: string } | null = null;

  // The adult (contact) plays: enroll them, reusing the primary Person.
  if (adultPlaying) {
    const team = g("primaryTeam");
    const skill = g("primarySkill");
    const res = await enrollPlayer({
      player: { firstName, lastName, dob: g("primaryDob"), team, skill, isChild: false },
      seasonId,
      divisions,
      signatureName,
      mediaOptOut,
      waiverVersion,
      locations,
      practiceTimes,
      practiceDays,
      comments,
      emergency,
      existingPersonId: primaryId,
      email: email || undefined,
      phone: phone || undefined,
      preferredDivisionId,
      preferredDivisionName,
      preferredFacilityId: preferredFacility?.id ?? null,
      preferredFacilityMarket,
      waitlisted,
      targetTeamId,
    });
    recruit = res;
    enrolled.push({ name: `${firstName} ${lastName}`, program: programLabel(team, skill) || preferredDivisionName || "" });
  }

  // Children (up to 4), each guardian-signed on the same waiver.
  if (hasChildren) {
    const kf = getAll("kidFirst");
    const kl = getAll("kidLast");
    const kd = getAll("kidDob");
    const kt = getAll("kidTeam");
    const ks = getAll("kidSkill");
    const kids = kf
      .map((fn, i) => ({
        firstName: fn,
        lastName: kl[i] ?? "",
        dob: kd[i] ?? "",
        team: kt[i] ?? "",
        skill: ks[i] ?? "",
        isChild: true,
      }))
      .filter((k) => k.firstName && k.lastName)
      .slice(0, 4);

    if (!adultPlaying && kids.length === 0)
      return { error: "Add at least one player (first and last name)." };

    for (const kid of kids) {
      // A child already on file with this parent (played before, or preregistered)
      // keeps one record, and with it their history and returning discount.
      const known = await prisma.person.findFirst({
        where: { guardianId: primaryId, isMinor: true, firstName: { equals: kid.firstName, mode: "insensitive" }, lastName: { equals: kid.lastName, mode: "insensitive" } },
        select: { id: true },
      });
      const res = await enrollPlayer({
        player: kid,
        existingPersonId: known?.id,
        seasonId,
        divisions,
        signatureName,
        mediaOptOut,
        waiverVersion,
        locations,
        practiceTimes,
        practiceDays,
        comments,
        emergency,
        guardianId: primaryId,
        // Bring the parent/guardian's contact onto the minor's own record: their
        // phone (minors rarely have their own) and their email as a labeled
        // secondary address. Staff can override case-by-case if the child has
        // their own contact.
        phone: phone || undefined,
        guardianEmail: email || undefined,
        guardianContactLabel: `Parent/guardian (${firstName})`,
        preferredDivisionId,
        preferredDivisionName,
      preferredFacilityId: preferredFacility?.id ?? null,
      preferredFacilityMarket,
      waitlisted,
      targetTeamId,
      });
      // First enrolled player becomes the recruit when no adult is playing.
      if (!recruit) recruit = res;
      enrolled.push({ name: `${kid.firstName} ${kid.lastName}`, program: programLabel(kid.team, kid.skill) || preferredDivisionName || "" });
    }
  }

  // Portal login (required). Adult-only → PLAYER; guardian present → PARENT.
  if (password && email) {
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (!existingUser) {
      await prisma.user.create({
        data: {
          email,
          passwordHash: await hashPassword(password),
          role: hasChildren ? "PARENT" : "PLAYER",
          personId: primaryId,
        },
      });
    }
  }

  // Text them the sign-in link so they can log in right away and get familiar
  // with the portal (their team, messages, payments). Transactional account
  // message; best-effort — never blocks a successful registration.
  if (phone) {
    try {
      await sendSms(phone, `PURE Academy — your account is ready! Sign in with your email and the password you just set to see your team, messages, and payments: ${appUrl()}/login`);
    } catch {
      // swallow — registration already succeeded
    }
  }

  // Confirmation to the registrant + a heads-up to the team inbox. Email
  // failures never block a successful registration.
  if (email && enrolled.length) {
    const summary = {
      toEmail: email,
      recipientName: firstName,
      seasonName: season?.name ?? "PURE Academy",
      players: enrolled,
      locations,
      practiceTimes,
      practiceDays,
      waitlisted,
    };
    try {
      // Open-spots signups get a tailored pay-now email in the block below, not
      // the generic "enroll today, pay later" confirmation.
      if (!targetTeamId) await sendRegistrationConfirmation(summary);
      await notifyTeamOfRegistration(summary);
    } catch {
      // swallow — registration already succeeded
    }
  }

  // Sync the account-holder contact to Zoho Campaigns (dormant until configured).
  // The registrant consented during registration, so this is a silent, direct
  // add. Never let a Zoho hiccup affect a successful registration.
  if (email) {
    try {
      const r = await pushContactToZoho({ email, firstName, lastName, phone });
      if (r.ok) {
        await prisma.person.update({ where: { id: primaryId }, data: { zohoSyncedAt: new Date() } }).catch(() => {});
      } else if (!("skipped" in r && r.skipped)) {
        console.warn("[zoho] push failed:", r);
      }
    } catch (e) {
      console.warn("[zoho] push threw:", e);
    }
  }

  // Open-spots signup: auto-assign on PAYMENT. We don't place them on the team
  // yet — we send them straight to pay their season fee + apparel (waiver signed
  // above), and they're placed on the team the moment their payment clears
  // (handled in the payment-completion path). This way an abandoned checkout
  // never locks a spot, and if the last spot fills while they pay they're held
  // for admin review instead of overselling.
  if (targetTeamId && recruit) {
    const link = await placementPayLink(recruit.personId, seasonId).catch(() => null);
    // Tailored confirmation with the correct next step + pay link (sent before we
    // redirect, since redirect() throws). Best-effort.
    if (email) {
      try {
        const team = await prisma.team.findUnique({ where: { id: targetTeamId }, select: { name: true, division: { select: { name: true } } } });
        await sendOpenSpotSignupConfirmation({
          toEmail: email,
          recipientName: firstName,
          teamName: team?.name ?? "your team",
          playerName: enrolled[0]?.name ?? firstName,
          category: team?.division?.name ?? null,
          payUrl: link?.payUrl ?? null,
          feeCents: link?.feeCents ?? null,
        });
      } catch {
        // swallow — registration already succeeded
      }
    }
    if (link?.payUrl) redirect(link.payUrl);
    // Fee waived (e.g. a coach who plays) → nothing to pay, so place immediately.
    await prisma.teamMember
      .create({ data: { teamId: targetTeamId, personId: recruit.personId, roleOnTeam: "PLAYER" } })
      .catch(() => {});
    await prisma.registration.update({ where: { id: recruit.registrationId }, data: { status: "ASSIGNED" } }).catch(() => {});
    redirect("/register/thanks?placed=1");
  }

  redirect(waitlisted ? "/register/thanks?waitlist=1" : "/register/thanks");
}
