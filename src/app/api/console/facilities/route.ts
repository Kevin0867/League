import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { actorFromForm } from "@/lib/auth";
import { can } from "@/lib/rbac";
import { audit } from "@/lib/audit";

// Facility create as a native-form-POST route handler with ticket auth. Route
// handlers 303-redirect to a fresh GET (which carries the session cookie), so
// unlike a server action they don't re-render inline under the cookieless POST
// and bounce through the console layout's auth. See /api/console/import.
export const dynamic = "force-dynamic";

function dollarsToCents(v: FormDataEntryValue | null): number {
  const n = parseFloat(String(v ?? "").replace(/[^0-9.]/g, ""));
  return isNaN(n) ? 0 : Math.round(n * 100);
}
// Like dollarsToCents but null when left blank (so an unset court rate stays
// null — "not configured" — rather than $0 "free").
function centsOrNull(v: FormDataEntryValue | null): number | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const n = parseFloat(s.replace(/[^0-9.]/g, ""));
  return isNaN(n) ? null : Math.round(n * 100);
}

// Validate the `attachments` JSON the photo picker submits: only http(s) URLs
// and IMAGE/VIDEO kinds, never trusting the client blindly.
function parsePhotos(raw: FormDataEntryValue | null): { url: string; type: "IMAGE" | "VIDEO"; name: string }[] {
  try {
    const arr = JSON.parse(String(raw ?? "[]"));
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x.url === "string" && /^https?:\/\//.test(x.url))
      .slice(0, 30)
      .map((x) => ({
        url: String(x.url),
        type: x.type === "VIDEO" ? "VIDEO" : "IMAGE",
        name: typeof x.name === "string" ? x.name.slice(0, 120) : "",
      }));
  } catch {
    return [];
  }
}

