import "server-only";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { dispatchMessage } from "@/lib/messaging";
import { formatDate } from "@/lib/time";
import { ROTATION_TYPE } from "@/lib/domain/rotation";

// Captains run rotation matches without staff there, so nobody chases a missing
// confirmation: entered scores the other team neither accepts nor disputes
// become final by themselves.

/** Hours the other team has to accept or dispute entered scores. */
export const CONFIRM_HOURS = 48;
export const confirmBy = (proposedAt: Date): Date => new Date(proposedAt.getTime() + CONFIRM_HOURS * 3.6e6);

/**
 * Make a match's proposed scores final: into the standings, queued for DUPR, and
 * both teams told. Returns false if they're no longer pending (just disputed,
 * accepted or re-entered), so two people — or a person and the timer — can't both
 * act. `proposedBefore` limits it to scores that have waited long enough.
 */
export async function finalizeProposedScores(
  fixtureId: string,
  { senderId, proposedBefore }: { senderId: string | null; proposedBefore?: Date },
): Promise<boolean> {
  const claimed = await prisma.fixture.updateMany({
    where: { id: fixtureId, scoreStatus: "PROPOSED", ...(proposedBefore ? { scoreProposedAt: { lte: proposedBefore } } : {}) },
    data: { status: "COMPLETED", scoreStatus: "ACCEPTED", scoreAcceptedAt: new Date(), scoreNote: null },
  });
  if (!claimed.count) return false;
  const fixture = await prisma.fixture.findUniqueOrThrow({ where: { id: fixtureId }, select: { seasonId: true, homeTeamId: true, awayTeamId: true, scheduledAt: true } });
  await prisma.duprSubmission.upsert({
    where: { fixtureId },
    create: { fixtureId, status: "PENDING" },
    update: { status: "PENDING", lastError: null },
  });
  const day = formatDate(fixture.scheduledAt);
  for (const teamId of [fixture.homeTeamId, fixture.awayTeamId].filter((x): x is string => !!x)) {
    await dispatchMessage({
      senderId, seasonId: fixture.seasonId,
      audienceType: "TEAM", audienceRef: teamId,
      channels: ["IN_APP"], triggerType: "MATCH_NOTICE",
      subject: "Match result confirmed",
      body: proposedBefore
        ? `The scores for the match on ${day} weren't disputed within ${CONFIRM_HOURS} hours, so the result is now final and on the leaderboard. If something is wrong, contact the office.`
        : `Both teams have agreed the scores for the match on ${day}. The result is now final and on the leaderboard.`,
    });
  }
  return true;
}

/** Finalize every rotation match whose scores have waited out the window. Never
 *  one that hasn't been played yet. Runs on a timer. */
export async function finalizeUnansweredScores(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - CONFIRM_HOURS * 3.6e6);
  const due = await prisma.fixture.findMany({
    where: {
      matchType: ROTATION_TYPE, scoreStatus: "PROPOSED", status: { in: ["SCHEDULED", "CONFIRMED"] },
      scoreProposedAt: { lte: cutoff }, scheduledAt: { lte: now },
    },
    select: { id: true },
  });
  let done = 0;
  for (const f of due) {
    if (!(await finalizeProposedScores(f.id, { senderId: null, proposedBefore: cutoff }))) continue;
    done++;
    await audit({ actorId: null, entityType: "Fixture", entityId: f.id, action: "SCORE_ACCEPTED", summary: `Proposed scores not answered in ${CONFIRM_HOURS} hours; match completed automatically` });
  }
  return done;
}
