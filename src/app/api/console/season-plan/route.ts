import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { actorFromForm } from "@/lib/auth";
import { can } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { planDivisionCode } from "@/lib/domain/seasonPlan";
import { teamDisplayName } from "@/lib/domain/teamName";

// Edits to the season plan. Nobody is messaged. Confirming a coach is what puts the
// team in front of them.
export const dynamic = "force-dynamic";

const DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];

export async function POST(req: Request) {
  const fd = await req.formData();
  const g = (k: string) => String(fd.get(k) ?? "").trim();
  const id = g("teamId");
  const back = (q: string) => NextResponse.redirect(new URL(`/console/season-plan?${q}${id ? `#t-${id}` : ""}`, new URL(req.url).origin), 303);
  const actor = await actorFromForm(fd);
  if (!actor || !can(actor.roles, "manageScheduling")) return back("err=auth");
  const op = g("op");
  const log = (entityId: string, action: string, summary: string) => audit({ actorId: actor.userId, entityType: "Team", entityId, action, summary });

  const fields = async (seasonId: string) => {
    const division = await prisma.division.findFirst({ where: { id: g("divisionId"), seasonId }, select: { id: true, name: true } });
    const facility = g("facilityId") ? await prisma.facility.findUnique({ where: { id: g("facilityId") }, select: { id: true } }) : null;
    const coach = g("coachId") ? await prisma.coach.findUnique({ where: { id: g("coachId") }, select: { id: true } }) : null;
    const players = parseInt(g("capacity"), 10);
    const divisionCode = planDivisionCode(division?.name);
    const parts = { club: "PURE", market: g("market") || null, divisionCode, color: g("color") || null };
    return {
      ...parts, name: teamDisplayName(parts), divisionId: division?.id ?? null, facilityId: facility?.id ?? null, dayOfWeek: DAYS.includes(g("dayOfWeek")) ? g("dayOfWeek") : null,
      startTime: /^\d{2}:\d{2}$/.test(g("startTime")) ? g("startTime") : null, plannedCoachId: coach?.id ?? null, capacity: players >= 1 && players <= 12 ? players : 8, planNote: g("planNote").slice(0, 400) || null,
    };
  };
  const nameTaken = (seasonId: string, name: string, not?: string) => prisma.team.count({ where: { seasonId, name: { equals: name, mode: "insensitive" }, ...(not ? { id: { not } } : {}) } });

  if (op === "add") {
    const season = await prisma.season.findUnique({ where: { id: g("seasonId") }, select: { id: true } });
    if (!season) return back("err=season");
    const data = await fields(season.id);
    if (!data.divisionId || !data.market) return back("err=fields");
    if (await nameTaken(season.id, data.name)) return back("err=name");
    const t = await prisma.team.create({ data: { ...data, seasonId: season.id, origin: "PURE_ACADEMY", published: false } });
    await log(t.id, "team.create", `Added ${t.name} to the season plan`);
    revalidatePath("/console/season-plan");
    return back("ok=added");
  }

  const team = await prisma.team.findUnique({ where: { id }, include: { season: { select: { active: true } }, _count: { select: { members: true, sessions: true } } } });
  if (!team || team.origin !== "PURE_ACADEMY") return back("err=team");

  if (op === "save") {
    const data = await fields(team.seasonId);
    if (!data.divisionId || !data.market) return back("err=fields");
    if (await nameTaken(team.seasonId, data.name, team.id)) return back("err=name");
    // A different coach has to be confirmed again.
    const swapped = !!team.coachId && team.coachId !== data.plannedCoachId;
    await prisma.team.update({ where: { id }, data: { ...data, ...(swapped ? { coachId: null } : {}) } });
    await log(id, "team.plan", `Planned ${data.name}: ${data.dayOfWeek ?? "no day"} ${data.startTime ?? ""}`.trim());
    revalidatePath("/console/season-plan");
    return back(swapped ? "ok=swapped" : "ok=saved");
  }
  if (op === "confirmCoach" || op === "unconfirmCoach") {
    if (op === "confirmCoach" && !team.plannedCoachId) return back("err=nocoach");
    await prisma.team.update({ where: { id }, data: op === "confirmCoach" ? { coachId: team.plannedCoachId } : { coachId: null, plannedCoachId: team.plannedCoachId ?? team.coachId } });
    await log(id, "ASSIGN_COACH", op === "confirmCoach" ? `Confirmed the coach of ${team.name}` : `Took back the coach's confirmation for ${team.name}`);
    revalidatePath("/console/season-plan");
    return back(op === "confirmCoach" ? "ok=confirmed" : "ok=unconfirmed");
  }
  if (op === "remove") {
    if (team._count.members || team._count.sessions || team.published || team.acceptingSignups) return back("err=inuse");
    await prisma.team.delete({ where: { id } });
    await log(id, "team.delete", `Removed ${team.name} from the season plan`);
    revalidatePath("/console/season-plan");
    return NextResponse.redirect(new URL("/console/season-plan?ok=removed", new URL(req.url).origin), 303);
  }
  return back("err=op");
}
