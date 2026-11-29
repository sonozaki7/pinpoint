# Interaction budget: no more work than the phone

The first tap opens the item. Just reading it needs no more gestures.
Neither the outline, automatic page turns nor the end of an answer sends
anything. A word on the one-row footer names what each pictured gesture
does. During automatic reading, the footer disappears after a short
introduction and comes back when paused without moving the text.

| Job | Budget | What happens |
|---|---|---|
| Open T3 output and read it to the end | **0 after opening** | Outline starts after about 4 seconds on long sectioned answers; short or unsectioned answers start directly. Each page has its own dwell. |
| Jump to a section | **Swipes to the section + 1 tap** | First swipe stops the outline countdown; tap opens the selected heading. Skipped pages are disclosed at Decide. |
| Correct a sentence | **2 taps + swipes to the sentence + 1 voice** | Pick, move if needed, tap to speak. Voice stops on silence; the note remains at its source. |
| Send the notes | **1 tap from Decide** | **Send N changes** is first when there are notes for the displayed version. |
| Approve a proposal | **1 tap from Decide** | Only an idle T3 answer with a verified version and no unsent notes. For a non-proposal, swipe once from Reply first. |
| Reply | **1 tap on Reply + 1 voice** | Talk once. Short replies show the words during Undo; long ones can be reviewed by page. |
| Steer from Live | **1 tap + 1 voice** | **Steer now** targets the run displayed. A definite late rejection requires separate intent to send the words as a reply. |
| Open fresh output | **1 tap from Live** | Tap **Read reply**. |

The same swipe, tap and double-tap controls work without the hold menu.
Hold offers optional pacing, early decisions and full text.

## Long-answer rehearsal

These timings are calculated from the actual pages, including the 4-second
outline when applicable. They don't include time while hidden or physical
device transport delays.

| | First pass | Second pass |
|---|---:|---:|
| Pages | 22 | 14 |
| At 120 words/minute | 4m 43s | 4m 34s |
| At 150 words/minute | 3m 52s | 3m 44s |
| At 180 words/minute | 3m 18s | 3m 10s |

The manifest-check sentence moved from page 14 to **page 9** and still
fits on two lines. From that page, tap once and swipe twice to select it,
then tap to speak. From the opening outline, **Recommendation** is two
swipes and one tap away, starts on page 8, and has three pages. Going
straight there and reading to the end shows **Not shown: 7 pages** without
making approval a two-step action.

`apps/glasses/test/thread-reader.test.ts` checks the reader, outline,
sentence, version and error budgets. `apps/glasses/test/budget.test.ts`
still checks the point-list, structured answers, catch-up and new-task
budgets.
