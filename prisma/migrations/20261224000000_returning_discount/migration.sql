-- Returning-player discount: percent off the season fee for a player who has a
-- prior PURE Academy season registration. 0 = off.
ALTER TABLE "RateConfig" ADD COLUMN "returningDiscountPct" INTEGER NOT NULL DEFAULT 0;

-- Activate at 10% on existing rate config(s) so returning players are discounted
-- now, and the next season's rate config carries it forward.
UPDATE "RateConfig" SET "returningDiscountPct" = 10;
