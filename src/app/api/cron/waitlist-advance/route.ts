import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { finalizeUnansweredScores } from "@/lib/domain/scoreConfirm";
import { syncAllSquads } from "@/lib/domain/rotationMatch";
import { advanceAllWaitlists } from "@/lib/domain/teamWaitlist";

// Runs periodically. For every team with waitlist activity, expires any offer
// whose 24-hour window has lapsed and — if the team has room and no live offer —
// offers the spot to the next person in line (text + email). This is what makes
// an unaccepted offer roll to the 2nd person, then the 3rd, and so on. Protected
// by CRON_SECRET.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return new NextResponse("unauthorized", { status: 401 });
  }
  const { teams } = await advanceAllWaitlists();
  // Rosters may have changed since the last run; keep the 4-player ACP teams level
  // with them. Never let a problem here fail the waitlist run.
  await syncAllSquads().catch((e) => console.error("syncAllSquads failed", e));
  // Scores nobody answered in 48 hours become final.
  const finalized = await finalizeUnansweredScores().catch((e) => { console.error("finalizeUnansweredScores failed", e); return 0; });
  if (finalized) revalidatePath("/standings");
  return NextResponse.json({ ok: true, teams, finalized });
}
