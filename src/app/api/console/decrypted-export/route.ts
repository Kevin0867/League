import { prisma } from "@/lib/db";
import { getSession } from "@/lib/auth";
import { isAdmin } from "@/lib/rbac";
import { decryptField } from "@/lib/crypto";
import { toCsv, csvResponse } from "@/lib/csv";
import { audit } from "@/lib/audit";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// TEMPORARY — admin-only, audit-logged export of DECRYPTED sensitive fields, used
// once to migrate data to a new host. The running app holds FIELD_ENCRYPTION_KEY
// in memory, so it can decrypt the AES-256-GCM fields even though the key value
// itself is unreadable (stored as a Vercel "Sensitive" variable). The new host
// re-encrypts this plaintext under its own freshly generated key on import.
//
// ⚠️  REMOVE THIS ROUTE and redeploy immediately after the file is downloaded.
//
// Output: one CSV. `recordType` is "person" or "registration"; person rows carry
// the Person fields, registration rows carry medicalDisclosures keyed by
// registrationId (+ personId). decryptField is idempotent and returns any legacy
// plaintext/null unchanged, so every row is safe to decrypt.
export async function GET() {
  const session = await getSession();
  if (!session || !isAdmin(session.roles ?? [session.role])) {
    return new Response("Unauthorized", { status: 401 });
  }

  const [persons, regs] = await Promise.all([
    prisma.person.findMany({
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        address: true,
        emergencyName: true,
        emergencyPhone: true,
        emergencyEmail: true,
        emergencyRelation: true,
        emergencyName2: true,
        emergencyPhone2: true,
        emergencyRelation2: true,
        medicalNotes: true,
      },
      orderBy: { id: "asc" },
    }),
    prisma.registration.findMany({
      select: { id: true, personId: true, medicalDisclosures: true },
      orderBy: { id: "asc" },
    }),
  ]);

  const d = (v: string | null) => decryptField(v) ?? "";

  const rows: Record<string, unknown>[] = [];
  for (const p of persons) {
    rows.push({
      recordType: "person",
      personId: p.id,
      registrationId: "",
      firstName: p.firstName,
      lastName: p.lastName,
      email: p.email ?? "",
      address: d(p.address),
      emergencyName: d(p.emergencyName),
      emergencyPhone: d(p.emergencyPhone),
      emergencyEmail: d(p.emergencyEmail),
      emergencyRelation: d(p.emergencyRelation),
      emergencyName2: d(p.emergencyName2),
      emergencyPhone2: d(p.emergencyPhone2),
      emergencyRelation2: d(p.emergencyRelation2),
      medicalNotes: d(p.medicalNotes),
      medicalDisclosures: "",
    });
  }
  for (const r of regs) {
    rows.push({
      recordType: "registration",
      personId: r.personId,
      registrationId: r.id,
      firstName: "",
      lastName: "",
      email: "",
      address: "",
      emergencyName: "",
      emergencyPhone: "",
      emergencyEmail: "",
      emergencyRelation: "",
      emergencyName2: "",
      emergencyPhone2: "",
      emergencyRelation2: "",
      medicalNotes: "",
      medicalDisclosures: d(r.medicalDisclosures),
    });
  }

  const columns = [
    "recordType",
    "personId",
    "registrationId",
    "firstName",
    "lastName",
    "email",
    "address",
    "emergencyName",
    "emergencyPhone",
    "emergencyEmail",
    "emergencyRelation",
    "emergencyName2",
    "emergencyPhone2",
    "emergencyRelation2",
    "medicalNotes",
    "medicalDisclosures",
  ];

  await audit({
    actorId: session.userId,
    entityType: "DataExport",
    entityId: "decrypted-export",
    action: "decrypted-pii-export",
    summary: `Decrypted PII export: ${persons.length} persons, ${regs.length} registrations, by ${session.email}`,
    metadata: { persons: persons.length, registrations: regs.length },
  });

  return csvResponse("decrypted-pii-export.csv", toCsv(rows, columns));
}