export async function POST(req: Request) {
  const origin = new URL(req.url).origin;
  const back = (qs: string) =>
    NextResponse.redirect(new URL(`/console/facilities${qs}`, origin), 303);

  const formData = await req.formData();
  const actor = await actorFromForm(formData);
  if (!actor || !can(actor.role, "manageFacilities")) return back("?err=auth");

  const op = String(formData.get("op") ?? "create");

  // Delete — only when nothing references the facility (teams, sessions, court
  // blocks, blackouts, statements). The name field isn't submitted for a delete,
  // so this is handled before the create/edit name requirement.
  if (op === "delete") {
    const facilityId = String(formData.get("facilityId") ?? "");
    if (!facilityId) return back("?err=notfound");
    const f = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: { name: true, _count: { select: { teams: true, sessions: true } } },
    });
    if (!f) return back("?err=notfound");
    if (f._count.teams > 0 || f._count.sessions > 0) return back("?err=inuse");
    try {
      await prisma.facility.delete({ where: { id: facilityId } });
    } catch {
      // Any remaining FK reference (court blocks, blackouts, statements) blocks it.
      return back("?err=inuse");
    }
    await audit({ actorId: actor.userId, entityType: "Facility", entityId: facilityId, action: "facility.delete", summary: `Deleted facility ${f.name}` });
    return back("?ok=deleted");
  }

  // Archive / unarchive — retire a referenced facility from selection, or bring
  // it back. History is preserved either way.
  if (op === "archive" || op === "unarchive") {
    const facilityId = String(formData.get("facilityId") ?? "");
    if (!facilityId) return back("?err=notfound");
    const archived = op === "archive";
    await prisma.facility.update({ where: { id: facilityId }, data: { archived } });
    await audit({ actorId: actor.userId, entityType: "Facility", entityId: facilityId, action: archived ? "facility.archive" : "facility.unarchive", summary: archived ? "Archived facility" : "Unarchived facility" });
    return back(archived ? "?ok=archived" : "?ok=unarchived");
  }

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return back("?err=name");

  const feeBasis = String(formData.get("feeBasis") ?? "NONE");
  const isPrivate = formData.get("isPrivate") === "on";
  const percentageRate =
    feeBasis === "PERCENTAGE"
      ? (parseFloat(String(formData.get("percentageRate") ?? "0")) || 0) / 100 || null
      : null;

  const data = {
    name,
    facilityType: String(formData.get("facilityType") ?? "").trim() || null,
    market: String(formData.get("market") ?? "").trim() || null,
    courtCount: parseInt(String(formData.get("courtCount") ?? "0"), 10) || 0,
    agreementStatus: String(formData.get("agreementStatus") ?? "IDENTIFIED"),
    feeBasis,
    weekdayRateCents: dollarsToCents(formData.get("weekdayRate")),
    weekendRateCents: dollarsToCents(formData.get("weekendRate")),
    percentageRate,
    courtCostDayCents: centsOrNull(formData.get("courtCostDay")),
    courtCostEveningCents: centsOrNull(formData.get("courtCostEvening")),
    courtCostWeekendCents: centsOrNull(formData.get("courtCostWeekend")),
    courtEveningStartsAt: String(formData.get("courtEveningStartsAt") ?? "").trim() || null,
    newRateCents: centsOrNull(formData.get("newRate")),
    newRateFrom: /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("newRateFrom") ?? "")) ? new Date(`${formData.get("newRateFrom")}T12:00:00Z`) : null,
    primaryContact: String(formData.get("primaryContact") ?? "").trim() || null,
    contactEmail: String(formData.get("contactEmail") ?? "").trim() || null,
    contactPhone: String(formData.get("contactPhone") ?? "").trim() || null,
    isPrivate,
    generalArea: String(formData.get("generalArea") ?? "").trim() || null,
    exactAddress: String(formData.get("exactAddress") ?? "").trim() || null,
    crossStreets: String(formData.get("crossStreets") ?? "").trim() || null,
    lights: String(formData.get("lights") ?? "").trim() || null,
    notes: String(formData.get("notes") ?? "").trim() || null,
    photos: parsePhotos(formData.get("attachments")),
    alaCarteAllowed: formData.get("alaCarteAllowed") === "on",
    acpLeagueOption: formData.get("acpLeagueOption") === "on",
    publicListed: formData.get("publicListed") === "on",
  };

  // Parallel arrays from the availability rows — keep only complete blocks.
  const days = formData.getAll("availDay").map(String);
  const starts = formData.getAll("availStart").map(String);
  const ends = formData.getAll("availEnd").map(String);
  const courts = formData.getAll("availCourts").map(String);
  const availBlocks = days
    .map((d, i) => ({
      dayOfWeek: d.trim(),
      startTime: (starts[i] ?? "").trim(),
      endTime: (ends[i] ?? "").trim(),
      courtCount: parseInt(courts[i] ?? "1", 10) || 1,
      kind: "AVAILABLE",
    }))
    .filter((b) => b.dayOfWeek && b.startTime && b.endTime);

  // Blocked (recurring unavailable) windows.
  const bDays = formData.getAll("blockDay").map(String);
  const bStarts = formData.getAll("blockStart").map(String);
  const bEnds = formData.getAll("blockEnd").map(String);
  const blockedBlocks = bDays
    .map((d, i) => ({
      dayOfWeek: d.trim(),
      startTime: (bStarts[i] ?? "").trim(),
      endTime: (bEnds[i] ?? "").trim(),
      courtCount: 0,
      kind: "BLOCKED",
    }))
    .filter((b) => b.dayOfWeek && b.startTime && b.endTime);

  const courtBlocks = [...availBlocks, ...blockedBlocks];

  if (op === "edit") {
    const facilityId = String(formData.get("facilityId") ?? "");
    if (!facilityId) return back("?err=name");
    await prisma.facility.update({ where: { id: facilityId }, data });
    // Replace the availability set wholesale from what the form submitted.
    await prisma.courtBlock.deleteMany({ where: { facilityId } });
    if (courtBlocks.length) await prisma.courtBlock.createMany({ data: courtBlocks.map((b) => ({ ...b, facilityId })) });
    await audit({ actorId: actor.userId, entityType: "Facility", entityId: facilityId, action: "facility.update", summary: `Edited facility ${name}` });
    return back("?ok=edited");
  }

  const facility = await prisma.facility.create({ data });
  if (courtBlocks.length) await prisma.courtBlock.createMany({ data: courtBlocks.map((b) => ({ ...b, facilityId: facility.id })) });
  await audit({ actorId: actor.userId, entityType: "Facility", entityId: facility.id, action: "facility.create", summary: `Created facility ${name}` });
  return back("?added=1");
}
