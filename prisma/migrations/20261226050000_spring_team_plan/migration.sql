-- A coach penciled in while a season is planned, who sees nothing until confirmed, and
-- a note for whoever is planning.
ALTER TABLE "Team" ADD COLUMN "plannedCoachId" TEXT;
ALTER TABLE "Team" ADD COLUMN "planNote" TEXT;

-- Load the drafted Spring 2027 Academy teams on the live app: unpublished, closed to
-- sign-ups, and with no coach attached. Skipped where Spring already has teams.
WITH spring AS (
  SELECT s."id" FROM "Season" s
  WHERE s."program" = 'PURE_ACADEMY' AND NOT s."isTest" AND s."name" = 'PURE Academy — Spring 2027'
    AND NOT EXISTS (SELECT 1 FROM "Team" t WHERE t."seasonId" = s."id")
), draft(market, code, color, division, gender, place, dow, start, first, last, note) AS (VALUES
  ('Mesa', 'W3.0', 'Purple', 'Women''s 3.0 & Under', 'FEMALE', '%red mountain%', 'MON', '09:00', 'Stephanie', 'Newton', 'Moved: Tava’s isn’t open Monday until 11 AM. Fall: Tava''s, Mon 9 AM.'),
  ('Mesa', 'W3.0', 'White', 'Women''s 3.0 & Under', 'FEMALE', '%red mountain%', 'THU', '18:00', 'Kyle', 'Morris', 'New location. Starts at 6: RMCC closes at 8 on Thursday. Fall: Mesa Tennis Center, Thu 7 PM.'),
  ('Mesa', 'W3.0', 'Green', 'Women''s 3.0 & Under', 'FEMALE', '%tava%', 'THU', '19:00', 'Belani', 'Soto', 'New location. Fall: Mesa Tennis Center, Thu 7 PM. Assistant in Fall: Stephanie Newton.'),
  ('Gilbert', 'W3.0', 'Red', 'Women''s 3.0 & Under', 'FEMALE', '%tava%', 'MON', '19:00', 'Jim', 'Lewallen', 'Gilbert 3.0 Blue in Fall. Red here because Scottsdale W3.0 is also Blue. Check it’s a women’s team.'),
  ('Mesa', 'W3.5', 'Red', 'Women''s 3.5', 'FEMALE', '%red mountain%', 'WED', '08:00', 'Stephanie', 'Newton', NULL),
  ('Mesa', 'W3.5', 'Blue', 'Women''s 3.5', 'FEMALE', '%red mountain%', 'WED', '19:00', 'Kelsea', 'Morris', NULL),
  ('Mesa', 'W3.5', 'Purple', 'Women''s 3.5', 'FEMALE', '%red mountain%', 'MON', '19:00', 'Brandon', 'Beltran', NULL),
  ('Gilbert', 'W3.5', 'Green', 'Women''s 3.5', 'FEMALE', '%red mountain%', 'MON', '09:00', 'Andrew', 'Reiff', 'New location, in Mesa. Tava’s isn’t open Monday until 11 AM. Fall: Sara Coon, Mon 9 AM.'),
  ('Mesa', 'W4.0', 'Red', 'Women''s 4.0', 'FEMALE', '%red mountain%', 'TUE', '08:00', 'Stephanie', 'Newton', 'New location. Fall: Mesa Tennis Center, Tue 8 AM.'),
  ('Mesa', 'W4.5', 'Red', 'Women''s 4.5+', 'FEMALE', '%red mountain%', 'THU', '09:00', 'Stephanie', 'Newton', NULL),
  ('Mesa', 'M3.5', 'Black', 'Men''s 3.5', 'MALE', '%tava%', 'THU', '19:00', 'Brandon', 'Beltran', 'New location. Fall: Mesa Tennis Center, Thu 7 PM.'),
  ('Mesa', 'M4.0', 'Red', 'Men''s 4.0', 'MALE', '%red mountain%', 'WED', '19:00', 'Brandon', 'Beltran', 'New location. Fall: Mesa Tennis Center, Wed 7–8 PM.'),
  ('Gilbert', 'M4.0', 'Black', 'Men''s 4.0', 'MALE', '%tava%', 'WED', '19:00', 'Stephanie', 'Newton', 'New location. Fall: Center Court Gilbert, Wed 7 PM.'),
  ('Mesa', 'ELE', 'Red', 'Youth — Elementary', NULL, '%red mountain%', 'MON', '17:00', 'Andrew', 'Reiff', NULL),
  ('Mesa', 'MID', 'Blue', 'Youth — Middle School', NULL, '%red mountain%', 'WED', '17:00', 'Joshua', 'Philp', 'New location. Fall: Mesa Tennis Center, Wed 5 PM.'),
  ('Mesa', 'MID', 'Red', 'Youth — Middle School', NULL, '%red mountain%', 'WED', '17:00', 'Brandon', 'Beltran', 'New location. Fall: Mesa Tennis Center, Wed 5 PM.'),
  ('Mesa', 'HS', 'Red', 'Youth — High School', NULL, '%red mountain%', 'TUE', '19:00', 'Stephanie', 'Newton', NULL),
  ('Scottsdale', 'W3.0', 'Black', 'Women''s 3.0 & Under', 'FEMALE', '%victorium%', 'MON', '09:00', 'Lauri', 'Burgett', 'New location. Fall: MAYO, Mon 9 AM.'),
  ('Scottsdale', 'W3.0', 'Blue', 'Women''s 3.0 & Under', 'FEMALE', '%victorium%', 'WED', '10:00', 'Jim', 'Lewallen', NULL),
  ('Scottsdale', 'W3.0', 'Orange', 'Women''s 3.0 & Under', 'FEMALE', '%alex rad%', 'WED', '19:00', 'Chase', 'Distefano', NULL),
  ('Scottsdale', 'W3.5', 'Black', 'Women''s 3.5', 'FEMALE', '%victorium%', 'FRI', '10:00', 'Lauri', 'Burgett', 'New location. Fall: MAYO, Fri 10–11 AM.'),
  ('Scottsdale', 'W3.5', 'White', 'Women''s 3.5', 'FEMALE', '%alex rad%', 'THU', '19:00', 'Lauri', 'Burgett', 'New location. Fall: MAYO, Thu 7 PM.'),
  ('Scottsdale', 'W3.5', 'Yellow', 'Women''s 3.5', 'FEMALE', '%alex rad%', 'FRI', '09:00', 'Stephanie', 'Newton', NULL),
  ('Scottsdale', 'W4.0', 'Green', 'Women''s 4.0', 'FEMALE', '%alex rad%', 'MON', '17:00', 'Lauri', 'Burgett', 'New location. Fall: Shea DD, Mon 5 PM.'),
  ('Scottsdale', 'W4.5', 'Blue', 'Women''s 4.5+', 'FEMALE', '%alex rad%', 'FRI', '12:30', 'Lauri', 'Burgett', 'New location. 30 minutes later so Lauri can get there from Victorium. Fall: MAYO, Fri 12 PM.'),
  ('Scottsdale', 'M3.5', 'Blue', 'Men''s 3.5', 'MALE', '%alex rad%', 'TUE', '19:00', 'Chase', 'Distefano', NULL),
  ('Scottsdale', 'ELE', 'Blue', 'Youth — Elementary', NULL, '%alex rad%', 'TUE', '17:00', 'Jim', 'Lewallen', 'New day and time: Alex Rad’s is full Wednesday afternoon. Fall: Private homes, Wed 4 PM.'),
  ('Scottsdale', 'HS', 'Green', 'Youth — High School', NULL, '%alex rad%', 'WED', '17:00', 'Janos', 'Hadik', NULL),
  ('Scottsdale', 'HS', 'Black', 'Youth — High School', NULL, '%red mountain%', 'FRI', '19:00', 'Randall', 'Mercado', 'New location, still in Mesa. Nothing in Scottsdale is open Friday evening. Fall: Mesa Tennis Center, Fri 7 PM. Assistant in Fall: Andre Mercado.')
), made AS (
  INSERT INTO "Team" ("id", "name", "seasonId", "divisionId", "market", "club", "divisionCode", "color", "gender", "facilityId", "dayOfWeek", "startTime", "capacity", "origin", "published", "acceptingSignups", "plannedCoachId", "planNote", "updatedAt")
  SELECT 'c' || md5('spring2027team' || d.market || d.code || d.color), 'PURE ' || d.market || ' ' || d.code || ' ' || d.color, spring."id",
    (SELECT v."id" FROM "Division" v WHERE v."seasonId" = spring."id" AND v."name" = d.division LIMIT 1), d.market, 'PURE', d.code, d.color, d.gender,
    (SELECT f."id" FROM "Facility" f WHERE NOT f."archived" AND f."name" ILIKE d.place ORDER BY (SELECT count(*) FROM "CourtBlock" b WHERE b."facilityId" = f."id") DESC, f."createdAt" LIMIT 1),
    d.dow, d.start, 8, 'PURE_ACADEMY', false, false,
    (SELECT c."id" FROM "Coach" c JOIN "Person" p ON p."id" = c."personId" WHERE lower(trim(p."firstName")) = lower(d.first) AND lower(trim(p."lastName")) = lower(d.last) LIMIT 1),
    concat_ws(' ', d.note, CASE WHEN NOT EXISTS (SELECT 1 FROM "Coach" c JOIN "Person" p ON p."id" = c."personId" WHERE lower(trim(p."firstName")) = lower(d.first) AND lower(trim(p."lastName")) = lower(d.last)) THEN 'Planned coach ' || d.first || ' ' || d.last || ' wasn’t found.' END),
    now()
  FROM draft d CROSS JOIN spring
  RETURNING "id", "name"
)
INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "summary")
SELECT 'c' || md5('plan2027' || "id"), 'Team', "id", 'team.create', 'Drafted ' || "name" || ' for Spring 2027' FROM made;

-- Two mistakes on the public Locations page: amenities typed into an area, and a
-- location with no city.
UPDATE "Facility" SET "generalArea" = 'Gilbert/Mesa', "notes" = concat_ws(E'\n', NULLIF("notes", ''), 'Lights, bathrooms, drinking fountain.'), "updatedAt" = now()
  WHERE NOT "archived" AND "generalArea" ILIKE 'lights, bathrooms%';
UPDATE "Facility" SET "market" = 'Scottsdale', "updatedAt" = now()
  WHERE NOT "archived" AND "name" ILIKE 'victorium%' AND COALESCE("market", '') = '';
