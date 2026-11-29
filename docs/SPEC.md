# Pinpoint 1.2.1 — product spec

Even G2 glasses provide the display and microphone; the R1 ring provides the gestures. Pinpoint lets a person read and respond to work from T3 Code without going back to the keyboard. Notion and Gmail share the reading and selection controls. This describes 1.2.1; the first prototype's spec is in git history.

## 1. What opens in the inbox

- The inbox brings together review items from allowed T3 Code projects and configured Notion and Gmail sources. Working T3 rows open Live. **Since you looked** is a short catch-up, not a complete history.
- The sample workspace uses fictional items and simulated results. Paired mode uses the desk service on the user's computer and the services they configured.
- Service icons identify the source. A one-row strip pairs gesture symbols with short labels.

## 2. Reading and selecting

- Answers of five or more pages with section headings start in **Outline**. By default, it opens the first page after about four seconds. Swipe to stop the countdown and choose a section; tap to start there. Short or unsectioned answers open directly.
- Pages show up to six still text lines and turn automatically. The footer hides without moving text, and comes back when paused. A swipe turns one page and pauses. Hidden time does not run down the reading timer. Reading speed choices are 120, 150 and 180 words per minute.
- **Decide** shows the count of original pages not shown. It cannot know whether a displayed page was read. Reaching Decide does not send anything.
- Tap to open the sentence picker, swipe to the exact passage, tap again and speak. Double-tap returns to reading. Voice normally stops on silence. A note includes the exact text and the version it came from.
- The reader uses the whole available reading copy, not the summary alone. The desk omits that copy if the source cannot be matched or if its encoded size exceeds 1 MiB; the app can show the review quotes instead. Known secrets may be masked. Formatted text is adapted to the display; link targets can be opened from the phone page. Some source passages, including masked text, cannot be selected for sending.
- Older notes remain available separately. They are not copied into a new review.

See [reading guide](reading-first.md) and [gesture counts](ux-budget.md).

## 3. Decide and deliver

- **Send changes** sends verified notes. If any note no longer matches its reviewed text and version, hold the whole review rather than dropping that note. Sending from the glasses offers a five-second window to undo before delivery.
- **T3 Code:** reply in the thread or explicitly approve an eligible idle answer, once per exact version. Approval is not consent to a command or permission prompt. A changed or masked answer cannot be approved from the glasses as if it were the original. T3 mode changes and message sends are separate operations; when the result is uncertain, check T3 before acting again.
- **Live:** poll while the screen is visible; show elapsed time and up to three recent visible progress lines. **Steer now** targets the displayed running turn if that provider supports it. **Steered**, **Started** and **Queued** require evidence for the exact message in T3. T3 can finish the run while the message is being sent; a steer is not guaranteed to reach the run or to change its final answer. An unknown result is not a reason to retry blindly.
- **Notion:** a picked passage must resolve to its matching block for a comment. The exact-passage path does not fall back to a page comment. A review can update the page status.
- **Gmail:** send only the reviewed version of a supported plain-text draft with a single visible recipient. No send from the inbox row. Pinpoint saves edits before it starts the undo window, which also shows the recipient. If the format is unsupported, use Gmail. Do not send the same draft again if the outcome is unclear.
- **Telegram:** optional private-group alerts, source text, notes and receipts. A note is sent as a quote-reply when possible. Gmail Send requires allowed users and a separate confirmation.

## 4. Data and access boundaries

The app runs inside Even's phone app. The cloud serves separate in-memory sample workspaces and relays paired requests to the desk over an outgoing desk connection. The relay can see requests and replies in transit; it is not end-to-end encrypted. Connector credentials stay configured on the desk. Direct live access to the local listener requires its own authentication; the listener defaults to the same computer only. Audio goes to cloud Whisper in the sample and through the relay to desk transcription in paired mode. See [privacy](privacy.md), [desk pairing](desk-pairing.md) and [cloud behavior](../apps/server/CLOUD.md).

The app and server share [one data contract](../shared/contract.ts). See [T3 API notes](t3-api-notes.md), [connectors](connectors.md) and [Telegram setup](telegram-setup.md) for route and provider details.

## 5. Evidence and limits

The combined code passed 617 server tests, 242 glasses tests, the UI checks and 14 fixture decks (1,564 checks). The glasses app was tested in Even's official simulator. Physical G2 and R1 are untested, including legibility, the microphone, Bluetooth timing and ring input. A sample result or simulator interaction does not establish delivery in a connected account. See [release notes](release-1.2.1.md) and the [submission checklist](SUBMIT-CHECKLIST.md).
