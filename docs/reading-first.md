# Read first, then pinpoint

**Local implementation note · 29 November 2026.**

Pinpoint should let a person understand an agent's work before deciding what to
change. This revision adds a stationary, paginated reader for the original
output, beside the existing point-by-point review. It reduces repeated paging
gestures without treating a summary, a warning flag, or the passage of time as
proof that the person checked the work.

The reading-first workday is a **sample workspace**. It does not email a
client, edit a real Notion page, or start or deploy a real agent run. This note
describes the local code, not a production rollout or a physical G2/R1 test.

## What the reader actually shows

- When the review data contains `sourceText`, the reader uses that original
  output snapshot, bound to its source-version identifier, `sourceMessageId`. The heading says
  **Original output**. It is not a newly generated summary.
- The current layout presents up to five stationary body lines, plus the
  source title, page position, reading state, and controls. Long output spans
  as many pages as necessary; long words and URLs continue onto another line
  instead of losing their tail behind an ellipsis.
- The reading engine keeps ranges as JavaScript string positions (UTF-16 offsets). Joining the raw
  `sourceText` of every page reconstructs the input string exactly, including
  hard line breaks, tabs, and whitespace. Reflow changes the presentation,
  not the stored source.
- **Display fidelity is a separate limit.** The current display adapter uses
  the existing ASCII fallback. Unsupported glyphs can be substituted or
  omitted, and rich formatting or meaningful code indentation is not
  preserved on screen. The English samples are not evidence of complete
  multilingual, code, table, or diagram reading. Use the original source on
  a phone or desktop when layout or unsupported characters carry meaning.
- If the exact original source is unavailable, the reader joins the existing
  verified point quotes. The heading explicitly says **Quoted excerpts**,
  not Original output or Full output. Those excerpts may omit context and
  must not be sold as a comprehensive review of the original.

Original-source availability depends on the data supplied by the source
adapter. Adding a reader does not prove that every existing or future
connector supplies a complete source snapshot.

## Low-input controls, with a real pause

Normal review exposes **Read output** in its menu. The workday demo can enter
the reader directly when a thread opens. In both cases the reader begins
paused: the person decides whether to start automatic paging.

| Action | Current behaviour |
| --- | --- |
| Tap in the reader | Start or pause automatic page advance. It does not approve or send anything. |
| Swipe forward or back | Move one page and pause. The person can reread a difficult passage without a running timer. |
| Hold / contextual menu | Pause reading and choose an available **Review: …** passage on the current page, restart from the beginning, or choose a reading pace. |
| Pace setting | Slow 120, normal 150, or fast 180 words/minute. A changed pace gives the current page a fresh dwell if auto reading is playing. |
| Double-tap / Back | Leave the reader for review and pause it. **Continue reading** returns to the same session position when the snapshot still matches. |
| End of output | Remain on the last page, stopped. Reaching the end does not create notes, mark the output approved, or send a review. |

Automatic dwell uses the amount of text on each page plus settling time; it is
not a fixed rapid slideshow. The engine also allows extra time for long
identifiers and bounds its dwell interval. A delayed timer advances at most
one page, rather than skipping unread pages after the app has been asleep.

The app pauses when it receives a relevant background, surface, exit, or
glasses-off event. That is implemented event handling, not proof that every
host/firmware version delivers those events reliably. Returning to the app or
putting the glasses back on is not a guarantee that a bookmark survives.

### Bookmarks are session state, not durable storage

The current bookmark covers the back-to-review / Continue reading path. It is
reused only for the same thread, source message version, and unchanged source
text. A changed snapshot, reset, new thread, or cold reload must not reuse a
stale source position. The reader's bookmark is **not persisted across app
reloads**. Do not promise lock-screen resume or cross-device reading recovery
from this implementation alone.

## Pin a passage after understanding it

The person does not have to wait for the app to flag a line. After pausing,
the review menu offers existing point quotes that genuinely overlap the
current source page. Choosing one opens that point in the review view and
keeps the routine points individually reachable. The existing voice or option
workflow then attaches the response to that point.

There are important boundaries:

- This is **not arbitrary text selection**. There is no character cursor,
  free-form drag selection, or guarantee that every sentence has a point.
- If a page has no matching quoted point, the app does not guess a nearby
  sentence. Continue reading or return to the existing review points.
- Quote matching uses the original text and checks both thread identity and
  source version. It does not turn a paraphrase into an invented exact quote.
- Playing through pages does not add a verdict, mark additional points seen,
  or make sending more automatic. A separate deliberate review action is
  still needed.

### Original snapshot versus a changed draft

For example, the Gmail source snapshot can contain **Friday 17:00**. The person
dictates **Friday 12:00**, and the draft-review view shows the revised sentence.
Returning to **Original output** still reads the original 17:00 snapshot; it
does not silently mix old context and new draft text. The original reader is
therefore **not a full view of the current edited draft**. A refreshed source
version must be opened as a new snapshot. A Notion paragraph comment likewise
does not imply that the paragraph itself was rewritten.

## One client pilot, three recognisable sources

The records in [`shared/workday-demo.ts`](../shared/workday-demo.ts) follow
Mika, an independent developer preparing the Aster pilot for the same client,
Priya. They use the app's existing service identities and marks rather than
invented icons or anonymous agent cards.

