-- Whether a season's fee covers one team shirt or tank per player. Off for every
-- existing season (Fall charged apparel separately); on for Spring 2027 Academy.
ALTER TABLE "Season" ADD COLUMN "uniformIncluded" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Season" SET "uniformIncluded" = true WHERE "matchFormat" = 'ROTATION' AND "program" = 'PURE_ACADEMY';
