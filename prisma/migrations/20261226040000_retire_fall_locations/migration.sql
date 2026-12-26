-- The Court Availability sheet is the full list for Spring 2027, so the Fall locations
-- that aren't on it are archived. Not deleted: their practices and costs stay, and
-- Facilities can bring any of them back.
WITH retired AS (
  UPDATE "Facility" SET "archived" = true, "updatedAt" = now()
  WHERE NOT "archived" AND "name" ILIKE ANY (ARRAY['shea dd%', 'sara coon%', 'joshua barrett%', 'center court gilbert%', 'emily nelson%', 'jim kloss%', 'joshua jackson%', 'joel massie%'])
  RETURNING "id", "name"
)
INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "summary")
SELECT 'c' || md5('retire2027' || "id"), 'Facility', "id", 'facility.archive', 'Archived ' || "name" || ': not used in Spring 2027' FROM retired;
