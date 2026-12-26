import { NextResponse } from "next/server";
import { verifyActionTicket } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { loadPreregistrations, preregSeason, readPreregistrations } from "@/lib/domain/preregImport";

// Upload of the preregistration export (.xlsx) from purepickleball.com. Same ticket
// auth as the enrollment import. Sends nothing to anyone.
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_BYTES = 4 * 1024 * 1024;

export async function POST(req: Request) {
  const back = (q: Record<string, string>) => NextResponse.redirect(new URL(`/console/import?${new URLSearchParams(q)}#prereg`, new URL(req.url).origin), 303);
  const form = await req.formData();
  const actor = await verifyActionTicket(form.get("ticket")?.toString(), "console.import");
  if (!actor) return back({ perr: "auth" });
  if (!["ADMIN", "COO", "DIRECTOR"].includes(actor.role)) return back({ perr: "role" });
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return back({ perr: "file" });
  if (file.size > MAX_BYTES) return back({ perr: "size" });
  const read = readPreregistrations(Buffer.from(await file.arrayBuffer()));
  if (!read?.rows.length) return back({ perr: "format" });
  const season = await preregSeason();
  if (!season) return back({ perr: "season" });
  const r = await loadPreregistrations(read.rows, season);
  await audit({ actorId: actor.userId, entityType: "Season", entityId: season.id, action: "preregistrations.import", summary: `Loaded ${r.added} preregistration(s) into ${season.name}; ${r.already} already there` });
  return back({ pok: "1", added: String(r.added), already: String(r.already), matched: String(r.matched), repeats: String(read.repeats.length), skipped: String(read.skipped) });
}
