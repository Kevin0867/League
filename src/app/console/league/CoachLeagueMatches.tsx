import { prisma } from "@/lib/db";
import { fixtureWhen, formatDateTime12, phoenixTodayInput } from "@/lib/time";
import { CONFIRM_HOURS, confirmBy } from "@/lib/domain/scoreConfirm";
import { StatusBadge } from "@/components/StatusBadge";
import { leagueWeekText } from "@/lib/domain/seasonCalendar";
import { matchTypeConfig, lineLabel, isCountingLine } from "@/lib/domain/matchType";
import { scoringFormatOf, maxGames, describeScoring } from "@/lib/domain/scoringFormat";
import { lineTitle } from "@/lib/domain/lineCategory";
import { ROTATION_TYPE, rotationLineup } from "@/lib/domain/rotation";
import { publicPlayerName } from "@/lib/domain/publicPlayer";
import { captainChoices, matchTeamIdsForPerson, runnerTeamIds } from "@/lib/domain/rotationMatch";
import { CaptainForm } from "@/components/CaptainForm";
import { MatchSubs } from "@/components/MatchSubs";
import { subSetup, subsForFixtures } from "@/lib/domain/matchSubs";
import { RotationLineupForm } from "@/components/RotationLineupForm";
import { RotationScoreFields } from "@/components/RotationScoreFields";

type ScoreLine = { lineNumber: number; title: string; isCounting: boolean; homePair?: string | null; awayPair?: string | null; games: { gameNumber: number; homeScore: number; awayScore: number }[] };

