import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isRotation, practiceWeeks, seasonWeeks } from "@/lib/domain/seasonCalendar";
import { sendFeedbackCampaign } from "@/lib/domain/feedbackCampaign";

// Automated mid-season feedback request. Fires once per season: at the end of
// week 6 in Fall 2026 (the last week of coaching before league play), and at the
// halfway point — the end of week 4 of 8 — from Spring 2027 on. Runs daily; idempotent
// via Season.midseasonFeedbackSentAt (also set when an admin sends it manually).
export const dynamic = "force-dynamic";

// End of week 6 = six full weeks after the season start.
const WEEK6_DAYS = 6 * 7;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return new NextResponse("unauthorized", { status: 401 });
  }

  const now = new Date();
  const seasons = await prisma.season.findMany({
    where: { active: true, isTest: false, program: "PURE_ACADEMY", midseasonFeedbackSentAt: null },
    select: { id: true, startDate: true, endDate: true, calendar: true, matchFormat: true },
  });

  const results: { seasonId: string; sent: number }[] = [];
  for (const s of seasons) {
    let threshold = new Date(s.startDate);
    threshold.setDate(threshold.getDate() + WEEK6_DAYS);
    if (isRotation(s)) {
      const weeks = practiceWeeks(seasonWeeks(s));
      const half = weeks[Math.ceil(weeks.length / 2) - 1];
      // The morning after the halfway week ends, Phoenix time (UTC-7).
      if (half) threshold = new Date(Date.parse(`${half.endISO}T07:00:00Z`) + 86_400_000);
    }
    if (now < threshold) continue; // not there yet

    // Claim the send first (stamp before sending) so a slow run can't double-fire.
    await prisma.season.update({ where: { id: s.id }, data: { midseasonFeedbackSentAt: now } });

    const regs = await prisma.registration.findMany({
      where: { seasonId: s.id, status: { notIn: ["WITHDRAWN", "DUPLICATE", "MERGED"] } },
      select: { personId: true },
    });
    const personIds = [...new Set(regs.map((r) => r.personId))];
    const sent = await sendFeedbackCampaign({ senderId: null, seasonId: s.id, phase: "MIDSEASON", personIds });
    results.push({ seasonId: s.id, sent });
  }

  return NextResponse.json({ ran: results.length, results });
}
