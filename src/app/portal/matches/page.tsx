import { requireUser } from "@/lib/rbac";
import { mintConsoleTicket } from "@/lib/auth";
import { CoachLeagueMatches } from "@/app/console/league/CoachLeagueMatches";
import { MATCH_ERRORS, MATCH_OK, matchError } from "@/app/console/league/messages";

export const dynamic = "force-dynamic";
export const metadata = { title: "Matches" };

// Players run their own ACP matches here: any player on the team, or a player's
// parent, submits the line-up and scores, and confirms or disputes what the other
// team entered. Coaches and outside teams' captains can use it too.
export default async function PortalMatchesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const session = await requireUser();
  const sp = await searchParams;
  const ticket = await mintConsoleTicket();
  return (
    <div className="space-y-6">
      {sp.ok && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{MATCH_OK[sp.ok] ?? "Done."}</p>}
      {sp.err && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{matchError(sp.err, sp.msg, MATCH_ERRORS)}</p>}
      <CoachLeagueMatches personId={session.personId ?? ""} ticket={ticket} returnTo="/portal/matches" />
    </div>
  );
}
