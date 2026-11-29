# Pinpoint privacy

Source text for the privacy page on https://pinpoint.qolso.com. Last updated: 30 November 2026 (version 1.2.0).

Pinpoint lets you read and respond to work from coding agents, Notion and Gmail on Even G2 glasses. You can try the sample without connecting an account, or connect the Pinpoint service on your own computer, called the desk.

## What passes through Pinpoint Cloud

Your desk opens an outgoing connection to the cloud. Once you pair the app, the cloud forwards requests and answers between the app and your desk. This can include **full agent output**, recent visible Live progress, document and draft text, Gmail recipient details, review notes, messages and recordings you make. Live does not show private reasoning or tool records, but visible agent text can still contain private information.

**The relay is not end-to-end encrypted.** The connections to the relay are encrypted, but the cloud service can see the content while it is passing through. The Pinpoint relay does not keep or log request or response bodies. Pinpoint Cloud's request logs contain the route, method, status, duration and a short hash of the device ID. They do not contain full visitor addresses, query strings, transcripts or tokens.

The desk masks some known credential values and common secret patterns before showing text. It cannot recognize every secret, short value or piece of personal information. Treat what the app displays or sends as potentially sensitive. If you do not want your work to pass through the relay, use the fictional sample instead or handle the work in the original service.

## Visitor addresses and limits

Cloud uses your internet address, called an IP address, to limit requests, failed access attempts, pairing and new desk connections. People on the same network can share limits. For IPv6, the cloud groups nearby addresses by network prefix rather than counting each full address separately. When the request comes through a configured trusted web proxy, the service can use the visitor address supplied by that proxy; otherwise it uses the address of the direct connection. These counters are kept in bounded memory, not in a profile or on disk. An expired counting window stops counting against you; its address entry can stay in memory until reuse, eviction or restart.

## What is kept, and where

| Data | Where | How long |
|---|---|---|
| Device ID and pairing token | The app's local storage. Cloud checks the device ID and keeps a hash of the token in memory. | The app keeps its device ID until storage is cleared. Cloud pairing ends when revoked or when the cloud restarts. |
| One-time pairing code | A hash in cloud memory | Up to 10 minutes; single use |
| Sample activity: fictional work, notes and simulated sends | Cloud memory, separated by device ID | Until reset, eviction, 7 days of inactivity, or restart |
| Desk credentials, review drafts, cached work, last-reviewed text and Telegram topic state | On your computer. Telegram topic state can include copies of posted text as well as message IDs. | Until replaced or removed; there is no general automatic deletion period for these files |
| Earlier notes and a Gmail no-resend marker with the saved note, when needed | In the app's local storage, separated by workspace | No timed expiry; clearing app storage removes local copies |
| T3 reply, steer and approval send records | On your desk: hashes for matching an attempt, and outcome fields, not the instruction text | Results expire after 30 days and are cleaned up on access. Hash-only duplicate checks and approval reservations have no automatic expiry. |
| Gmail send records | On your desk: a hash of the draft ID and whether the send is pending or accepted; no body or recipient in the record | No automatic expiry; keep these records to prevent a repeat send |

A cloud restart clears its sample and pairing state. It does not remove anything kept on your device, your desk, or the connected services. Pinpoint does not require a separate Pinpoint account or use advertising identifiers.

## Voice

Recording starts when you choose a voice action. It normally stops after about 1.2 seconds of silence and is capped at 30 seconds by the app. The cloud sample accepts up to 30 seconds; the desk accepts up to 25 seconds. An offline simulator example can use a scripted transcript instead. Cloud sample recordings are transcribed by Whisper on the server. In a paired session, the audio goes through the relay to your desk. The desk tries the configured T3 speech-to-text service when available and otherwise uses Whisper. If you configured a remote T3 server, the audio can go there.

The Whisper process uses a temporary audio file, which Pinpoint deletes when the transcription attempt ends. Pinpoint does not keep an audio archive. The transcription can be kept as a note, used in an Ask or edit request, or included in a message you send.

## Connected services

| Service | What it can receive |
|---|---|
| DeepSeek and other configured review models | The desk may send work text and relevant context for choosing review points, text and a question for Ask, or an affected sentence and your instruction for an edit. If DeepSeek is enabled for the cloud sample, it may receive the sample question and a fictional excerpt to phrase an answer. A question you dictate can contain real personal information even in the sample. The provider's own terms apply. |
| T3 Code | Pinpoint uses your selected projects. Your replies, changes, approvals and steering instructions are recorded in the corresponding thread. Pinpoint does not approve shell commands or permission prompts. |
| Notion | Pinpoint reads pages shared for review. It can post your comment and update the review status. When linked notes are configured, it can also look up context for a review. |
| Gmail | Pinpoint loads drafts matching the configured query, a dedicated label by default. It uses Google's `gmail.modify` permission, which does not allow permanent deletion. Only supported plain-text drafts with one visible recipient can be sent from Pinpoint. It checks the reviewed version and sends the approved text to Gmail. Gmail acceptance does not prove recipient delivery. |
| Telegram | If you enable the bot, it can automatically post review items and source text in the configured private group. It can also post notes, surrounding text on request and send receipts. Group members and Telegram can see those posts. Gmail Send needs an explicit list of allowed users and a separate confirmation. Telegram's own terms apply. |
| Even Realities | Even's app and hub handle the glasses connection, installation and your Even account. |

Connector credentials are configured on the desk and are not given to the glasses or relay for connector access. The paired app uses separate credentials for the pairing connection.

## Your choices

- Use the sample without connecting your accounts. Do not dictate sensitive information if you do not want it processed by the voice service or a configured review model.
- Press **Disconnect** on the phone page to end pairing. Clear app storage to remove local data as well.
- Revoke connector access in the original services. Disconnecting does not remove material already posted in T3, Notion, Gmail or Telegram.
- To remove desk data, stop the desk and manage its files on your computer. Keep duplicate-send records if you intend to run the same desk again; removing them also removes that copy of the safeguards.

## Contact

Questions: open an issue at https://github.com/sonozaki7/pinpoint/issues without including private work, credentials or recordings. Pinpoint is not directed at children.
