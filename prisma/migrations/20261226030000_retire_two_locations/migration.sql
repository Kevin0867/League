-- Not used in Spring 2027: Mesa Tennis & Pickleball Center and Center Court - MAYO.
-- Archived, not deleted: their Fall practices and costs stay, and Facilities can
-- bring them back.
WITH retired AS (
  UPDATE "Facility" SET "archived" = true, "updatedAt" = now()
  WHERE NOT "archived" AND ("name" ILIKE '%mesa tennis%pickleball center%' OR "name" ILIKE '%center court%mayo%')
  RETURNING "id", "name"
)
INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "summary")
SELECT 'c' || md5('retire2027' || "id"), 'Facility', "id", 'facility.archive', 'Archived ' || "name" || ': not used in Spring 2027' FROM retired;
