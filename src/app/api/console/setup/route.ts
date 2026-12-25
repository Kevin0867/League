import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { actorFromForm } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { SPRING_2027, SPRING_2027_WEEKS, defaultMatchFormat, seasonWeeks } from "@/lib/domain/seasonCalendar";
import { taxLabel } from "@/lib/domain/apparel";
import { phoenixWindowStart, phoenixWindowEnd } from "@/lib/time";

// Season setup mutations as native-form-POST route handlers with ticket auth.
// Route handlers 303-redirect to a fresh GET (which carries the session cookie),
// so unlike a server action they don't re-render inline under the cookieless POST
// and bounce through the console layout's auth. See /api/console/facilities.
export const dynamic = "force-dynamic";

const SETUP_ROLES = ["ADMIN", "COO", "DIRECTOR"];

// Spring 2027 Academy checkout: every player adds a shirt or tank on top of the
// fee, taxed at Scottsdale's 8% combined rate. Payment-plan charges fall 14 and 28
// days after signup. Practices PURE cancels are rescheduled.
const SPRING_CHECKOUT = { uniformIncluded: false, apparelTaxBps: 800, installmentDays: 14, practiceMakeups: true };

// Divisions published at purepickleball.com/academy. A band is named for its top
// rating, so "3.5" is 3.0–3.5; the lowest band has no floor and 4.5+ no ceiling.
const SPRING_DIVISIONS = [
  { name: "Youth — Elementary", divisionType: "SCHOOL_LEVEL" },
  { name: "Youth — Middle School", divisionType: "SCHOOL_LEVEL" },
  { name: "Youth — High School", divisionType: "SCHOOL_LEVEL" },
  { name: "Women's 3.0 & Under", divisionType: "DUPR_BAND", maxRating: 3.0 },
  { name: "Women's 3.5", divisionType: "DUPR_BAND", minRating: 3.0, maxRating: 3.5 },
  { name: "Women's 4.0", divisionType: "DUPR_BAND", minRating: 3.5, maxRating: 4.0 },
  { name: "Women's 4.5+", divisionType: "DUPR_BAND", minRating: 4.0 },
  { name: "Men's 3.5", divisionType: "DUPR_BAND", maxRating: 3.5 },
  { name: "Men's 4.0", divisionType: "DUPR_BAND", minRating: 3.5, maxRating: 4.0 },
  { name: "Men's 4.5+", divisionType: "DUPR_BAND", minRating: 4.0 },
];

function toDate(v: FormDataEntryValue | null): Date | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

