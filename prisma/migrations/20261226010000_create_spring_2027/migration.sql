-- Create the Spring 2027 seasons on the live app, the same records the "Create
-- Spring 2027" button in Season Setup makes. Both start inactive. Does nothing where
-- there is no live Fall 2026 Academy season (new installs, tests) or where a Spring
-- season already exists.
DO $$
DECLARE
  p RECORD;
  sid TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Season" WHERE "program" = 'PURE_ACADEMY' AND "active" AND NOT "isTest" AND "name" LIKE '%Fall 2026%') THEN
    RETURN;
  END IF;
  FOR p IN SELECT * FROM (VALUES ('PURE_ACADEMY', 'PURE Academy — Spring 2027'), ('ACP', 'Arizona Club Pickleball — Spring 2027')) AS v(program, name) LOOP
    IF EXISTS (SELECT 1 FROM "Season" WHERE "program" = p.program AND NOT "isTest" AND "startDate" <= '2027-04-04 12:00:00' AND "endDate" >= '2027-02-01 12:00:00') THEN
      CONTINUE;
    END IF;
    sid := 'c' || md5('spring2027' || p.program);
    INSERT INTO "Season" ("id", "name", "program", "startDate", "endDate", "active", "matchFormat", "uniformIncluded", "apparelTaxBps", "installmentDays", "practiceMakeups", "calendar")
    VALUES (sid, p.name, p.program, '2027-02-01 12:00:00', '2027-04-04 12:00:00', false, 'ROTATION', false, 800,
      CASE WHEN p.program = 'PURE_ACADEMY' THEN 14 ELSE 30 END, p.program = 'PURE_ACADEMY',
      '[{"kind": "practice", "week": 1, "focus": "Practice", "endISO": "2027-02-07", "practice": true, "startISO": "2027-02-01", "milestone": "Season opens"}, {"kind": "practice", "week": 2, "focus": "Practice", "endISO": "2027-02-14", "practice": true, "startISO": "2027-02-08"}, {"kind": "league", "week": 3, "focus": "Practice + ACP match 1", "endISO": "2027-02-21", "practice": true, "startISO": "2027-02-15", "milestone": "ACP League Week 1"}, {"kind": "league", "week": 4, "focus": "Practice + ACP match 2", "endISO": "2027-02-28", "practice": true, "startISO": "2027-02-22"}, {"kind": "league", "week": 5, "focus": "Practice + ACP match 3", "endISO": "2027-03-07", "practice": true, "startISO": "2027-03-01"}, {"kind": "break", "week": null, "focus": "Break — no practices or matches", "endISO": "2027-03-14", "startISO": "2027-03-08"}, {"kind": "league", "week": 6, "focus": "Practice + ACP match 4", "endISO": "2027-03-21", "practice": true, "startISO": "2027-03-15"}, {"kind": "league", "week": 7, "focus": "Practice + ACP match 5", "endISO": "2027-03-28", "practice": true, "startISO": "2027-03-22"}, {"kind": "championship", "week": 8, "focus": "Practice + ACP championships (qualifying teams)", "endISO": "2027-04-04", "practice": true, "startISO": "2027-03-29", "milestone": "ACP Championships"}]'::jsonb);
    INSERT INTO "Division" ("id", "seasonId", "name", "divisionType", "minRating", "maxRating")
    SELECT 'c' || md5(sid || d.name), sid, d.name, d.type, d.lo, d.hi FROM (VALUES
      ('Youth — Elementary', 'SCHOOL_LEVEL', NULL::float8, NULL::float8),
      ('Youth — Middle School', 'SCHOOL_LEVEL', NULL, NULL),
      ('Youth — High School', 'SCHOOL_LEVEL', NULL, NULL),
      ('Women''s 3.0 & Under', 'DUPR_BAND', NULL, 3.0),
      ('Women''s 3.5', 'DUPR_BAND', 3.0, 3.5),
      ('Women''s 4.0', 'DUPR_BAND', 3.5, 4.0),
      ('Women''s 4.5+', 'DUPR_BAND', 4.0, NULL),
      ('Men''s 3.5', 'DUPR_BAND', NULL, 3.5),
      ('Men''s 4.0', 'DUPR_BAND', 3.5, 4.0),
      ('Men''s 4.5+', 'DUPR_BAND', 4.0, NULL)
    ) AS d(name, type, lo, hi);
    INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "summary")
    VALUES ('c' || md5('audit' || sid), 'Season', sid, 'season.create', 'Created ' || p.name || ' (8 weeks, 10 divisions, inactive)');
  END LOOP;
END $$;