// The coach's own view of the League hub: only their teams' matches, with score
// entry (submitted as a proposal for the other team to accept), and accept /
// dispute controls when the opponent has entered scores first. All actions post
// to /api/console/league, which forces the acting team server-side and only
// allows a coach to touch their own matches. In the portal a team's captain gets the
// same tools (returnTo sends their forms back there); its other players and parents
// follow along, and can name a captain while the team has none.
export async function CoachLeagueMatches({ personId, ticket, returnTo = "/console/league" }: { personId: string; ticket: string; returnTo?: string }) {
  const portal = returnTo.startsWith("/portal");
  const today = phoenixTodayInput();
  const [followIds, runIds] = await Promise.all([matchTeamIdsForPerson(personId), runnerTeamIds(personId)]);
  const myTeamIds = new Set(followIds);
  const runs = new Set(runIds);
  const season = await prisma.season.findFirst({ where: { active: true, program: "ACP" }, select: { id: true, name: true } });

  if (!myTeamIds.size || !season) {
    return (
      <div className="card">
        <h1 className="text-xl font-bold text-slate-900">My matches</h1>
        <p className="mt-2 text-sm text-slate-500">No active league right now. When your team has scheduled matches, they&apos;ll appear here to enter and confirm scores.</p>
      </div>
    );
  }

  const fixtures = await prisma.fixture.findMany({
    where: {
      seasonId: season.id,
      OR: [{ homeTeamId: { in: [...myTeamIds] } }, { awayTeamId: { in: [...myTeamIds] } }],
    },
    include: {
      homeTeam: { select: { id: true, name: true, teamContactId: true, teamContact: { select: { firstName: true, lastName: true } }, members: { select: { personId: true, person: { select: { firstName: true, lastName: true } } } } } },
      awayTeam: { select: { id: true, name: true, teamContactId: true, teamContact: { select: { firstName: true, lastName: true } }, members: { select: { personId: true, person: { select: { firstName: true, lastName: true } } } } } },
      facility: { select: { name: true } },
      lines: { include: { games: true }, orderBy: { lineNumber: "asc" } },
      confirmations: { select: { personId: true, status: true } },
    },
    orderBy: [{ scheduledAt: "asc" }],
    take: 100,
  });

  // My rotation teams and their captains.
  const captainTeams = [...new Map(fixtures.filter((f) => f.matchType === ROTATION_TYPE).flatMap((f) => [f.homeTeam, f.awayTeam]).filter((t) => !!t && myTeamIds.has(t.id)).map((t) => [t!.id, t!])).values()];
  const [choices, subs, setups] = await Promise.all([
    captainChoices(captainTeams.map((t) => t.id)),
    subsForFixtures(fixtures.filter((f) => f.matchType === ROTATION_TYPE).map((f) => f.id)),
    subSetup(captainTeams.map((t) => t.id).filter((id) => runs.has(id))),
  ]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">My matches</h1>
        <p className="text-slate-500">{season.name} — {captainTeams.length && !runs.size ? "your team's matches, line-ups and results." : "enter your scores, and accept or dispute what the other team enters."}</p>
      </div>

      {captainTeams.map((t) => {
        const isMe = t.teamContactId === personId;
        const canChange = !t.teamContactId || runs.has(t.id);
        return (
          <div key={t.id} className={`card space-y-2 ${t.teamContactId ? "" : "border-l-4 border-amber-400"}`}>
            <h2 className="font-semibold text-slate-900">{t.name} captain: {t.teamContact ? `${t.teamContact.firstName} ${t.teamContact.lastName}${isMe ? " (you)" : ""}` : "not named yet"}</h2>
            <p className="text-sm text-slate-500">
              {isMe
                ? "Coaches and staff aren't at league matches, so you're the adult in charge. You set the line-up, enter the scores, and accept or dispute the other team's."
                : t.teamContactId
                  ? "The captain is in charge at matches: the line-up, the scores, and accepting or disputing the other team's."
                  : "Coaches and staff aren't at league matches, so every team needs a captain to be in charge, set the line-up and enter scores. The captain must be an adult player or a player's parent."}
            </p>
            {canChange && (t.teamContactId
              ? <details><summary className="cursor-pointer text-sm font-medium text-brand-700">Change captain</summary><div className="mt-2"><CaptainForm ticket={ticket} teamId={t.id} choices={choices.get(t.id) ?? []} current={t.teamContactId} returnTo={returnTo} /></div></details>
              : <CaptainForm ticket={ticket} teamId={t.id} choices={choices.get(t.id) ?? []} current={null} returnTo={returnTo} />)}
          </div>
        );
      })}

      {portal && fixtures.some((f) => f.matchType === ROTATION_TYPE) && (
        <details className="card" open={!fixtures.some((f) => f.status === "COMPLETED")}>
          <summary className="cursor-pointer font-semibold text-slate-900">How to run your match</summary>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm text-slate-600">
            <li>Before the match, each captain picks four players and numbers them 1 to 4. If the other team forfeits, those four still get credit for the match toward the championships.</li>
            <li>Short a player? Add a substitute under your line-up. Subs play free. You certify their rating, and they&apos;re cleared right away if it fits your division and their waiver is signed. Otherwise the Commissioner decides. The match counts toward the sub&apos;s own championship eligibility.</li>
            <li>Partners change every round. Once both line-ups are in, each game below shows who plays whom, on which court.</li>
            <li>Play three rounds on two courts: six games to 11, win by 2, side-out scoring.</li>
            <li>One captain enters all six scores.</li>
            <li>The other captain accepts them, or disputes them if something is wrong. The result counts once it&apos;s accepted, or after {CONFIRM_HOURS} hours if nobody answers.</li>
            <li>If rain or an injury stops the match, enter the completed games and tick &ldquo;We couldn&apos;t finish.&rdquo; The office arranges a day to play the rest. If that isn&apos;t possible, only the completed games count.</li>
          </ol>
          <p className="mt-3 text-sm text-slate-500">Can&apos;t find a substitute, or the other team didn&apos;t show? Contact the office at <a href="mailto:team@purepickleball.com" className="text-brand-700 underline">team@purepickleball.com</a>.</p>
        </details>
      )}

      {fixtures.length === 0 ? (
        <div className="card">
          <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
            No matches scheduled for your team yet. Your league matches will show up here.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {fixtures.map((f) => {
            // Usually one team; both when an Academy team's two squads meet.
            const mine = [f.homeTeamId, f.awayTeamId].filter((id): id is string => !!id && myTeamIds.has(id));
            const run = mine.filter((id) => runs.has(id));
            const myTeamId = mine[0] ?? null;
            const rotation = f.matchType === ROTATION_TYPE;
            const names = new Map([...(f.homeTeam?.members ?? []), ...(f.awayTeam?.members ?? [])].map((m) => [m.personId, `${m.person.firstName} ${m.person.lastName}`]));
            // Families see the other team as first name and last initial only.
            if (portal) for (const t of [f.homeTeam, f.awayTeam]) if (t && !myTeamIds.has(t.id)) for (const m of t.members) names.set(m.personId, publicPlayerName(m.person));
            // Substitutes aren't on the roster. Only the people running their team, and
            // coaches, see one in full.
            const matchSubs = subs.filter((s) => s.fixtureId === f.id);
            for (const s of matchSubs) if (!names.has(s.personId)) names.set(s.personId, `${!portal || runs.has(s.teamId) ? s.name : publicPlayerName(s.person)} (sub)`);
            const avail = new Map(f.confirmations.map((c) => [c.personId, c.status]));
            const deadline = rotation && f.scoreProposedAt ? `on ${formatDateTime12(confirmBy(f.scoreProposedAt))}` : null;
            const upcoming = f.scheduledAt.toISOString().slice(0, 10) > today;
            const pair = (a: string | null, b: string | null) => [a, b].map((x) => (x ? names.get(x) : null)).filter(Boolean).join(" & ") || null;
            const iAmHome = myTeamId === f.homeTeamId;
            const homeName = f.homeTeam?.name ?? "Home";
            const awayName = f.awayTeam?.name ?? "Away";
            const oppName = iAmHome ? awayName : homeName;
            const cfg = matchTypeConfig(f.matchType);
            const fmt = scoringFormatOf(f);
            const gameNums = Array.from({ length: maxGames(fmt) }, (_, i) => i + 1);
            const lineNums = Array.from({ length: cfg.lines }, (_, i) => i + 1);
            const scoreLines: ScoreLine[] = f.lines.length
              ? f.lines.map((l) => ({ lineNumber: l.lineNumber, title: lineTitle(l), isCounting: l.isCounting, games: l.games, homePair: pair(l.homePlayer1Id, l.homePlayer2Id), awayPair: pair(l.awayPlayer1Id, l.awayPlayer2Id) }))
              : lineNums.map((n) => ({ lineNumber: n, title: lineLabel(n, cfg), isCounting: isCountingLine(n, cfg), games: [] }));

            const proposedByMe = f.scoreStatus === "PROPOSED" && mine.every((id) => id === f.scoreProposedById);
            const proposedByOpp = f.scoreStatus === "PROPOSED" && !!f.scoreProposedById && mine.some((id) => id !== f.scoreProposedById);
            const canAnswer = proposedByOpp && run.some((id) => id !== f.scoreProposedById);
            const captains = rotation && ([[homeName, f.homeTeam], [awayName, f.awayTeam]] as const).map(([n, t]) => `${n}: ${t?.teamContact ? publicPlayerName(t.teamContact) : "none yet"}`).join(" · ");
            const finalized = f.status === "COMPLETED" || f.scoreStatus === "ACCEPTED";
            const forfeited = f.status === "FORFEITED";

            return (
              <div key={f.id} className="card space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="font-semibold text-slate-900">
                      {homeName} <span className="text-slate-400">vs</span> {awayName}
                    </h2>
                    <p className="text-sm text-slate-500">
                      {leagueWeekText(f.weekNumber, f.matchType)} · {fixtureWhen(f)} · {f.facility?.name ?? "location TBD"} · {f.courtAllocation ?? "courts TBD"}
                    </p>
                    <p className="mt-0.5 text-xs text-slate-400">{cfg.label} · {describeScoring(fmt)}</p>
                    {captains && <p className="mt-0.5 text-xs text-slate-500">Captains — {captains}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusBadge status={f.status} />
                    {proposedByMe && <span className="badge bg-amber-100 text-amber-800">awaiting {oppName}</span>}
                    {proposedByOpp && <span className="badge bg-amber-100 text-amber-800">{canAnswer ? "needs your OK" : "waiting for your captain"}</span>}
                    {finalized && <span className="badge bg-emerald-100 text-emerald-800">final</span>}
                  </div>
                </div>

                {rotation && run.length > 0 && !forfeited && !finalized && !["PROPOSED", "UNFINISHED"].includes(f.scoreStatus) && (
                  <div className="grid gap-3 lg:grid-cols-2">
                    {run.map((id) => {
                      const home = id === f.homeTeamId;
                      const team = home ? f.homeTeam : f.awayTeam;
                      const roster = (team?.members ?? []).map((m) => ({ id: m.personId, label: `${m.person.firstName} ${m.person.lastName}${avail.get(m.personId) === "NOT_PLAYING" ? " (not playing)" : avail.get(m.personId) === "PLAYING" ? " (playing)" : ""}` }));
                      const teamSubs = matchSubs.filter((s) => s.teamId === id);
                      return (
                        <div key={id} className="space-y-3">
                        <RotationLineupForm
                          ticket={ticket} fixtureId={f.id} teamId={id} teamName={team?.name ?? "Your team"} sideLabel={home ? "Home" : "Away"} returnTo={returnTo}
                          roster={[...roster, ...teamSubs.filter((s) => s.state === "CLEARED").map((s) => ({ id: s.personId, label: `${s.name} (sub${s.replacesName ? ` for ${s.replacesName}` : ""})` }))]}
                          current={rotationLineup(f.lines, home ? "HOME" : "AWAY")}
                        />
                        {setups.has(id) && <MatchSubs ticket={ticket} fixtureId={f.id} teamId={id} subs={teamSubs} setup={setups.get(id)!} roster={roster} locked={f.scoreStatus !== "NONE"} returnTo={returnTo} />}
                        </div>
                      );
                    })}
                  </div>
                )}

                {f.scoreStatus === "UNFINISHED" && !forfeited && !finalized && (
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">This match wasn&apos;t finished. The completed games are saved, and the office will arrange a day to play the rest. If that isn&apos;t possible, only the completed games count.</p>
                )}
                {forfeited ? (
                  <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500">This match was recorded as a forfeit. Contact the office with any questions.</p>
                ) : finalized ? (
                  <ScoreReadout scoreLines={scoreLines} homeName={homeName} awayName={awayName} />
                ) : proposedByMe ? (
                  <div className="rounded-lg bg-amber-50 px-3 py-3 text-sm text-amber-900">
                    {run.length ? "You" : "Your captain"} submitted these scores — waiting for <span className="font-medium">{oppName}</span> to accept.{deadline && <> If nobody disputes them, they become final {deadline}.</>}
                    <ScoreReadout scoreLines={scoreLines} homeName={homeName} awayName={awayName} className="mt-2" />
                  </div>
                ) : proposedByOpp ? (
                  <div className="space-y-3">
                    <p className="text-sm text-slate-600"><span className="font-medium">{oppName}</span> entered these scores. Accept them to make the result final, or dispute if they&apos;re wrong.{deadline && <> If nobody answers, they become final {deadline}.</>}</p>
                    <ScoreReadout scoreLines={scoreLines} homeName={homeName} awayName={awayName} />
                    {!canAnswer ? <p className="text-sm text-slate-500">Your captain accepts or disputes them.</p> : <div className="flex flex-wrap gap-2">
                      <form method="POST" action="/api/console/league">
                        <input type="hidden" name="ticket" value={ticket} />
                        <input type="hidden" name="op" value="acceptScores" />
                        <input type="hidden" name="fixtureId" value={f.id} />
                        <input type="hidden" name="returnTo" value={returnTo} />
                        <button className="btn-primary text-sm">Accept scores</button>
                      </form>
                      <details className="relative">
                        <summary className="btn-secondary cursor-pointer text-sm text-rose-700 ring-rose-200 hover:bg-rose-50">Dispute</summary>
                        <form method="POST" action="/api/console/league" className="absolute left-0 z-10 mt-2 w-72 space-y-2 rounded-lg border border-slate-200 bg-white p-3 shadow-lg">
                          <input type="hidden" name="ticket" value={ticket} />
                          <input type="hidden" name="op" value="disputeScores" />
                          <input type="hidden" name="fixtureId" value={f.id} />
                          <input type="hidden" name="returnTo" value={returnTo} />
                          <label className="label text-xs">What&apos;s wrong?</label>
                          <textarea name="scoreNote" rows={2} className="input text-sm" placeholder="e.g. Line 2 game 3 should be 11–9" />
                          <button className="btn-secondary w-full text-sm text-rose-700 ring-rose-200 hover:bg-rose-50">Submit dispute</button>
                        </form>
                      </details>
                    </div>}
                  </div>
                ) : !run.length ? (
                  <MatchSheet scoreLines={scoreLines} />
                ) : (
                  <ScoreEntry collapsed={rotation && upcoming && f.scoreStatus !== "DISPUTED"}>
                  <CoachScoreForm
                    fixtureId={f.id}
                    ticket={ticket}
                    scoreLines={scoreLines}
                    gameNums={gameNums}
                    homeName={homeName}
                    awayName={awayName}
                    disputed={f.scoreStatus === "DISPUTED"}
                    returnTo={returnTo}
                    rotation={rotation}
                    locked={rotation && upcoming}
                    as={run.length > 1 ? run.map((id) => ({ id, name: id === f.homeTeamId ? homeName : awayName })) : []}
                  />
                  </ScoreEntry>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Who plays whom, for players and parents following along.
function MatchSheet({ scoreLines }: { scoreLines: ScoreLine[] }) {
  if (!scoreLines.some((l) => l.homePair || l.awayPair)) return <p className="text-sm text-slate-400">Line-ups aren&apos;t in yet. Captains submit them.</p>;
  return (
    <ul className="divide-y divide-slate-100 text-sm">
      {scoreLines.map((l) => (
        <li key={l.lineNumber} className="py-1.5">
          <span className="block text-xs text-slate-400">{l.title}</span>
          <span className="text-slate-700">{l.homePair ?? "Line-up to come"} <span className="text-slate-400">vs</span> {l.awayPair ?? "Line-up to come"}</span>
        </li>
      ))}
    </ul>
  );
}

// Score entry stays folded away until match day, so the page shows line-ups first.
function ScoreEntry({ collapsed, children }: { collapsed: boolean; children: React.ReactNode }) {
  if (!collapsed) return <>{children}</>;
  return (
    <details>
      <summary className="cursor-pointer text-sm font-medium text-brand-700">Games and scores</summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

// Read-only line scores (home left, away right).
function ScoreReadout({
  scoreLines, homeName, awayName, className = "",
}: {
  scoreLines: ScoreLine[];
  homeName: string;
  awayName: string;
  className?: string;
}) {
  const anyPlayed = scoreLines.some((l) => l.games.length > 0);
  if (!anyPlayed) return <p className={`text-sm text-slate-400 ${className}`}>No scores entered yet.</p>;
  return (
    <div className={`overflow-x-auto ${className}`}>
      <table className="text-sm">
        <tbody className="divide-y divide-slate-100">
          {scoreLines.map((l) => (
            <tr key={l.lineNumber}>
              <td className="py-1 pr-3 text-slate-500">{l.title}{!l.isCounting && <span className="text-xs text-slate-400"> (exh)</span>}</td>
              <td className="py-1 tabular-nums text-slate-700">
                {l.games.length > 0
                  ? [...l.games].sort((a, b) => a.gameNumber - b.gameNumber).map((g) => `${g.homeScore}–${g.awayScore}`).join(", ")
                  : <span className="text-slate-400">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1 text-xs text-slate-400">Left = {homeName} · Right = {awayName}</p>
    </div>
  );
}

// Coach score-entry sheet — home score first (left). Submits as a proposal; the
// server forces the acting team, so a coach can only report their own match.
function CoachScoreForm({
  fixtureId, ticket, scoreLines, gameNums, homeName, awayName, disputed, returnTo, rotation, locked, as,
}: {
  fixtureId: string;
  ticket: string;
  scoreLines: ScoreLine[];
  gameNums: number[];
  homeName: string;
  awayName: string;
  disputed: boolean;
  returnTo: string;
  rotation: boolean;
  /** Not match day yet: show the games, but nothing to submit. */
  locked: boolean;
  /** Both teams, when this person runs both sides and must say which is reporting. */
  as: { id: string; name: string }[];
}) {
  return (
    <form method="POST" action="/api/console/league" className="space-y-3">
      <input type="hidden" name="ticket" value={ticket} />
      <input type="hidden" name="op" value="enterScores" />
      <input type="hidden" name="fixtureId" value={fixtureId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {disputed && <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">These scores were disputed — re-enter the correct result and resubmit.</p>}
      {as.length > 1 && (
        <label className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
          Reporting for
          <select name="enteredBy" className="input w-auto py-1">{as.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <span className="text-xs text-slate-400">You run both teams, so you&apos;ll confirm as the other one next.</span>
        </label>
      )}
      {rotation ? (
        <>
          <p className="text-sm text-slate-500">Six games to 11, win by 2. The other team confirms before the result counts.</p>
          <RotationScoreFields
            homeName={homeName}
            awayName={awayName}
            unfinishedLabel={locked ? undefined : "We couldn't finish. Leave the games you didn't complete blank."}
            initial={scoreLines.map((l) => ({ line: l.lineNumber, home: l.games[0]?.homeScore ?? null, away: l.games[0]?.awayScore ?? null, homePair: l.homePair ?? null, awayPair: l.awayPair ?? null }))}
          />
        </>
      ) : <><p className="text-sm text-slate-500">Enter each game — <span className="font-medium text-slate-700">{homeName}</span> (home) score on the left, <span className="font-medium text-slate-700">{awayName}</span> on the right. Leave a game blank if unplayed.</p>
      <div className="space-y-2">
        {scoreLines.map((l) => (
          <div key={l.lineNumber} className="rounded-lg border border-slate-200 p-3">
            <div className="mb-2 text-sm font-medium text-slate-700">
              {l.title}
              {!l.isCounting && <span className="ml-1 text-xs text-slate-400">(non-counting)</span>}
            </div>
            <div className="flex flex-wrap gap-3">
              {gameNums.map((g) => {
                const game = l.games.find((x) => x.gameNumber === g);
                return (
                  <div key={g} className="flex items-center gap-1">
                    <span className="w-8 text-xs text-slate-400">G{g}</span>
                    <input name={`l${l.lineNumber}_g${g}_h`} type="number" min={0} defaultValue={game?.homeScore ?? ""} className="input w-14 px-2 py-1 text-center" placeholder="H" aria-label={`${homeName} game ${g}`} />
                    <span className="text-slate-300">–</span>
                    <input name={`l${l.lineNumber}_g${g}_a`} type="number" min={0} defaultValue={game?.awayScore ?? ""} className="input w-14 px-2 py-1 text-center" placeholder="A" aria-label={`${awayName} game ${g}`} />
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div></>}
      {locked ? <p className="text-sm text-slate-500">You can enter scores from the day of the match.</p> : <button className="btn-primary text-sm">Submit our scores</button>}
    </form>
  );
}
