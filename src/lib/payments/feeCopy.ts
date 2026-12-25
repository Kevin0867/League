// Shared season-fee wording, kept dependency-free so any module can import it
// without risking an import cycle.

// The Stripe description shown on 3-payment-plan charges (and thus on Stripe's
// receipts / merchant notifications). Installment-plan wording — NOT the one-time
// "reserves a place" copy — so a recurring charge reads as one of the season-fee
// payments for a player who is already on the team.
export const seasonSubscriptionDescription = (days: number, practiceMakeups: boolean): string =>
  `One of your 3 season-fee payments (billed every ${days} days) — you're on the team for the season. ${cancelledPracticeNote(practiceMakeups)}`;

/** What happens to a practice PURE cancels, by the season's policy. */
export const cancelledPracticeNote = (practiceMakeups: boolean | null | undefined): string =>
  practiceMakeups ? "Practices PURE cancels are rescheduled." : "Individual practices PURE cancels are not refunded or credited.";
