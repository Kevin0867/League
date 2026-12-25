"use client";

import { useState } from "react";
import { ROTATION_SLOTS, gameScoreError } from "@/lib/domain/rotation";

type Initial = { line: number; home: number | null; away: number | null; homePair: string | null; awayPair: string | null };

/**
 * The six games of a rotation match, one score each. Checks every score as it's
 * typed (to 11, win by 2) and blocks the form until all six are finished games,
 * so nobody loses twelve numbers to a server-side rejection. Ticking `unfinishedLabel`
 * lets games that weren't completed stay blank.
 */
export function RotationScoreFields({ initial, homeName, awayName, unfinishedLabel }: { initial: Initial[]; homeName: string; awayName: string; unfinishedLabel?: string }) {
  const [unfinished, setUnfinished] = useState(false);
  const start = (l: number) => initial.find((x) => x.line === l);
  const [scores, setScores] = useState<Record<number, [string, string]>>(() =>
    Object.fromEntries(ROTATION_SLOTS.map((s) => [s.line, [start(s.line)?.home?.toString() ?? "", start(s.line)?.away?.toString() ?? ""]]))
  );
  const set = (line: number, side: 0 | 1, v: string) => setScores((c) => ({ ...c, [line]: side === 0 ? [v, c[line][1]] : [c[line][0], v] }));

  let home = 0, away = 0;
  for (const s of ROTATION_SLOTS) {
    const [h, a] = scores[s.line];
    if (h === "" || a === "" || gameScoreError(Number(h), Number(a))) continue;
    if (Number(h) > Number(a)) home++; else away++;
  }

  return (
    <div className="space-y-4">
      {[1, 2, 3].map((round) => (
        <fieldset key={round}>
          <legend className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-400">Round {round}</legend>
          <div className="grid gap-2 lg:grid-cols-2">
            {ROTATION_SLOTS.filter((s) => s.round === round).map((s) => {
              const [h, a] = scores[s.line];
              const err = h !== "" && a !== "" ? gameScoreError(Number(h), Number(a)) : null;
              const pair = `${s.players[0]} & ${s.players[1]}`;
              const p = start(s.line);
              const box = (side: 0 | 1, value: string, team: string) => (
                <input
                  name={`l${s.line}_g1_${side === 0 ? "h" : "a"}`}
                  type="number" inputMode="numeric" min={0} max={99} required={!unfinished || h !== "" || a !== ""} value={value}
                  onChange={(e) => set(s.line, side, e.target.value)}
                  ref={(el) => el?.setCustomValidity(side === 1 && err ? `Court ${s.court}: ${err}.` : "")}
                  className={`input w-16 shrink-0 px-2 py-1 text-center ${err ? "border-rose-400" : ""}`}
                  aria-label={`${team}, round ${round} court ${s.court}`}
                />
              );
              return (
                <div key={s.line} className="rounded-lg border border-slate-200 p-3 text-sm">
                  <div className="mb-2 font-medium text-slate-700">Court {s.court} <span className="font-normal text-slate-400">· players {pair}</span></div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-3"><span className="min-w-0 truncate text-slate-600">{p?.homePair ?? homeName}</span>{box(0, h, homeName)}</div>
                    <div className="flex items-center justify-between gap-3"><span className="min-w-0 truncate text-slate-600">{p?.awayPair ?? awayName}</span>{box(1, a, awayName)}</div>
                  </div>
                  {err && <p className="mt-1.5 text-xs text-rose-600">Check this score: {err}.</p>}
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}
      {unfinishedLabel && (
        <label className="flex items-start gap-2 text-sm text-slate-600">
          <input type="checkbox" name="unfinished" value="1" checked={unfinished} onChange={(e) => setUnfinished(e.target.checked)} className="mt-0.5 h-4 w-4" />
          <span>{unfinishedLabel}</span>
        </label>
      )}
      <p className="text-sm text-slate-600" aria-live="polite">
        Games: <span className="font-semibold text-slate-900">{homeName} {home}</span> – <span className="font-semibold text-slate-900">{away} {awayName}</span>
        {home + away === 6 && home === away && <span className="ml-2 text-slate-500">(a tie)</span>}
      </p>
    </div>
  );
}
