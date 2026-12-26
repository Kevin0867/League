-- A dated court rent, so a new price never rewrites a past season's costs, and a
-- switch that keeps locations still being arranged off the public pages.
ALTER TABLE "Facility" ADD COLUMN "newRateCents" INTEGER;
ALTER TABLE "Facility" ADD COLUMN "newRateFrom" TIMESTAMP(3);
ALTER TABLE "Facility" ADD COLUMN "publicListed" BOOLEAN NOT NULL DEFAULT true;

-- Load the Court Availability sheet of December 2026 on the live app: courts, open
-- hours and rent from January 1. A location already there keeps its name, agreement,
-- earlier rates and own notes; its previous courts and hours go in the audit log. New
-- ones start as identified and hidden from the public pages.
DO $$
DECLARE
  loc RECORD;
  fid TEXT;
  old JSONB;
  made BOOLEAN;
  line TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Season" WHERE "program" = 'PURE_ACADEMY' AND NOT "isTest" AND "name" LIKE '%Fall 2026%') THEN
    RETURN;
  END IF;
  CREATE TEMP TABLE court_windows (key TEXT, dow TEXT, a TEXT, b TEXT) ON COMMIT DROP;
  INSERT INTO court_windows VALUES
      ('tava','MON','11:00','21:00'), ('tava','TUE','08:30','21:00'), ('tava','WED','08:30','21:00'), ('tava','THU','08:30','21:00'), ('tava','FRI','08:30','21:00'), ('tava','SAT','08:00','21:00'), ('tava','SUN','08:00','21:00'),
      ('rad','MON','08:00','21:00'), ('rad','TUE','08:00','21:00'), ('rad','WED','08:00','21:00'), ('rad','THU','08:00','21:00'), ('rad','SAT','08:00','21:00'), ('rad','SUN','08:00','21:00'), ('rad','FRI','08:00','17:00'),
      ('rmcc','MON','08:00','12:00'), ('rmcc','TUE','08:00','12:00'), ('rmcc','WED','08:00','12:00'), ('rmcc','THU','08:00','12:00'), ('rmcc','FRI','08:00','12:00'), ('rmcc','MON','17:00','21:00'), ('rmcc','TUE','17:00','21:00'), ('rmcc','WED','17:00','21:00'), ('rmcc','FRI','17:00','21:00'), ('rmcc','THU','18:00','20:00'),
      ('victorium','MON','08:00','12:00'), ('victorium','TUE','08:00','12:00'), ('victorium','WED','08:00','12:00'), ('victorium','THU','08:00','12:00'), ('victorium','FRI','08:00','12:00'), ('victorium','SAT','08:00','12:00'),
      ('oasis','MON','08:00','17:00'), ('oasis','TUE','08:00','17:00'), ('oasis','WED','08:00','17:00'), ('oasis','THU','08:00','17:00'), ('oasis','FRI','08:00','17:00'), ('oasis','SAT','08:00','17:00'), ('oasis','SUN','13:00','17:00'),
      ('dojo','MON','12:00','16:00'), ('dojo','TUE','12:00','16:00'), ('dojo','WED','12:00','16:00'), ('dojo','THU','12:00','16:00'), ('dojo','FRI','12:00','16:00'),
      ('dustin','MON','08:00','12:00'), ('dustin','TUE','08:00','12:00'), ('dustin','WED','08:00','12:00'), ('dustin','THU','08:00','12:00'), ('dustin','FRI','08:00','12:00'), ('dustin','SAT','08:00','12:00'), ('dustin','SUN','08:00','12:00'),
      ('goodyear','MON','08:00','12:00'), ('goodyear','MON','17:00','21:00'), ('goodyear','TUE','08:00','12:00'), ('goodyear','TUE','17:00','21:00'), ('goodyear','WED','08:00','12:00'), ('goodyear','WED','17:00','21:00'), ('goodyear','THU','08:00','12:00'), ('goodyear','THU','17:00','21:00'), ('goodyear','FRI','08:00','12:00'), ('goodyear','FRI','17:00','21:00'), ('goodyear','SAT','08:00','12:00'), ('goodyear','SAT','17:00','21:00'), ('goodyear','SUN','08:00','12:00'), ('goodyear','SUN','17:00','21:00');
  FOR loc IN SELECT * FROM (VALUES
      ('tava', ARRAY['%tava%'], 'Tava''s House', NULL::text, NULL::text, true, 4, 1200, NULL::text, 'Not available Monday 6:30 to 11:00 AM or Tuesday to Friday 6:30 to 8:30 AM.'),
      ('rad', ARRAY['%alex rad%'], 'Alex Rad''s House', 'Scottsdale', NULL::text, true, 2, 1000, NULL::text, 'Not available Friday after 5 PM.'),
      ('rmcc', ARRAY['%red mountain%','%rmcc%'], 'Red Mountain Ranch Country Club', 'Mesa', NULL::text, false, 4, 500, NULL::text, 'No weekend or midday hours. Thursday evening is 6:00 to 8:00 PM only.'),
      ('victorium', ARRAY['%victorium%'], 'Victorium', 'Scottsdale', NULL::text, false, 2, 1000, NULL::text, 'Mornings only, Monday to Saturday.'),
      ('oasis', ARRAY['%oasis%'], 'Oasis Church', 'Phoenix', NULL::text, false, 4, 0, NULL::text, 'Courts can only be reserved 30 days in advance, at https://occphx.com/pickle. Closes at 5 PM, no evenings. Sunday from 1 PM.'),
      ('dojo', ARRAY['%dojo%'], 'Pickleball Dojo', NULL::text, NULL::text, false, 2, 2000, NULL::text, 'Weekdays noon to 4 PM only.'),
      ('dustin', ARRAY['%dustin%','%mccorchuk%'], 'Dustin McCorchuk''s Courts', NULL::text, NULL::text, true, 2, 2000, 'NO_LIGHTS', 'Mornings only. No lights.'),
      ('phoenix', ARRAY['%city of phoenix%'], 'City of Phoenix', 'Phoenix', NULL::text, false, 0, 0, NULL::text, 'First come, first served. Courts can''t be reserved, so one can''t be guaranteed.'),
      ('tempe', ARRAY['%city of tempe%'], 'City of Tempe', NULL::text, 'Tempe', false, 0, NULL::int, NULL::text, 'Pending. Met December 14 about using their courts for practices; waiting to hear back.'),
      ('goodyear', ARRAY['%city of goodyear%'], 'City of Goodyear', NULL::text, 'Goodyear', false, 1, 1200, NULL::text, 'One court, reserved at https://www.goodyearaz.gov/government/departments/parks-recreation/rentals/court-rentals. PURE needs a business license and certificate of insurance on file to reserve.'),
      ('anthem', ARRAY['%anthem%'], 'Anthem Courts', 'Anthem', NULL::text, false, 0, NULL::int, NULL::text, 'Pending. Courts, hours and rate to be confirmed.')
    ) AS v(key, pats, name, market, area, private, courts, cents, lights, note) LOOP
    SELECT f."id" INTO fid FROM "Facility" f WHERE NOT f."archived" AND f."name" ILIKE ANY (loc.pats)
      ORDER BY (SELECT count(*) FROM "Session" s WHERE s."facilityId" = f."id") DESC, f."createdAt" LIMIT 1;
    made := fid IS NULL;
    line := 'Spring 2027: ' || loc.note;
    IF made THEN
      fid := 'c' || md5('court2027' || loc.key);
      INSERT INTO "Facility" ("id", "name", "market", "generalArea", "isPrivate", "facilityType", "courtCount", "newRateCents", "newRateFrom", "lights", "notes", "publicListed", "updatedAt")
      VALUES (fid, loc.name, loc.market, loc.area, loc.private, CASE WHEN loc.private THEN 'PRIVATE_RESIDENCE' WHEN loc.name LIKE 'City of%' THEN 'PARK' END, loc.courts, loc.cents,
        CASE WHEN loc.cents IS NOT NULL THEN TIMESTAMP '2027-01-01 12:00:00' END, loc.lights, line, false, now());
      old := NULL;
    ELSE
      SELECT jsonb_build_object('courtCount', f."courtCount", 'hours', COALESCE((SELECT jsonb_agg(jsonb_build_object('day', b."dayOfWeek", 'from', b."startTime", 'to', b."endTime", 'courts', b."courtCount", 'kind', b."kind")) FROM "CourtBlock" b WHERE b."facilityId" = fid), '[]'::jsonb))
        INTO old FROM "Facility" f WHERE f."id" = fid;
      UPDATE "Facility" SET
        "courtCount" = CASE WHEN loc.courts > 0 THEN loc.courts ELSE "courtCount" END,
        "newRateCents" = COALESCE(loc.cents, "newRateCents"),
        "newRateFrom" = CASE WHEN loc.cents IS NOT NULL THEN TIMESTAMP '2027-01-01 12:00:00' ELSE "newRateFrom" END,
        "lights" = COALESCE("lights", loc.lights),
        "notes" = CASE WHEN COALESCE("notes", '') = '' THEN line ELSE "notes" || E'\n' || line END,
        "updatedAt" = now()
      WHERE "id" = fid;
    END IF;
    IF EXISTS (SELECT 1 FROM court_windows w WHERE w.key = loc.key) THEN
      DELETE FROM "CourtBlock" WHERE "facilityId" = fid;
      INSERT INTO "CourtBlock" ("id", "facilityId", "dayOfWeek", "startTime", "endTime", "courtCount", "kind")
      SELECT 'c' || md5(fid || w.dow || w.a), fid, w.dow, w.a, w.b, loc.courts, 'AVAILABLE' FROM court_windows w WHERE w.key = loc.key;
    END IF;
    INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "summary", "metadata")
    VALUES ('c' || md5('court2027audit' || fid), 'Facility', fid, CASE WHEN made THEN 'facility.create' ELSE 'facility.update' END,
      CASE WHEN made THEN 'Added ' ELSE 'Updated courts, hours and 2027 rent for ' END || loc.name || ' from the Court Availability sheet', CASE WHEN old IS NULL THEN NULL ELSE jsonb_build_object('before', old)::text END);
  END LOOP;
END $$;
