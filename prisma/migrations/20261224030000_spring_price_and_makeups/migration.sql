-- Per-season apparel sales tax and make-up practice policy. Existing seasons keep
-- 8% and no make-ups; Spring 2027 Academy charges its shirt on top of the fee at
-- 8.05% and reschedules cancelled practices.
ALTER TABLE "Season" ADD COLUMN "apparelTaxBps" INTEGER NOT NULL DEFAULT 800;
ALTER TABLE "Season" ADD COLUMN "practiceMakeups" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Season" SET "apparelTaxBps" = 805, "practiceMakeups" = true, "uniformIncluded" = false
  WHERE "matchFormat" = 'ROTATION' AND "program" = 'PURE_ACADEMY';
