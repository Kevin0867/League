-- Days between payment-plan charges, per season, and the day a plan really began.
-- Existing seasons keep 30 days; Spring 2027 Academy charges 14 and 28 days after
-- signup. Spring shirts are taxed at 8%: 5.6% state, 0.7% Maricopa County, 1.7%
-- Scottsdale.
ALTER TABLE "Season" ADD COLUMN "installmentDays" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE "Payment" ADD COLUMN "installmentStartedAt" TIMESTAMP(3);
UPDATE "Season" SET "installmentDays" = 14, "apparelTaxBps" = 800
  WHERE "matchFormat" = 'ROTATION' AND "program" = 'PURE_ACADEMY';
