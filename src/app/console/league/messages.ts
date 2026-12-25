// What a coach or captain can be told after acting on a match — shown on the
// League page and on the portal's Matches page.
export const MATCH_OK: Record<string, string> = {
  setRotationLineup: "Line-up saved.",
  setCaptain: "Captain saved.",
  unfinished: "Completed games saved. The office will arrange a day to finish the match.",
  proposeScores: "Scores submitted for the other team to accept.",
  acceptScores: "Scores accepted — result is final.",
  disputeScores: "Scores disputed. The office will confirm the official result.",
};

export const MATCH_ERRORS: Record<string, string> = {
  auth: "You don't have access to do that.",
  nofixture: "Match not found.",
  noteam: "Pick a team.",
  sixgames: "Enter all six games. If the match was stopped early, tick the box for that and leave the unplayed games blank.",
  nogames: "Enter at least one completed game. If none were finished, contact the office to reschedule.",
  badscore: "Check the scores.",
  coachplayer: "Coaches can't play in ACP matches. Choose another player.",
  lineupfirst: "Submit your line-up before the scores.",
  lineuplocked: "Line-ups are locked once scores are in. Ask the office to change one.",
  fourplayers: "Pick a player for each of the four numbers.",
  dupplayer: "A player can hold only one number.",
  notonroster: "Every player must be on that team's roster.",
  tooearly: "Scores can be entered from the day of the match.",
  final: "That result is final. Ask the office to change it.",
  answerfirst: "The other team has already entered scores — accept or dispute those.",
  noproposal: "There are no pending scores to accept or dispute.",
  captainonly: "Your team's captain does this. If your team has no captain yet, name one on this page.",
  captainset: "Your team already has a captain. The captain, your coach or the office can change it.",
  captainwho: "Choose an adult on the team, or a player's parent.",
  notyours: "You can only enter or confirm scores for your own team's matches.",
};

/** The text for an error code, using the server's own detail where it sent one. */
export function matchError(err: string, msg: string | undefined, table: Record<string, string>): string {
  return (err === "courts" || err === "badscore") && msg ? msg : table[err] ?? "Something went wrong.";
}
