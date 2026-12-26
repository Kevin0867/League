-- Fall 2026 has ended: stop inviting people to join its teams. The teams, players and
-- payments are untouched.
WITH closed AS (
  UPDATE "Team" t SET "acceptingSignups" = false, "updatedAt" = now()
  FROM "Season" s
  WHERE s."id" = t."seasonId" AND s."endDate" < TIMESTAMP '2027-01-01' AND t."acceptingSignups"
  RETURNING t."seasonId"
)
INSERT INTO "AuditLog" ("id", "entityType", "entityId", "action", "summary")
SELECT 'c' || md5('closefall' || "seasonId"), 'Season', "seasonId", 'team.signups.close', 'Closed sign-ups for ' || count(*) || ' team(s) of a season that has ended' FROM closed GROUP BY "seasonId";
