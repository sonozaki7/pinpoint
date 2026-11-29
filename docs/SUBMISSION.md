# DoraHacks BUIDL form: paste-ready

Every field of the Heads Up submission, in form order. Anything still marked `TODO(lead)` must be filled in before pressing submit. Steps for the owner: [SUBMIT-CHECKLIST.md](SUBMIT-CHECKLIST.md).

## Project name

Pinpoint

## Tagline

Read, reply to and steer your agents on Even G2.

## Short description (limit 300 words; 253 words)

When you step away from your computer, your coding agents keep working. Pinpoint lets you read their answers and respond on Even G2 glasses with the R1 ring. You don't have to approve a plan based on a summary.

Tap to open an agent's answer. Long answers with headings start with an outline, then still pages turn automatically at your chosen pace. Reading to the end takes no more gestures. Jump to any section from the outline; if you skip pages, the decision screen tells you how many weren't shown.

To request a change, tap once, swipe to the exact sentence, tap again and speak. Pinpoint sends your words and the quoted sentence to the T3 Code thread. You can also reply, approve the exact version you read, or open Live to see recent progress and steer a supported running agent. A receipt says whether your instruction steered the run, started a new one or was queued only when T3 confirms it.

Notion and Gmail use the same gestures. A Notion note becomes a comment on its matching block. In Gmail, you can correct a sentence and send the reviewed version of a supported plain-text draft with one visible recipient. Use Gmail for other drafts. Telegram can carry alerts and review receipts.

Try fictional work in Even's official simulator, or pair your computer to use your own accounts. We tested the glasses app in the official simulator. We haven't tested on physical G2 glasses or an R1 ring. Pinpoint is open source (MIT).

## Tracks

- **Main track:** AI Assistants & Work
- **Second track:** Messaging & News

Why both: the work comes from AI assistants (T3 Code, Notion, Gmail); Telegram is a full companion for messages (topics, quote-replies, receipts).

## Special prize note: Best Telegram integration

Telegram is an optional companion in a private group. It creates a topic for each review item and posts an alert card, the source text, review notes and receipts. Where Telegram accepts the quote, a note appears as a quote-reply; otherwise it appears as a regular reply. **Read on phone** brings the surrounding text to the group. Gmail's **Send as written** is offered only for supported drafts when a list of allowed Telegram users is configured. The allowed user who starts it must confirm the reviewed version separately. See [Telegram setup](telegram-setup.md).

## Demo video

https://pinpoint.qolso.com/media/pinpoint-demo.mp4

<!-- LEAD:VIDEO -->

## Repository

https://github.com/sonozaki7/pinpoint (public, MIT)

## Website and live demo

https://pinpoint.qolso.com (the page includes a try-it simulator). Cloud API: https://pinpoint-api.qolso.com

## App package

Build `apps/glasses/pinpoint.ehpk` with `npm --prefix apps/glasses run pack`. Package ID: `com.sonozaki7.pinpoint`; version: 1.2.0; minimum SDK: 0.0.16. Release: https://github.com/sonozaki7/pinpoint/releases/tag/v1.2.0

<!-- LEAD:PACKAGE -->

## How to test (for judges)

**Browser sample:** open https://pinpoint.qolso.com for a fictional point-review sample. It does not exercise the 1.2.0 reader or Live controls below.

**Official Even Hub simulator:** from the 1.2.0 source, run `npm run demo` and, in a second terminal, `npm --prefix apps/glasses run simulator -- 'http://127.0.0.1:4173/?mock=1&sample=1'`. Requires Node.js 22.13 or newer; no account keys are needed. This offline sample simulates speech recognition and sends.

1. Open **Import retry plan**. Let the outline turn into still pages, or swipe to a heading and tap to jump there.
2. Tap, swipe to a sentence and tap again to speak a correction. Check that the note appears next to the selected passage.
3. Finish reading and look for any pages **not shown** at Decide. Choose **Send changes** to try the five-second undo window.
4. Open **Importer tests** to try **Live** and **Steer now**. Sample progress and receipts are simulated.

We've tested the glasses app in Even's official simulator, not on physical G2 glasses or an R1 ring.

**Physical G2 install paths (not tested):** load the package through Even Hub or use the [QR page](https://pinpoint.qolso.com/app/) from the Even app's developer section. See [device readiness](device-readiness.md) for the documented requirements.

**Your own agents:** follow [desk pairing](desk-pairing.md). Start the 1.2.0 desk on the computer running T3 Code and choose which T3 projects it can use. Notion and Gmail need separate [connector setup](connectors.md).

**Automated checks:** the combined code passed 513 server tests, 205 glasses tests, the UI checks, and 14 fixture decks (1,564 checks). These are not tests of physical glasses or proof of delivery to a connected account.

## Team

- **sonozaki7** (solo): design, glasses app, server, connectors, site and film. <!-- TODO(lead): real name / DoraHacks handle, Discord handle for eligibility post -->

AI coding agents (Claude Code, Codex, OpenCode with DeepSeek) were used to write parts of the code under the owner's direction.

## Prior work disclosure

The repository's first commit imports three pieces of the author's earlier **Agent Relay** project (MIT, built Nov 6–8, 2026), unchanged: the Even Hub app scaffold (`apps/glasses`), the Remotion film project (`demo/film`) and a read-only T3 status bridge (`reference/agent-relay-bridge`). The imported pieces are prior work; the rest of the project is the hackathon build. [PRIOR_WORK.md](../PRIOR_WORK.md).

## Feature requests (up to 5)

Short form for the form field; full text in [FEATURE_REQUESTS.md](FEATURE_REQUESTS.md).

1. **Even Hub SDK: a glanceable alert while the plugin is not focused.** Plugins get no push notifications, so an app whose job is "tell me when something needs me" must borrow another app's notifications.
2. **Even Hub: an on-device or hosted AI API, speech-to-text first.** Pinpoint currently routes audio to a server for transcription.
3. **Even Hub SDK: a guaranteed `eventSource` (ring, right temple, left temple) on every input event, including long press.** Docs and SDK types disagree today, and the simulator cannot show the difference.
4. **Even Hub SDK: range emphasis and rich text inside a text container.** Pinpoint draws its own selection marker because the SDK doesn't give it native emphasis for a range inside a line.
5. **Even Hub: a shareable private install link and a published review time.** The documented options require a tester invitation or a QR session that ends when the phone locks.

## Other fields

| Field | Value |
|---|---|
| Category / tags | AI, Productivity, Telegram, Notion, Gmail, AI agents, Voice |
| Logo | `brand/pinpoint-avatar-512.png` (24×24 Hub icon: `apps/glasses/icon-24.png`) |
| Cover image | `apps/site/media/og.png` (1200×630) |
| Screenshots | Use verified 1.2.0 simulator captures. Label them as simulator images. |
| License | MIT |
| Contact | Discord (see checklist) |

## Notes for the lead

- If the form has a longer details field, use the [README](../README.md) sections on reading and actions.
- Keep the browser sample, Even's official simulator and physical hardware separate when describing verification.
