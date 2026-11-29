// Prepared editorial targets, not receipts. They describe which real evidence
// to collect. The edit never takes an action or generates replacement speech.
export const material = {
  change: {
    before: 'Add a focused check that fails if the release manifest lists anything other than the cloud origin.',
    spoken: 'Check the finished app file too, not just the manifest.',
    why: 'Don’t just check the settings. Check the app people will install.',
  },
  steer: {spoken: 'When the check fails, name the bad address.'},
  reply: {
    spoken: 'Thanks. Leave the real phone test open until I run it.',
    why: 'The real phone test is still mine to do.',
  },
  notion: {
    before: 'Review text displays clearly in any language.',
    spoken: 'Say we checked English only. Other characters may be replaced.',
  },
  gmail: {
    before: 'You can install Pinpoint from the Even store.',
    spoken: 'Say install the beta using the QR code.',
  },
} as const;

// Count source prose, ignoring hidden link destinations, list syntax and
// standalone query switches, but including identifiers in the visible prose.
export function answerWords(raw: string): number {
  const visible=raw.replace(/\]\([^)]+\)/g,']').replace(/(?:^|\s)`\?[^\s`]+`/gm,' ');
  return (visible.match(/[\p{L}\p{N}][\p{L}\p{N}._’'=-]*/gu)??[]).length;
}

// Native plain-text and source-Markdown counters tokenize identifiers
// differently. Keep the exact source count for verification, but use the same
// honestly approximate scale in editorial narration and title cards.
export const approximateWordCount=(count:number)=>Math.round(count/100)*100;
