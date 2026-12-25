-- Substitutes in ACP matches: certified by the team's captain or coach, checked
-- by the app, with exceptions decided by the Commissioner.
CREATE TABLE "MatchSub" (
    "id" TEXT NOT NULL,
    "fixtureId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "replacesId" TEXT,
    "certifiedRating" DOUBLE PRECISION,
    "certifiedById" TEXT,
    "certifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "note" TEXT,
    "ratingReview" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MatchSub_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MatchSub_fixtureId_teamId_personId_key" ON "MatchSub"("fixtureId", "teamId", "personId");
CREATE INDEX "MatchSub_personId_idx" ON "MatchSub"("personId");
ALTER TABLE "MatchSub" ADD CONSTRAINT "MatchSub_fixtureId_fkey" FOREIGN KEY ("fixtureId") REFERENCES "Fixture"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MatchSub" ADD CONSTRAINT "MatchSub_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Person" ADD COLUMN "leagueSuspendedAt" TIMESTAMP(3);
ALTER TABLE "Person" ADD COLUMN "leagueSuspensionNote" TEXT;
