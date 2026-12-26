import "server-only";
import { prisma } from "@/lib/db";
import { isBookable } from "@/lib/domain/facilityWindows";
import { addMinutesHHMM } from "@/lib/domain/courtHold";
import { deriveDivisionCode } from "@/lib/domain/teamName";

// Planning a season's teams before it goes live: where and when each one practises, and
// who is penciled in to coach. Checks run on the whole plan, so one change shows every
// team it affects.

export const PRACTICE_MINUTES = 120;
export const PRACTICE_COURTS = 2;
/** Least time a coach needs between teams at two different places. */
const TRAVEL_MINUTES = 30;

const min = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };

export type PlanTeam = {
  id: string; name: string; dayOfWeek: string | null; startTime: string | null; divisionCode: string | null; color: string | null;
  coachId: string | null; plannedCoachId: string | null; facilityId: string | null;
};
type PlanFacility = { id: string; name: string; courtCount: number; archived?: boolean; courtBlocks: { dayOfWeek: string; startTime: string; endTime: string; kind: string }[] };

/** What's wrong with each team's slot, by team id. */
export function planProblems(teams: PlanTeam[], facilities: PlanFacility[]): Map<string, string[]> {
  const place = new Map(facilities.map((f) => [f.id, f]));
  const out = new Map<string, string[]>(teams.map((t) => [t.id, []]));
  const at = (t: PlanTeam) => (t.dayOfWeek && t.startTime ? { day: t.dayOfWeek, from: min(t.startTime), to: min(t.startTime) + PRACTICE_MINUTES } : null);
  const coach = (t: PlanTeam) => t.coachId ?? t.plannedCoachId;
  for (const t of teams) {
    const say = (s: string) => out.get(t.id)!.push(s);
    if (t.divisionCode && t.color && teams.some((o) => o.id !== t.id && o.divisionCode === t.divisionCode && o.color?.toLowerCase() === t.color!.toLowerCase())) say(`Another ${t.divisionCode} team is ${t.color}.`);
    const slot = at(t);
    if (!slot) continue;
    const f = t.facilityId ? place.get(t.facilityId) : null;
    if (f) {
      const room = Math.floor(f.courtCount / PRACTICE_COURTS);
      if (f.archived) say(`${f.name} is archived.`);
      else if (!room) say(`${f.name} doesn't have two courts to book.`);
      else {
        if (!isBookable(f.courtBlocks, slot.day, t.startTime!, addMinutesHHMM(t.startTime!, PRACTICE_MINUTES)).ok) say(`${f.name} isn't open for the full two hours then.`);
        const there = teams.filter((o) => o.facilityId === f.id && at(o)?.day === slot.day).map((o) => at(o)!);
        const most = Math.max(...there.filter((o) => o.from < slot.to && slot.from < o.to).map((o) => { const m = Math.max(o.from, slot.from); return there.filter((x) => x.from <= m && m < x.to).length; }));
        if (most > room) say(`${f.name} is overbooked: ${most} teams, room for ${room}.`);
      }
    }
    if (coach(t)) for (const o of teams) {
      const s = at(o);
      if (o.id === t.id || coach(o) !== coach(t) || s?.day !== slot.day) continue;
      const gap = Math.max(s.from, slot.from) - Math.min(s.to, slot.to);
      if (gap < 0) say(`The coach also has ${o.name} then.`);
      else if (gap < TRAVEL_MINUTES && o.facilityId !== t.facilityId) say(`The coach has ${gap ? `only ${gap} minutes` : "no time"} to get to or from ${o.name}.`);
    }
  }
  return out;
}

/** The next Academy season to plan: the latest one that hasn't ended. */
export async function planningSeason() {
  return prisma.season.findFirst({
    where: { program: "PURE_ACADEMY", isTest: false, endDate: { gte: new Date() } }, orderBy: { startDate: "desc" },
    include: { divisions: { select: { id: true, name: true }, orderBy: { name: "asc" } } },
  });
}

export const planDivisionCode = (divisionName: string | null | undefined): string | null => deriveDivisionCode(divisionName);
