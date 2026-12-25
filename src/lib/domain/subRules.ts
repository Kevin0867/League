// The substitute rules for ACP matches, kept free of the database so they can be
// checked on their own. A sub is free and needs nobody's approval when the team's
// captain or coach certifies a rating inside the division's range, the waiver is
// signed and the player isn't suspended. Anything else goes to the Commissioner.

export type SubIssue = "WAIVER" | "SUSPENDED" | "RATING_MISSING" | "RATING_RANGE" | "NO_RANGE" | "AGE";

/** What a division asks of a player: a rating range, a school level, or not set. */
export type SubRange = { kind: "RATING"; min: number | null; max: number | null } | { kind: "SCHOOL" } | { kind: "UNSET" };

export function subRange(division: { divisionType: string; minRating: number | null; maxRating: number | null } | null | undefined, divisionCode?: string | null): SubRange {
  if (division?.divisionType === "SCHOOL_LEVEL" || (!division && /^(ELE|MID|HS)$/.test(divisionCode ?? ""))) return { kind: "SCHOOL" };
  if (division && (division.minRating != null || division.maxRating != null)) return { kind: "RATING", min: division.minRating, max: division.maxRating };
  return { kind: "UNSET" };
}

export function rangeText(r: SubRange): string {
  if (r.kind === "SCHOOL") return "this school level";
  if (r.kind === "UNSET") return "a range the office hasn't set";
  if (r.min == null) return `${r.max!.toFixed(1)} and under`;
  if (r.max == null) return `${r.min.toFixed(1)} and up`;
  return `${r.min.toFixed(1)} to ${r.max.toFixed(1)}`;
}

/** Everything standing between this player and the match, before any decision. */
export function subIssues(s: { rating: number | null; waiverSigned: boolean; suspended: boolean; isMinor: boolean }, range: SubRange): SubIssue[] {
  const out: SubIssue[] = [];
  if (!s.waiverSigned) out.push("WAIVER");
  if (s.suspended) out.push("SUSPENDED");
  if (range.kind === "SCHOOL") {
    if (!s.isMinor) out.push("AGE");
  } else if (s.rating == null) out.push("RATING_MISSING");
  else if (range.kind === "UNSET") out.push("NO_RANGE");
  else if ((range.min != null && s.rating < range.min) || (range.max != null && s.rating > range.max)) out.push("RATING_RANGE");
  return out;
}

/** What the Commissioner's approval can't stand in for: the waiver has to be signed,
 *  and a suspension has to be lifted. */
const NEVER_WAIVED: SubIssue[] = ["WAIVER", "SUSPENDED"];

export type SubState = { state: "CLEARED" | "REVIEW" | "WAIVER" | "DECLINED"; open: SubIssue[] };

/** Where a sub stands. WAIVER = only the signature is missing. */
export function subState(status: string, issues: SubIssue[]): SubState {
  if (status === "DECLINED") return { state: "DECLINED", open: issues };
  const open = status === "APPROVED" ? issues.filter((i) => NEVER_WAIVED.includes(i)) : issues;
  if (!open.length) return { state: "CLEARED", open };
  return { state: open.every((i) => i === "WAIVER") ? "WAIVER" : "REVIEW", open };
}

/** A reason, in the office's words. */
export function issueText(i: SubIssue, rating: number | null, range: SubRange): string {
  switch (i) {
    case "WAIVER": return "the waiver isn't signed";
    case "SUSPENDED": return "the player is suspended";
    case "RATING_MISSING": return "no rating was given";
    case "RATING_RANGE": return `the certified rating, ${rating}, is outside the division's range (${rangeText(range)})`;
    case "NO_RANGE": return "this team's division has no rating range set";
    case "AGE": return "the player isn't marked as under 18, and this is a youth division";
  }
}