export async function POST(req: Request) {
  const origin = new URL(req.url).origin;
  const formData = await req.formData();
  // Most setup forms live on /console/setup; a few (division consolidation) are
  // triggered from /console/calendar and pass their own returnTo.
  const rawReturn = String(formData.get("returnTo") ?? "");
  const returnBase = rawReturn.startsWith("/console/") ? rawReturn : "/console/setup";
  // The calendar page shows one season; come back to the one that was edited.
  const viewing = returnBase === "/console/calendar" && formData.get("seasonId") ? `&season=${encodeURIComponent(String(formData.get("seasonId")))}` : "";
  const back = (qs: string) =>
    NextResponse.redirect(new URL(`${returnBase}${qs}${viewing}`, origin), 303);

  const actor = await actorFromForm(formData);
  if (!actor || !SETUP_ROLES.includes(actor.role)) return back("?err=auth");

  const op = String(formData.get("op") ?? "");

  switch (op) {
    case "createSeason": {
      const name = String(formData.get("name") ?? "").trim();
      const program = String(formData.get("program") ?? "PURE_ACADEMY");
      const startDate = toDate(formData.get("startDate"));
      const endDate = toDate(formData.get("endDate"));
      // Registration window: anchor to Phoenix local time. Opens at 12:00 AM on
      // the open date; closes at the end of the close date (families can register
      // through that whole day; the waitlist begins at midnight).
      const opensOn = phoenixWindowStart(String(formData.get("opensOn") ?? ""));
      const closesOn = phoenixWindowEnd(String(formData.get("closesOn") ?? ""));
      const active = formData.get("active") === "on";

      if (!name || !startDate || !endDate) return back("?err=fields");

      if (active) {
        await prisma.season.updateMany({ where: { program, active: true }, data: { active: false } });
      }
      const season = await prisma.season.create({
        data: { name, program, startDate, endDate, opensOn, closesOn, active, matchFormat: defaultMatchFormat(startDate), ...(program === "PURE_ACADEMY" && defaultMatchFormat(startDate) === "ROTATION" ? SPRING_CHECKOUT : {}) },
      });
      await audit({
        actorId: actor.userId,
        entityType: "Season",
        entityId: season.id,
        action: "season.create",
        summary: `Created season ${name}`,
      });
      return back("?ok=createSeason");
    }

    // One click for Spring 2027 as published at purepickleball.com: the Academy
    // season and the ACP season beside it, with the eight-week calendar and the
    // published divisions. Both start inactive — Fall stays the live season until
    // an admin activates Spring. Safe to repeat: whatever exists is left alone.
    case "createSpring2027": {
      const startDate = new Date(`${SPRING_2027.startISO}T12:00:00Z`);
      const endDate = new Date(`${SPRING_2027.endISO}T12:00:00Z`);
      const made: string[] = [];
      for (const [program, label] of [["PURE_ACADEMY", "PURE Academy"], ["ACP", "Arizona Club Pickleball"]] as const) {
        const existing = await prisma.season.findFirst({
          where: { program, isTest: false, startDate: { lte: endDate }, endDate: { gte: startDate } },
          select: { id: true },
        });
        if (existing) continue;
        const name = `${label} — ${SPRING_2027.name}`;
        const season = await prisma.season.create({
          data: {
            name, program, startDate, endDate, active: false, matchFormat: "ROTATION", ...(program === "PURE_ACADEMY" ? SPRING_CHECKOUT : {}),
            calendar: SPRING_2027_WEEKS as unknown as Prisma.InputJsonValue,
            divisions: { create: SPRING_DIVISIONS },
          },
        });
        made.push(name);
        await audit({ actorId: actor.userId, entityType: "Season", entityId: season.id, action: "season.create", summary: `Created ${name} (8 weeks, ${SPRING_DIVISIONS.length} divisions, inactive)` });
      }
      return back(made.length ? "?ok=createSpring" : "?err=springexists");
    }

    case "editSeason": {
      const id = String(formData.get("seasonId") ?? "");
      const name = String(formData.get("name") ?? "").trim();
      const program = String(formData.get("program") ?? "").trim() || undefined;
      const startDate = toDate(formData.get("startDate"));
      const endDate = toDate(formData.get("endDate"));
      const opensOn = phoenixWindowStart(String(formData.get("opensOn") ?? ""));
      const closesOn = phoenixWindowEnd(String(formData.get("closesOn") ?? ""));
      if (!id || !name) return back("?err=fields");
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      await prisma.season.update({
        where: { id },
        data: {
          name,
          program,
          startDate: startDate ?? undefined,
          endDate: endDate ?? undefined,
          opensOn: opensOn,
          closesOn: closesOn,
        },
      });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.update", summary: `Edited season ${name}` });
      return back("?ok=editSeason");
    }

    case "deleteSeason": {
      const id = String(formData.get("seasonId") ?? "");
      const regs = await prisma.registration.count({ where: { seasonId: id } });
      if (regs > 0) return back("?err=hasregistrations");
      await prisma.division.deleteMany({ where: { seasonId: id } });
      await prisma.season.delete({ where: { id } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.delete" });
      return back("?ok=deleteSeason");
    }

    case "setSeasonFee": {
      const dollars = parseFloat(String(formData.get("seasonFee") ?? "").trim());
      if (isNaN(dollars) || dollars < 0) return back("?err=fields");
      const latest = await prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" } });
      await prisma.rateConfig.create({
        data: {
          seasonFeeCents: Math.round(dollars * 100),
          returningDiscountPct: latest?.returningDiscountPct ?? 0,
          coachPerSessionCents: latest?.coachPerSessionCents ?? 10000,
          assistantPct: latest?.assistantPct ?? 0.5,
          proCoachPerSessionCents: latest?.proCoachPerSessionCents ?? null,
          shirtPriceCents: latest?.shirtPriceCents ?? 2500,
          tankPriceCents: latest?.tankPriceCents ?? 2500,
          alaCoachSharePct: latest?.alaCoachSharePct ?? 0.5,
          alaDirectorSharePct: latest?.alaDirectorSharePct ?? 0.1,
          alaPurePct: latest?.alaPurePct ?? 0.4,
          alaDirCoachSharePct: latest?.alaDirCoachSharePct ?? 0.6,
          alaDirDirectorSharePct: latest?.alaDirDirectorSharePct ?? 0.1,
          alaDirPurePct: latest?.alaDirPurePct ?? 0.3,
        },
      });
      await audit({ actorId: actor.userId, entityType: "RateConfig", entityId: "seasonFee", action: "rate.setSeasonFee", summary: `Season fee → $${dollars.toFixed(0)}` });
      return back("?ok=setFee");
    }

    // Returning-player discount (percent off the season fee). Carries every other
    // rate forward. 0 turns it off.
    case "setReturningDiscount": {
      const pct = parseInt(String(formData.get("returningDiscount") ?? "").trim(), 10);
      if (isNaN(pct) || pct < 0 || pct > 100) return back("?err=fields");
      const latest = await prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" } });
      await prisma.rateConfig.create({
        data: {
          seasonFeeCents: latest?.seasonFeeCents ?? 49500,
          returningDiscountPct: pct,
          coachPerSessionCents: latest?.coachPerSessionCents ?? 10000,
          assistantPct: latest?.assistantPct ?? 0.5,
          proCoachPerSessionCents: latest?.proCoachPerSessionCents ?? null,
          shirtPriceCents: latest?.shirtPriceCents ?? 2500,
          tankPriceCents: latest?.tankPriceCents ?? 2500,
          alaCoachSharePct: latest?.alaCoachSharePct ?? 0.5,
          alaDirectorSharePct: latest?.alaDirectorSharePct ?? 0.1,
          alaPurePct: latest?.alaPurePct ?? 0.4,
          alaDirCoachSharePct: latest?.alaDirCoachSharePct ?? 0.6,
          alaDirDirectorSharePct: latest?.alaDirDirectorSharePct ?? 0.1,
          alaDirPurePct: latest?.alaDirPurePct ?? 0.3,
        },
      });
      await audit({ actorId: actor.userId, entityType: "RateConfig", entityId: "returningDiscount", action: "rate.setReturningDiscount", summary: `Returning-player discount → ${pct}%` });
      return back("?ok=setReturningDiscount");
    }

    // Team apparel prices (T-shirt / tank top). Carries every other rate forward.
    case "setApparelPrices": {
      const shirt = parseFloat(String(formData.get("shirtPrice") ?? "").trim());
      const tank = parseFloat(String(formData.get("tankPrice") ?? "").trim());
      if (isNaN(shirt) || shirt < 0 || isNaN(tank) || tank < 0) return back("?err=fields");
      const latest = await prisma.rateConfig.findFirst({ orderBy: { createdAt: "desc" } });
      await prisma.rateConfig.create({
        data: {
          seasonFeeCents: latest?.seasonFeeCents ?? 49500,
          returningDiscountPct: latest?.returningDiscountPct ?? 0,
          coachPerSessionCents: latest?.coachPerSessionCents ?? 10000,
          assistantPct: latest?.assistantPct ?? 0.5,
          proCoachPerSessionCents: latest?.proCoachPerSessionCents ?? null,
          shirtPriceCents: Math.round(shirt * 100),
          tankPriceCents: Math.round(tank * 100),
          alaCoachSharePct: latest?.alaCoachSharePct ?? 0.5,
          alaDirectorSharePct: latest?.alaDirectorSharePct ?? 0.1,
          alaPurePct: latest?.alaPurePct ?? 0.4,
          alaDirCoachSharePct: latest?.alaDirCoachSharePct ?? 0.6,
          alaDirDirectorSharePct: latest?.alaDirDirectorSharePct ?? 0.1,
          alaDirPurePct: latest?.alaDirPurePct ?? 0.3,
        },
      });
      await audit({ actorId: actor.userId, entityType: "RateConfig", entityId: "apparel", action: "rate.setApparelPrices", summary: `Apparel → shirt $${shirt.toFixed(0)}, tank $${tank.toFixed(0)}` });
      return back("?ok=setApparel");
    }

    case "editDivision": {
      const id = String(formData.get("divisionId") ?? "");
      const name = String(formData.get("name") ?? "").trim();
      const divisionType = String(formData.get("divisionType") ?? "").trim() || undefined;
      const minRaw = String(formData.get("minRating") ?? "").trim();
      const maxRaw = String(formData.get("maxRating") ?? "").trim();
      if (!id || !name) return back("?err=fields");
      await prisma.division.update({
        where: { id },
        data: {
          name,
          divisionType,
          minRating: minRaw ? parseFloat(minRaw) : null,
          maxRating: maxRaw ? parseFloat(maxRaw) : null,
        },
      });
      await audit({ actorId: actor.userId, entityType: "Division", entityId: id, action: "division.update", summary: `Edited division ${name}` });
      return back("?ok=editDivision");
    }

    case "activateSeason": {
      const id = String(formData.get("seasonId") ?? "");
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      await prisma.season.updateMany({
        where: { program: season.program, active: true },
        data: { active: false },
      });
      await prisma.season.update({ where: { id }, data: { active: true } });
      await audit({
        actorId: actor.userId,
        entityType: "Season",
        entityId: id,
        action: "season.activate",
        summary: `Activated ${season.name}`,
      });
      return back("?ok=activateSeason");
    }

    // Flag a season as non-production (or clear the flag). Test seasons are kept
    // out of public pages and the live-season pickers.
    case "toggleSeasonTest": {
      const id = String(formData.get("seasonId") ?? "");
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      await prisma.season.update({ where: { id }, data: { isTest: !season.isTest } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.toggleTest", summary: `${!season.isTest ? "Flagged" : "Unflagged"} ${season.name} as test` });
      return back("?ok=toggleSeasonTest");
    }

    // Whether this season's fee covers one shirt or tank per player.
    case "setUniformIncluded": {
      const id = String(formData.get("seasonId") ?? "");
      const on = String(formData.get("on") ?? "") === "1";
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      await prisma.season.update({ where: { id }, data: { uniformIncluded: on } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.uniformIncluded", summary: `${season.name}: season fee ${on ? "now includes" : "no longer includes"} one shirt or tank` });
      return back("?ok=uniform");
    }

    // Sales tax on this season's apparel, and whether cancelled practices are made up.
    case "setSeasonPolicy": {
      const id = String(formData.get("seasonId") ?? "");
      const pct = Number(String(formData.get("taxPct") ?? "").trim() || NaN);
      if (!Number.isFinite(pct) || pct < 0 || pct > 20) return back("?err=taxpct");
      const practiceMakeups = String(formData.get("makeups") ?? "") === "1";
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      const apparelTaxBps = Math.round(pct * 100);
      await prisma.season.update({ where: { id }, data: { apparelTaxBps, practiceMakeups } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.policy", summary: `${season.name}: apparel sales tax ${taxLabel(season.apparelTaxBps)} → ${taxLabel(apparelTaxBps)}; cancelled practices ${practiceMakeups ? "are rescheduled" : "are not made up"}` });
      return back("?ok=policy");
    }

    // Flip "all new sign-ups go to the waitlist" on/off for a season, independent
    // of the close date.
    case "setWaitlistMode": {
      const id = String(formData.get("seasonId") ?? "");
      const on = String(formData.get("on") ?? "") === "1";
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      await prisma.season.update({ where: { id }, data: { waitlistMode: on } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.waitlistMode", summary: `${on ? "Enabled" : "Disabled"} waitlist mode for ${season.name}` });
      return back(on ? "?ok=waitlistOn" : "?ok=waitlistOff");
    }

    // Mute/unmute the automated session reminders (the ~2h "class today" and
    // ~15-min check-in texts to players/guardians, and the coach "open your
    // class" text) for a season — used when match play starts and the practice
    // schedule no longer applies. `off=1` mutes everything.
    case "setPlayerReminders": {
      const id = String(formData.get("seasonId") ?? "");
      const off = String(formData.get("off") ?? "") === "1";
      const season = await prisma.season.findUnique({ where: { id } });
      if (!season) return back("?err=notfound");
      await prisma.season.update({ where: { id }, data: { playerRemindersOff: off } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: id, action: "season.playerReminders", summary: `${off ? "Muted" : "Resumed"} automated session reminders for ${season.name}` });
      return back(off ? "?ok=remindersOff" : "?ok=remindersOn");
    }

    case "addDivision": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const name = String(formData.get("name") ?? "").trim();
      const divisionType = String(formData.get("divisionType") ?? "DUPR_BAND");
      const minRaw = String(formData.get("minRating") ?? "").trim();
      const maxRaw = String(formData.get("maxRating") ?? "").trim();
      if (!seasonId || !name) return back("?err=fields");

      await prisma.division.create({
        data: {
          seasonId,
          name,
          divisionType,
          minRating: minRaw ? parseFloat(minRaw) : null,
          maxRating: maxRaw ? parseFloat(maxRaw) : null,
        },
      });
      await audit({
        actorId: actor.userId,
        entityType: "Division",
        entityId: seasonId,
        action: "division.create",
        summary: `Added division ${name}`,
      });
      return back("?ok=addDivision");
    }

    case "deleteDivision": {
      const id = String(formData.get("divisionId") ?? "");
      const count = await prisma.registration.count({ where: { divisionId: id } });
      if (count > 0) return back("?err=hasregistrations");
      await prisma.division.delete({ where: { id } });
      await audit({
        actorId: actor.userId,
        entityType: "Division",
        entityId: id,
        action: "division.delete",
      });
      return back("?ok=deleteDivision");
    }

    // Initialize the editable season calendar from the standard template so the
    // admin can then tweak each week's dates, focus, and milestone.
    case "initSeasonCalendar": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=season");
      const season = await prisma.season.findUnique({ where: { id: seasonId } });
      if (!season) return back("?err=notfound");
      await prisma.season.update({
        where: { id: seasonId },
        data: { calendar: seasonWeeks(season) as unknown as Prisma.InputJsonValue },
      });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "season.calendar.init", summary: "Initialized editable season calendar" });
      return back("?ok=initSeasonCalendar");
    }

    // Revert the calendar back to the read-only standard template.
    case "resetSeasonCalendar": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=season");
      await prisma.season.update({ where: { id: seasonId }, data: { calendar: Prisma.JsonNull } });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "season.calendar.reset", summary: "Reset season calendar to template" });
      return back("?ok=resetSeasonCalendar");
    }

    // Edit one week of the calendar (dates, focus, milestone).
    case "editSeasonWeek": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const index = Number(formData.get("index"));
      const season = seasonId ? await prisma.season.findUnique({ where: { id: seasonId } }) : null;
      if (!season) return back("?err=notfound");
      const weeks = [...seasonWeeks(season)];
      if (!Number.isInteger(index) || index < 0 || index >= weeks.length) return back("?err=notfound");

      const startISO = String(formData.get("startDate") ?? "").trim() || weeks[index].startISO;
      const endISO = String(formData.get("endDate") ?? "").trim() || weeks[index].endISO;
      const focus = String(formData.get("focus") ?? weeks[index].focus).trim();
      const milestoneRaw = String(formData.get("milestone") ?? "").trim();
      const kindRaw = String(formData.get("kind") ?? "");
      const kind = (["practice", "league", "break", "championship"] as const).find((k) => k === kindRaw) ?? weeks[index].kind;
      // The form always sends hasPractice alongside the checkbox, so an unticked
      // box means "no practice" and an older form changes nothing.
      const practice = formData.has("hasPractice") ? kind !== "break" && formData.get("practice") === "on" : weeks[index].practice;
      weeks[index] = { ...weeks[index], startISO, endISO, focus, milestone: milestoneRaw || undefined, kind, practice };
      // Weeks are numbered in order, skipping breaks.
      let n = 0;
      weeks.forEach((w, i) => { weeks[i] = { ...w, week: w.kind === "break" ? null : ++n }; });

      await prisma.season.update({
        where: { id: seasonId },
        data: { calendar: weeks as unknown as Prisma.InputJsonValue },
      });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "season.calendar.editWeek", summary: `Edited calendar week ${weeks[index].week ?? "(break)"}` });
      return back("?ok=editSeasonWeek");
    }

    // Master date control: set Week 1's start date and shift the WHOLE season
    // arc by the same offset, keeping each week's focus, milestone, and kind.
    // Also aligns the season's own start/end dates to the new arc.
    case "shiftSeasonCalendar": {
      const seasonId = String(formData.get("seasonId") ?? "");
      const newStart = String(formData.get("startDate") ?? "").trim();
      if (!seasonId) return back("?err=season");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(newStart)) return back("?err=fields");
      const season = await prisma.season.findUnique({ where: { id: seasonId } });
      if (!season) return back("?err=notfound");

      const weeks = [...seasonWeeks(season)];
      if (weeks.length === 0) return back("?err=notfound");
      // Whole-day offset from the current Week-1 (first week) start to the new one.
      const dayMs = 86400000;
      const asUTC = (iso: string) => new Date(`${iso}T12:00:00Z`).getTime();
      const addDays = (iso: string, days: number) => new Date(asUTC(iso) + days * dayMs).toISOString().slice(0, 10);
      const deltaDays = Math.round((asUTC(newStart) - asUTC(weeks[0].startISO)) / dayMs);
      const shifted = weeks.map((w) => ({ ...w, startISO: addDays(w.startISO, deltaDays), endISO: addDays(w.endISO, deltaDays) }));

      await prisma.season.update({
        where: { id: seasonId },
        data: {
          calendar: shifted as unknown as Prisma.InputJsonValue,
          startDate: new Date(`${shifted[0].startISO}T12:00:00Z`),
          endDate: new Date(`${shifted[shifted.length - 1].endISO}T12:00:00Z`),
        },
      });
      await audit({ actorId: actor.userId, entityType: "Season", entityId: seasonId, action: "season.calendar.shift", summary: `Shifted season calendar ${deltaDays >= 0 ? "+" : ""}${deltaDays} days (Week 1 → ${shifted[0].startISO})` });
      return back("?ok=shiftSeasonCalendar");
    }

    // Consolidate one division into another (adjacent bands / school levels).
    // Moves every team and registration from source → target, then deletes the
    // now-empty source. Chosen explicitly by an admin from the readiness view.
    case "consolidateDivisions": {
      const sourceId = String(formData.get("sourceId") ?? "");
      const targetId = String(formData.get("targetId") ?? "");
      if (!sourceId || !targetId) return back("?err=consolidatefields");
      if (sourceId === targetId) return back("?err=consolidatesame");

      const [source, target] = await Promise.all([
        prisma.division.findUnique({ where: { id: sourceId } }),
        prisma.division.findUnique({ where: { id: targetId } }),
      ]);
      if (!source || !target) return back("?err=notfound");
      if (source.seasonId !== target.seasonId) return back("?err=consolidateseason");

      // Re-home teams and registrations, then remove the empty source division.
      await prisma.team.updateMany({ where: { divisionId: sourceId }, data: { divisionId: targetId } });
      await prisma.registration.updateMany({ where: { divisionId: sourceId }, data: { divisionId: targetId } });
      await prisma.division.delete({ where: { id: sourceId } });

      await audit({
        actorId: actor.userId,
        entityType: "Division",
        entityId: targetId,
        action: "division.consolidate",
        summary: `Consolidated "${source.name}" into "${target.name}"`,
      });
      return back("?ok=consolidateDivisions");
    }

    case "addStandardDivisions": {
      const seasonId = String(formData.get("seasonId") ?? "");
      if (!seasonId) return back("?err=season");

      const season = await prisma.season.findUnique({ where: { id: seasonId }, select: { matchFormat: true } });
      const standard: Array<{ name: string; divisionType: string; minRating?: number; maxRating?: number }> = season?.matchFormat === "ROTATION" ? SPRING_DIVISIONS : [
        { name: "Youth — Elementary", divisionType: "SCHOOL_LEVEL" },
        { name: "Youth — Middle School", divisionType: "SCHOOL_LEVEL" },
        { name: "Youth — High School", divisionType: "SCHOOL_LEVEL" },
        { name: "Adult 2.5–3.0", divisionType: "DUPR_BAND", minRating: 2.5, maxRating: 3.0 },
        { name: "Adult 3.0–3.5", divisionType: "DUPR_BAND", minRating: 3.0, maxRating: 3.5 },
        { name: "Adult 3.5–4.0", divisionType: "DUPR_BAND", minRating: 3.5, maxRating: 4.0 },
        { name: "Adult 4.0–4.5", divisionType: "DUPR_BAND", minRating: 4.0, maxRating: 4.5 },
        { name: "Adult 4.5+", divisionType: "DUPR_BAND", minRating: 4.5 },
      ];

      const existing = await prisma.division.findMany({ where: { seasonId }, select: { name: true } });
      const have = new Set(existing.map((d) => d.name));
      const toCreate = standard.filter((d) => !have.has(d.name));
      if (toCreate.length) {
        await prisma.division.createMany({
          data: toCreate.map((d) => ({
            seasonId,
            name: d.name,
            divisionType: d.divisionType,
            minRating: d.minRating ?? null,
            maxRating: d.maxRating ?? null,
          })),
        });
      }
      await audit({
        actorId: actor.userId,
        entityType: "Division",
        entityId: seasonId,
        action: "division.seed_standard",
        summary: `Added ${toCreate.length} standard divisions`,
      });
      return back("?ok=addStandardDivisions");
    }

    default:
      return back("?err=op");
  }
}
