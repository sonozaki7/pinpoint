# Read first, then pinpoint

Pinpoint opens coding-agent output on the Even G2 glasses as stationary,
automatically turning pages. The ring can select an exact sentence, pin a
spoken note to it, and then decide what to send. Gmail and Notion use the
same reader and sentence picker, with their own delivery actions.

## Outline and reading

- A long answer with headings opens on **Outline**. It shows the word count,
  an estimated reading time, the actual section headings and page counts,
  and **CHECK** next to a section with a flagged passage. It starts reading
  from the beginning in about four seconds. Short or unsectioned answers
  open directly in the reader.
- Swipe in Outline to pause the countdown and move to a heading. Tap to
  start there. Double-tap in the reader to return to Outline. The decision
  screen shows **Not shown: N pages** if any original pages were skipped;
  it does not call the pages that were displayed "read."
- Pages use up to six stationary text lines. A short footer shows the
  available gestures in **one row**. It hides a few seconds into automatic
  reading, leaving the current section and page number. Pausing restores
  the footer without moving or re-paginating the text. Select 120, 150 or
  180 words/minute from the hold menu.
- A swipe turns one page and pauses. A genuine visibility loss pauses the
  timer. When the same view becomes visible again, it gets the remaining
  page dwell; hidden time never advances pages. Opening a menu or taking
  the glasses off does not restart the reader on its own.

Headings use the progress/header line rather than repeating in the body.
Bullets, inline code, and table labels are projected without Markdown
punctuation. Short adjacent sentences can share a row; the picker marks the
exact selected segment in that row. Sentences stay on one page when they
fit. Fenced code opens in full with a tap. Full text preserves original
positions; Markdown links show only their labels on the glasses. Open
**Link targets in this output** on the phone page to reveal the actual
targets. Local paths point at files on the desk computer.

## Pick and decide

Tap once to highlight a flagged sentence, or the first sentence if there
is no flag. Swipe to the exact sentence, tap again, and speak. Recording
stops on silence; the note appears as **You said: …**. Double-tap returns
to reading at the same page. Existing deck points keep their IDs; other
sentences use the exact UTF-16 start and end positions and the exact quote.

When the answer ends, **Decide** focuses **Send changes**, **Approve**, or
**Reply** as appropriate. Clear proposals put Approve first. Other idle
T3 answers keep Reply first and Approve below it. Opening a decision or
playing a page never sends. A deliberate send has a five-second Undo window.

- Approve sends both the assistant message ID and the desk-provided hash of
  the exact displayed version. With no hash, Approve is unavailable and the
  app says **Update Pinpoint on your computer**. A different hash triggers
  a fresh read even if the message ID did not change.
- Notes remain tied to their original version. **Earlier notes** shows
  retained words as **Made on an older version**. They are never copied to
  the new active draft or sent from it. The app keeps a local copy scoped
  to the workspace before allowing the old desk draft to be replaced.
- Errors name the next action. A stale Gmail edit keeps the spoken note
  visible and offers Refresh; an unsupported draft directs the user to
  Gmail. A known busy agent or already-used approval says nothing was
  sent. Unknown delivery shows **Send unconfirmed. Check T3.**, retains
  the words, and does not offer a repeat send.

## Live

A working inbox row opens **Live**. It shows elapsed time and the latest
visible progress from T3. Polling runs only while the Live screen is
visible. Tap **Steer now**, speak, and read the transcript during Undo.
The resulting receipt reports what the server confirmed. A rejected late
steer offers **Send as reply** only when the server confirmed it didn't
send the steer. Every reply, steer, and approval carries one saved
idempotency key. A lost reply is never a cue to resend. Only an explicit
success with no reported mode says **Sent. Check the thread.** A fresh
answer is one tap from Live.

## Verification boundaries and tools

`?mock=1&sample=1` uses simulated progress, transcription and sends. The
public test fixture substitutes example URLs for the real rehearsal's
private Markdown link destinations. The official Even Hub simulator
checks native text, images, and gestures on the 576×288 display. It
doesn't prove physical G2 brightness, R1 behavior, Bluetooth timing,
microphone quality, or delivery to a real T3 run.

Run `npm --prefix apps/glasses test` and
`npm --prefix apps/glasses run test:ui` for automated checks. From
`apps/glasses`, run `node scripts/capture-live-ui.mjs ../../demo/out/live/rehearsal-plan.md`
for native images. Use `--errors` for controlled error screenshots and
`--timing` with the rehearsal file to check real-time page turns. Captures
live under the ignored `demo/out/live-ui-checks/pass2/` directory.

### Gmail delivery checks

Gmail sends require an open draft: there is no send shortcut on its inbox row.
If delivery is unconfirmed, the glasses say **Send unconfirmed. Check Gmail.**
The spoken note and no-resend marker are saved on this installation for that
exact draft version, even if you go back, refresh or reload. If local storage
can't save the marker, Pinpoint does not send; open the draft in Gmail instead.
The desk also keeps its own send record to prevent another delivery attempt.

Before the undo timer starts, Pinpoint waits for any note or edit save to
finish. For Gmail it shows the desk-provided recipient in full on both the
Send choice and the timer, and sends the same displayed version and saved
revision. A rejected save or a stale revision never sends the draft.

### Save confirmation and unknown delivery

A successful HTTP status is not enough to start the review countdown.
Pinpoint checks the desk's saved thread, message, version, and notes against
the screen. For a point, the quote must match the quote on that exact deck;
a sentence note must keep its exact quote. The comparison ignores only the
desk's internal deck binding, the save time, points marked seen, audio
duration, property order, and the order in which notes are returned. It
does not ignore changed words, point IDs, quotes, verdicts, options or edits.
Gmail changes require the desk's saved revision. T3 and Notion do not
require the presence of a Gmail-style revision, but send it when supplied.

Before dispatch, the glasses save the request key and confirmation on this
installation. If the response is lost or ambiguous, Pinpoint keeps the
words and asks the person to check the destination. Reloading or reopening
does not offer another send of the same review. There is no automatic replay.
Completed speech can finish transcribing while the app is hidden; coming
back never restarts a send countdown.

## Check the complete correction

After dictation, saved feedback has its own stationary reading card instead of being appended under a full source page. In Gmail, the complete **Now** replacement comes first, then your full transcript and the original quote. Long feedback uses more pages at the same font size; **Swipe Page** moves through them. **Double Read** returns to the same original source page. **Tap Talk** records a replacement note on that same sentence. A fresh edit starts at its first page, and save errors remain visible.
