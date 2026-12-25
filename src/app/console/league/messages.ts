// What a coach or captain can be told after acting on a match — shown on the
// League page and on the portal's Matches page.
export const MATCH_OK: Record<string, string> = {
  setRotationLineup: "Line-up saved.",
  setCaptain: "Captain saved.",
  sublined: "Substitute cleared to play and added to the line-up.",
  subcleared: "Substitute cleared to play. Choose them in the line-up.",
  subwaiver: "Saved. We emailed them the waiver, and they're cleared as soon as it's signed.",
  subreview: "Saved. The Commissioner has to approve this substitute before they can play.",
  removeSub: "Substitute removed. Check the line-up.",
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
  notonroster: "Every player must be on that team's roster or a substitute for this match.",
  subcertify: "Tick the box to certify the substitute.",
  subfor: "Choose whose place the substitute is taking.",
  subrating: "Enter a DUPR rating between 1 and 8.",
  subone: "Choose a player from the list or type someone in, not both.",
  subwho: "Choose a player from the list, or enter a first name, last name and email.",
  subonteam: "That player is already on this team. Choose them in the line-up.",
  subtaken: "That player already has a substitute. Remove that one first.",
  subdeclined: "The Commissioner declined this player for this match. Contact the office with any questions.",
  subnotready: "That substitute isn't cleared to play yet.",
  subandplayer: "A substitute and the player they're replacing can't both be in the line-up. Remove the substitute first.",
  subplayed: "Scores are in, so substitutes for this match can't be changed.",
  nosub: "That substitute is no longer on this match.",
  otherside: "That player is already in this match for the other team.",
  suspended: "A player in that line-up can't play right now. Contact the office.",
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
