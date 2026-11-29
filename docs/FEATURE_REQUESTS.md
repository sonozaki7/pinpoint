# API feature requests

Five gaps Pinpoint hit while building for Even G2 and R1. Each one cost a design compromise, an extra moving part, or a setup step a judge or a user has to repeat. Names are suggestions; the shape is the point.

These requests reflect the 1.2.0 reading and review flow. Platform limits are based on the documentation reviewed in [device readiness](device-readiness.md) and [host Q&A notes](host-qa-notes.md). We tested the app in Even's official simulator, not on physical G2 glasses or an R1 ring.

## 1. Even Hub SDK: a glanceable alert while the plugin is not focused

- **Problem:** Pinpoint's whole job is telling you when an agent needs you. A plugin cannot do that unless it is open: the Hub FAQ says plugins get no push notifications ("Can I receive push notifications? No."), and only the first-party notifications surface can alert. We route the alert through a Telegram message that the glasses mirror, which means a second app and a bot setup for something the platform should offer.
- **Proposal:** a manifest permission `background-alert`, plus `bridge.sendGlanceAlert({ title, body, deepLink })`, rate limited to a few per hour per plugin, and a tap opens `deepLink` inside the plugin.
- **Benefit:** an agent that needs a decision reaches the wearer hands-free, beside other notifications, without taking over the app that is open. Every "watch for something" app (agents, inboxes, monitoring) needs it.
- **Evidence:** Even Hub FAQ; [device-readiness.md](device-readiness.md) §5 (WebView suspends with the phone, audio and sockets stop) and [host-qa-notes.md](host-qa-notes.md) ("the OS may still kill it").

## 2. Even Hub / Even app: an on-device or hosted AI API (speech-to-text first)

- **Problem:** the mic delivers raw PCM and the host says to bring your own speech-to-text. Pinpoint uses Whisper on its own server for the sample. Paired audio goes to the desk, which can use T3 speech-to-text or Whisper. In both cases the audio leaves the phone. The audio has to travel before a spoken correction can appear as text.
- **Proposal:** `bridge.transcribe({ language })` returning text from a platform STT (on-device if possible), and, later, a small hosted model call for classification and short answers, both permission-gated and quota-limited per user.
- **Benefit:** on-device transcription could avoid the audio upload. A hosted option would still simplify transcription setup for developers, with its own privacy disclosure.
- **Evidence:** [host-qa-notes.md](host-qa-notes.md) ("Bring your own STT (Deepgram suggested)"), [device-readiness.md](device-readiness.md) §4 (PCM 16 kHz only; no chunk size promised).

## 3. Even Hub SDK: a guaranteed input source in every event, ring versus temple

- **Problem:** the docs say `eventSource` is absent on `LONG_PRESS` and `LONG_PRESS_RELEASE`, while the SDK type says it identifies ring, right temple or left temple. The simulator also does not show the difference. Pinpoint uses swipe, tap and double-tap for the main reading flow without requiring ring and temple to be distinguishable. The docs describe more than one event shape for a tap, so testing the source in the simulator would help.
- **Proposal:** always set `eventSource` on every input event, document the enum once, and add `source: "ring" | "right" | "left"` to the simulator's input API.
- **Benefit:** apps can split one gesture set between ring and temple, and test it without hardware.
- **Evidence:** [device-readiness.md](device-readiness.md) §3.1–3.3 (event envelopes, long press, simulator versus hardware). **Unverified on hardware.**

## 4. Even Hub SDK: rich text and range emphasis in a text container

- **Problem:** brightness is per container (`textColor` 0–4), a page holds at most 8 text containers, and one font is available. Pinpoint can place a selection marker on the exact sentence, including when two short sentences share a row. The app must draw the marker itself because the SDK cannot emphasize a text range within a line.
- **Proposal:** `textContainerUpgrade` with `ranges: [{ start, length, emphasis: "invert" | "bright" | "dim" }]`, plus `scrollToRange(containerID, start)`. A bold weight or a larger size for one line would also remove a dependence on drawing symbols.
- **Benefit:** the cited sentence stays visible in its paragraph, without app-drawn emphasis, extra containers or changes to the line layout.
- **Evidence:** [device-readiness.md](device-readiness.md) §6.5 (container budget, rebuild versus upgrade timings, brightness range); Even Display docs.

## 5. Even Hub: a shareable beta or private install link, and a published review time

- **Problem:** the documented paths include a QR session that stops when the phone locks and a beta invitation that involves account setup and acceptance. The materials we reviewed did not give a store review turnaround. For a hackathon with a judging window of days, "install this" is the hardest step of the whole product.
- **Proposal:** a developer-created private install link (revocable, N installs) that survives phone lock like a beta build, a tester self-join by code instead of email, and a stated review time with a status API for submissions.
- **Benefit:** judges, teammates and early users could start a beta with fewer setup steps, and developers could plan around review.
- **Evidence:** [device-readiness.md](device-readiness.md) §2.1–2.3 (testing modes table, account requirements, "the docs publish no turnaround time").

---

## Also hit, not submitted

These are real gaps but not on Even's platform, so they are not in the five.

- **Telegram Bot API: topics and message links in a bot's private chat.** Giving each task a topic needed a supergroup, Topics enabled, the bot as admin with Manage Topics, and a `-100…` chat id ([telegram-setup.md](telegram-setup.md)). Bot DMs have `direct_messages_topic_id` on send methods, but no documented create or list call and no `t.me` link.
- **T3 Code: a structured, reviewable reply.** Pinpoint ties feedback to the exact text and version it displayed. A structured source with stable passage IDs could help tools refer to the same passage across revisions without treating a changed passage as approved. See [T3 API notes](t3-api-notes.md).
