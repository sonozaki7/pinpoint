# Pinpoint 1.2.0 — beta

[GitHub release](https://github.com/sonozaki7/pinpoint/releases/tag/v1.2.0)

Pinpoint makes it possible to work with your T3 Code agents away from the keyboard: open their output on Even G2, read it at your pace, and use the R1 ring to pick the exact sentence you want to change. Reply, approve the version you read, or steer a running agent from Live. Notion and Gmail share the reader and sentence picker.

## What's new

- **Read the whole answer, not just the summary.** Long answers with headings open on Outline; short or unsectioned answers open directly. Still pages turn automatically. Swipe and tap in Outline to jump to a section. Decide reports the pages that were not shown.
- **Pick the exact sentence.** Tap once, swipe to the sentence, tap again and speak. Notes stay on the version where you made them. Old notes can be read, but they are not sent as feedback on a new version.
- **Reply, approve and steer.** Live shows recent visible progress. Steering needs a supported running turn. Pinpoint shows **Steered**, **Started** or **Queued** only if T3's own records confirm where those words landed. If delivery is unclear, check T3 instead of sending again.
- **Know where you are.** The app draws the service's icon and pairs gesture symbols with short labels. During automatic reading, the hints can hide without shifting the text.

## Security and upgrading

**Affected releases:** v1.0.0 in live mode, and v1.1.0 in live or desk mode, could listen on the local network by default. When reachable, the local server could accept requests from other devices on the same network without requiring pairing. This concerns the server running on your computer. Whether anyone actually used that access is unknown.

1. Stop any older live or desk server and update to **1.2.0** before starting it again. The local listener now defaults to the same computer only and requires a separate access token for live HTTP requests. Normal glasses pairing uses the desk's outgoing connection.
2. If you cannot yet update **v1.1.0**, set `PINPOINT_HOST=127.0.0.1` before starting it again, so it only listens on that computer. **v1.0.0 ignores that setting**; leave it stopped until you can upgrade.
3. If you used an affected release on a network you don't trust, check your connected accounts for unexpected activity, such as agent messages, Notion changes or sent mail.

**Other safeguards in 1.2.0:**

- **Gmail:** Send is available only with one visible recipient and a supported plain-text draft. Pinpoint checks that it is the version you reviewed and that it includes only your reviewed edits. Open all other drafts in Gmail. Gmail review and sending do not require Telegram. The separate, optional Telegram confirmation feature is off unless specific allowed users are configured. If a send is unconfirmed, check Gmail; Pinpoint does not make a second attempt.
- **Approval:** The desk checks the exact answer before approving and allows only one approval for that version. Approval is unavailable for a running agent, masked text, or a pending command, permission or question. If approval or a plan-mode change is uncertain, check the thread in T3.
- **Notes:** The desk checks that every quotation still matches what you reviewed. It holds the whole review if it can't verify a note, rather than sending the rest without it. The note stays available to read.

The paired relay still is **not end-to-end encrypted**. See [privacy](privacy.md) for what passes through it and what is kept.

## Additional fixes verified before release

- A failed note-storage write now returns **Not saved yet**, rather than a false saved revision. The prior committed note stays intact.
- Changing paired desks cancels unsent actions, keeps notes in their original workspace, and ignores late results from the previous desk. Pairing is blocked while sending or transcribing.
- Notion content and block identities are checked again before writing; if a page changes during comments, confirmed comments remain in the receipt and status is not changed. An uncertain action is never automatically repeated.
- Telegram Gmail confirmation is tied to the allowed user, chat, message, exact draft version and saved review revision. Legacy read-only cards no longer imply that sending is available.

## Verification and package

The combined changes passed **617 server tests**, **221 glasses tests**, the **UI checks**, and **14 fixture decks (1,564 checks)**. The glasses app was tested in Even's official simulator. An independent bounded safety audit passed, including disk-failure recovery, workspace-switch races, uncertain writes and confirmed Gmail callbacks. These are local software checks, not a completed live-provider cycle. Physical G2 and R1 testing has not been done; this remains a beta.

Package: `pinpoint.ehpk` (1.2.0).

<!-- LEAD:PACKAGE -->
