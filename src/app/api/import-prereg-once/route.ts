import { createHash } from "crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { loadPreregistrations, PREREGISTERED, preregSeason, readPreregistrations } from "@/lib/domain/preregImport";

// TEMPORARY, to be removed once used: loads the one preregistration file Kevin asked to
// have uploaded. It takes that exact file and nothing else (matched by its fingerprint),
// answers with counts only, and loading it twice adds nothing.
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const FILE = { bytes: 14445, sha256: "c4e66dad3528533bc01d289b4fc2c0e1e8cc6de0f79288704b92cd77486f71ee" };

export async function POST(req: Request) {
  if (Number(req.headers.get("content-length") ?? 0) !== FILE.bytes) return new NextResponse(null, { status: 404 });
  const buf = Buffer.from(await req.arrayBuffer());
  if (buf.length !== FILE.bytes || createHash("sha256").update(buf).digest("hex") !== FILE.sha256) return new NextResponse(null, { status: 404 });
  const read = readPreregistrations(buf);
  const season = await preregSeason();
  if (!read || !season) return NextResponse.json({ error: read ? "no Spring season" : "unreadable" }, { status: 409 });
  const r = await loadPreregistrations(read.rows, season);
  await audit({ actorId: null, entityType: "Season", entityId: season.id, action: "preregistrations.import", summary: `Loaded ${r.added} preregistration(s) into ${season.name}; ${r.already} already there` });
  const byDivision = await prisma.registration.groupBy({ by: ["divisionId"], where: { seasonId: season.id, sourceStatus: PREREGISTERED }, _count: { _all: true } });
  const name = new Map(season.divisions.map((d) => [d.id, d.name]));
  return NextResponse.json({
    season: season.name, added: r.added, alreadyThere: r.already, alreadyOnFile: r.matched, signedUpTwice: read.repeats.length, withoutDivision: r.noDivision.length,
    byDivision: Object.fromEntries(byDivision.map((d) => [name.get(d.divisionId ?? "") ?? "none", d._count._all])),
  });
}
