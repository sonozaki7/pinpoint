# Pinpoint

**Read, reply to and steer your coding agents on Even G2 + R1.**

Away from your computer? Pinpoint gives you a way to keep working with your T3 Code agents. Read the full answer in still pages that turn automatically. If a sentence needs changing, pick it with the ring and say what's wrong. Reply to the agent, approve the answer you reviewed, or open Live and steer a run that's still working. Notion pages and Gmail drafts use the same reader and gestures, with different destinations for your words.

| | |
|---|---|
| **Demo video** | [Watch](https://pinpoint.qolso.com/media/pinpoint-demo.mp4) |
| **Site and sample simulator** | [Try Pinpoint](https://pinpoint.qolso.com) |
| **Release** | [Pinpoint 1.2.2](https://github.com/sonozaki7/pinpoint/releases/tag/v1.2.2) · [release notes](docs/release-1.2.2.md) |
| **Tracks** | AI Assistants & Work (main) · Messaging & News (second) · Best Telegram integration |

<!-- LEAD:VIDEO -->

## Try it

- **In a browser:** open [the site](https://pinpoint.qolso.com) and use its simulator and virtual R1 ring. The site offers a fictional point-review sample. Use Even’s official simulator below to try the 1.2.2 reader and Live controls.
- **On G2:** the intended install paths are the [QR page](https://pinpoint.qolso.com/app/) in Even Hub's developer section or the `.ehpk` from the release. See [device readiness](docs/device-readiness.md) for the documented installation requirements. The glasses app was tested in Even's official simulator, not on physical G2 glasses or an R1 ring.
- **With your own agents:** start the desk service on your computer and enter its one-time code under **Connect your computer** in the Pinpoint phone page. T3 Code must be running, with access to the projects you choose. Notion and Gmail each need their own setup. See [desk pairing](docs/desk-pairing.md) and [connectors](docs/connectors.md).

## Read first, then decide

| What you want to do | What to do on the glasses |
|---|---|
| **Read the answer** | Tap to open. A long answer with headings starts with **Outline**, then moves to still pages automatically. Short or unsectioned answers open directly. No more gestures are needed to read to the end. |
| **Jump to a section** | Swipe in Outline to stop the countdown and select a heading. Tap to open it. If you skip pages, the decision screen says how many were not shown, not how many you read. |
| **Request a change** | Tap once to enter the sentence picker, swipe to the sentence, then tap again and speak. Recording stops on silence. Send the changes from **Decide** to include the exact quotation with your feedback. |
| **Reply or approve** | Choose **Reply** and speak, or choose **Approve** on an eligible idle T3 answer. Approve accepts only the exact version you read, once. Pausing, reading or staying silent never sends an approval. |
| **See progress or steer** | Open a working T3 row to see elapsed time and recent visible progress. Tap **Steer now**, then speak. Open the new reply from Live when it is available. |

**Example:** An agent proposes asking everyone to sign in again after an update. Instead of approving the whole plan or sending a vague “fix step four,” pick that sentence and say “Keep existing sessions; ask only expired sessions to sign in.” Pinpoint puts the quote and your instruction into the thread together.

Full reading is available when the desk can match and load the source; otherwise the app can show the review quotes. Masked passages cannot be sent as exact feedback.

The service icons distinguish T3 Code, Notion, Gmail and Telegram. The gesture hints use an icon and a short label. During automatic reading, the hints hide without moving the text; they return when you pause. Optional controls include reading speed and opening the original text. See [reading guide](docs/reading-first.md) and [gesture counts](docs/ux-budget.md).

After a sentence correction, the full replacement, your spoken words and the original quotation have their own reading card. Long feedback pages instead of running underneath the controls. **Swipe Page** reads the rest; **Double Read** returns to the same original passage.

## Where your action goes

| Service | What Pinpoint does |
|---|---|
| **T3 Code** | Reads supported threads in the projects you allow. Sends replies, quoted change requests and approvals back to the thread. A steer targets the running work you saw, where the provider supports it. **Steered**, **Started** and **Queued** appear only when T3's records prove that placement. If placement is unclear, check the thread; don't resend. Pinpoint does not approve command or permission prompts. |
| **Notion** | Reads pages marked for review. An exact passage note becomes a comment on its matching block; a note that can't be tied to that block is not posted to the page instead. The review can also update the page status. |
| **Gmail** | Reviews an existing draft. You can edit a sentence and see the result before sending. Pinpoint sends only a supported plain-text draft with one visible recipient, using the version you reviewed and the edits you saw. Other drafts must be opened in Gmail. If the send can't be confirmed, check Gmail before doing anything else. |
| **Telegram** | Optional private-group companion: topics, alerts, review quotes and receipts. Gmail review and sending work directly through Pinpoint; Telegram is not required. |

A deliberate send from the glasses offers a five-second undo window before it goes out. A send result is not proof that the recipient received an email or that the agent finished the new work.

## Privacy and security

Pinpoint Cloud serves the sample and forwards paired requests to the desk service on your computer. Full agent output available to the reader, visible Live progress, notes, drafts and audio can pass through it. The relay is **not end-to-end encrypted**: the service can read data in transit; Pinpoint Cloud does not keep or log relayed bodies. Connector credentials are configured on the desk. Masking helps with known secrets but cannot make sensitive text safe to share. [Read the privacy policy](docs/privacy.md).

**Update older desks.** On v1.0.0 in live mode and v1.1.0 in live or desk mode, other devices on the same network could reach the local server without pairing when it listened on the network. Stop older desks and update to 1.2.2. If you cannot update v1.1.0 yet, set `PINPOINT_HOST=127.0.0.1` before running it again. v1.0.0 does not honor that setting; leave it stopped. If you used an affected version on a network you don't trust, check your connected accounts for unexpected activity. The update also limits Gmail sending to the reviewed draft, makes approval single-use for that text, and holds a review rather than dropping a stale note. [Security and upgrade details](docs/release-1.2.0.md#security-and-upgrading).

## Run and test

Requires Node.js 22.13 or newer for development; building and checking a release package requires Node.js 22.15 or newer.

```sh
npm run demo                       # Local sample, no account keys
npm run check                      # Tests, builds, UI checks and fixture checks
npm --prefix apps/glasses run pack # Build apps/glasses/pinpoint.ehpk
```

To use Even's official simulator with the local sample, run `npm --prefix apps/glasses run simulator -- http://127.0.0.1:4173` in a second terminal. Add `?mock=1&sample=1` to the simulator URL for the offline **Import retry plan** and **Importer tests** examples, with simulated voice and sends.

The 1.2.2 glasses checks passed **243 tests**, the **UI checks**, type/build and complete package verification. The unchanged server and fixture code passed **617 server tests** and **14 fixture decks (1,564 checks)** during the 1.2.1 release checks. The simulator results do not establish brightness, audio quality, Bluetooth timing or ring behavior on a physical device. They also do not prove that every connected account or T3 provider will deliver a send.

The live demonstration was recorded on the released 1.2.0 beta: a real T3 change, revision, approval, same-run steer, completed result and reply; one real Notion block comment; and one self-addressed email independently read in Gmail Sent. The setup addendum uses separately captured 1.2.1 connection states, with private code entry omitted. The 1.2.1 display/package fixes and 1.2.2 version-label fix were verified separately. This is not physical G2/R1 verification.

Package: `apps/glasses/pinpoint.ehpk`, version 1.2.2.

<!-- LEAD:PACKAGE -->

## Project notes

- **Architecture:** `apps/glasses` renders the app inside Even's phone app. `apps/server` serves local fixtures, runs on your computer as a live desk, or runs as [Pinpoint Cloud](apps/server/CLOUD.md). `apps/web` builds the site and sample simulator. [The shared contract](shared/contract.ts) defines the data exchanged between the glasses app and server.
- **Business plan:** a free sample and a proposed paid tier for pairing and connected accounts. No billing is implemented.
- **Prior work:** the original commit imports the Even Hub scaffold, the Remotion film project and a read-only T3 status bridge from the author's earlier [Agent Relay project](https://github.com/sonozaki7/even-agent-bridge). See [PRIOR_WORK.md](PRIOR_WORK.md).
- **Platform requests:** see [Even Hub feature requests](docs/FEATURE_REQUESTS.md).

Built by [sonozaki7](https://github.com/sonozaki7) for the Heads Up hackathon. An independent project; not affiliated with or endorsed by the referenced platforms or the organizers. MIT — see [LICENSE](LICENSE).
