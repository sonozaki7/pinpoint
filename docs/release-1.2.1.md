# Pinpoint 1.2.1 — beta

[GitHub release](https://github.com/sonozaki7/pinpoint/releases/tag/v1.2.1)

This is a small-fix release on top of [1.2.0's reading and safety changes](release-1.2.0.md). It corrects the edited-text preview and checks the app package people actually install. Physical G2 and R1 testing is still outstanding, so this remains a beta.

## Fixed: the complete edited sentence is readable

Before, a Gmail correction was appended below a full source page. The **Now** line could overlap the control hints, and a long replacement was shortened.

Now, the complete replacement has its own six-row reading card. Your full spoken words and the original quotation follow on additional pages if needed, at the same font size. **Swipe Page** reads more; **Double Read** returns to the same original page. Re-recording clears the old success notice and starts the new feedback at page one. Save errors stay visible.

The official simulator verified the short replacement, four long-feedback pages and return to the original reader. Native layout tests check that text stays above the gesture footer; they do not hide overflow or shrink the letters.

## Fixed: verify the finished install package

The release manifest now lists only `https://pinpoint-api.qolso.com`. Local development addresses stay out of the release package.

`npm run pack` checks the source and build settings, builds the app, then reads the **complete finished `.ehpk` package**. The check validates its record count, boundaries, safe paths, compressed data, integrity checksum, app identity, version, entrypoint and every bundled asset against the finished build. A truncated file is rejected even if its manifest is intact. Unexpected addresses are named without revealing URL credentials.

This reader is tested against the pinned EvenHub CLI 0.2.0 format. Development still supports Node.js 22.13; release packaging needs Node.js 22.15 or newer.

## Gmail does not need Telegram

Gmail review and sending work directly through Pinpoint. Telegram remains an optional alerts, quotes and receipts companion. No Telegram Gmail-confirmation users were enabled and no connection-check card was posted for this demonstration.

## Verification and demonstration

- **617 server tests**, **242 glasses tests**, the complete browser/SDK and desk-fixture checks, type/build checks and **14 fixture decks (1,564 checks)** passed for the final candidate. The glasses total includes 16 finished-package failure tests.
- The recorded live workflow used the already released **1.2.0** app: real T3 reading, quoted change, revision, approval, same-running-turn steering, completed output and a reply acknowledged by T3; one real Notion block comment; and one self-addressed email independently read by message ID in Gmail Sent.
- The film uses native pixels from Even's official simulator. Prepared voice clips went through a test microphone as SDK audio events and were transcribed by real speech-to-text. It does not claim a physical microphone or physical G2/R1 test.
- The Gmail correction and independently read Sent result are shown; the Send control itself is explicitly **not shown**. No email was sent again to obtain footage. Long real waits are cut with measured elapsed-time labels; native controls and speech are not sped up.
- The 1.2.1 preview and packaging fixes were tested separately after that live recording. The film has not been relabelled as a recording of different code.

Gmail's Sent label proves the test account sent that exact edited message; it does not prove delivery to another person's inbox or that anyone read it. The local desk must be running for connected work. This release does not establish unattended operation across every provider, or physical brightness, microphone quality, Bluetooth timing or ring behaviour.

Package: `apps/glasses/pinpoint.ehpk`, version **1.2.1**, SDK **0.0.16**, minimum Even app **2.2.10**.