| Source | What the person reads | What the person decides |
| --- | --- | --- |
| **Gmail · Google Workspace** | Priya's latest note requests Friday 12:00. A draft prepared before that note arrived still offers 17:00, based on the earlier engineering checklist. | Spot the stale-context mismatch without a pre-flag; pin the handover sentence and dictate noon, moving the optional import walkthrough to Monday. The sample shows a changed draft, not a sent email. |
| **Notion** | A pilot checklist proposes opening public sign-up after handover, while the client will evaluate the pilot and report back on Monday. | Distinguish handover from client acceptance; attach a comment to keep sign-up pilot-only until Priya accepts it. The sample does not claim a real comment or page rewrite. |
| **T3 Code · coding agent** | A reasonable implementation proposal explains duplicate-import protection, manual recovery, pilot invitations, and the public rollout decision. | Choose the recommended **After client acceptance** option, another offered option, or use the existing response workflow. The continuation is simulated; nothing is deployed. |

These are complete 131-, 148-, and 163-word sample sources, with six exact,
ordered quote-backed points each. The Gmail and Notion examples deliberately
have no automatic risk flags: the person has to read the relevant context.
Google Workspace here means the **Gmail source shown**; this is not a claim
that Calendar, Docs, Drive, or every MCP tool has been integrated. MCP (Model
Context Protocol) is a way an agent connects to tools; this revision does not
add a universal MCP connector or discover arbitrary external services.

### Trying the local sample

Run the existing glasses development command and use its printed local URL
with `?mock=1&sample=1&workday=1`:

```sh
npm --prefix apps/glasses run dev
```

Open a workday thread, tap to start reading, pause on a meaningful passage,
then use the review menu to choose its quote-backed point. `workday=1` opens
the reader first; normal review also offers the Read output menu entry. These
sample flags are not an account login, an external-service send, or live API
evidence.

## Why stationary pages, not an always-moving ticker?

**Design inference:** stable pages give the person a place to pause, reread,
and attach a response while reducing repeated swipes. This is a design choice
to test, not a demonstrated speed or comprehension advantage over every other
reading method. Horizontal ticker text is not implemented in this revision.

W3C's [Pause, Stop, Hide guidance](https://www.w3.org/WAI/WCAG22/Understanding/pause-stop-hide)
explains why users need control over moving or auto-updating information and
why such presentation can distract or impede readers. It supports making
pause/control first-class; it does **not** prove that this G2 design is more
readable, make 150 words/minute right for everyone, or certify the app's
accessibility.

## Browser, native SDK, and physical-device evidence

The SDK (software development kit) is the app's bridge to the Even host and
glasses. Even's [Display & UI System documentation](https://hub.evenrealities.com/docs/build/display)
describes a 576 × 288 SDK-container canvas, not arbitrary on-glasses HTML.
Its native text interface has fixed font/layout constraints and glyph limits.
The browser's styled mirror is therefore useful for interaction and
presentation checks, but it is not itself a native-device capture.

The reader has a native container layout, with a title/status area, a
five-line body, a footer, and the existing event-capture layer. Its source
identity follows the current thread. Even's [Page Lifecycle documentation](https://hub.evenrealities.com/docs/build/page-lifecycle)
distinguishes in-place text updates from whole-page rebuilds; neither an SDK
success result nor a browser animation measures the user's physical display
latency or legibility.

The official [Simulator documentation](https://hub.evenrealities.com/docs/test/simulator)
explicitly distinguishes its layout/event simulation from hardware timing and
performance. The reader's logic and container-fit tests do not establish
physical R1 gestures, Bluetooth Low Energy (BLE) timing, wear events, comfort while reading, or
on-glasses comprehension. Native contextual-menu behaviour and readability
still need real G2/R1 testing. Even's [Background & Lifecycle documentation](https://hub.evenrealities.com/docs/build/background-lifecycle)
also explains why hosted WebView lifecycle behaviour and persisted state must
be considered separately from an uninterrupted browser session.

## Implementation and verification map

- [`reader.ts`](../apps/glasses/src/reader.ts): lossless source ranges,
  wrapping, page timing, manual movement, pause, and pace.
- [`reading-flow.ts`](../apps/glasses/src/reading-flow.ts): original/excerpt
  distinction, same-snapshot bookmarks, and page-to-point anchoring.
- [`display.ts`](../apps/glasses/src/display.ts) and
  [`even.ts`](../apps/glasses/src/even.ts): labels, menus, service identity,
  glyph fallback, and native layout.
- [`reader.test.ts`](../apps/glasses/test/reader.test.ts): source preservation,
  long content, quote ranges, pacing, and invalid inputs.
- [`reading-flow.test.ts`](../apps/glasses/test/reading-flow.test.ts): unflagged
  anchors, honest fallback, changed snapshots, no automatic approval/send,
  and container fit.
- [`workday-demo.test.ts`](../apps/glasses/test/workday-demo.test.ts): coherent
  schedule, exact quotes, real edit-grammar compatibility, and explicit
  sample-only continuation semantics.

These tests describe implemented behaviour. Consult the task's current check
results for execution status; this note is not a claim of a fresh production
deployment, external-service delivery, or successful human comprehension test.
