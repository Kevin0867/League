-- Each season carries its own match format. Existing seasons keep the Fall
-- format (doubles lines + exhibition); Spring 2027 onward is created as ROTATION.
ALTER TABLE "Season" ADD COLUMN "matchFormat" TEXT NOT NULL DEFAULT 'LINES';

-- A 4-player ACP squad points back at the Academy team it was drawn from.
ALTER TABLE "Team" ADD COLUMN "parentTeamId" TEXT;
CREATE INDEX "Team_parentTeamId_idx" ON "Team"("parentTeamId");
