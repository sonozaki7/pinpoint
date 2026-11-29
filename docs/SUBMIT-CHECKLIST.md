# Submit checklist (for the owner)

Organizers' deadline: **Nov 29 23:59 Dubai = Nov 30 04:59 JST**. Paste-ready text for every field is in [SUBMISSION.md](SUBMISSION.md).

## 0. Before you open DoraHacks (10 minutes)

- [ ] **Video link works without a login:** https://pinpoint.qolso.com/media/pinpoint-demo.mp4. Check the same link in a signed-out window.

  <!-- LEAD:VIDEO -->

- [ ] **Lead fields are final.** Fill in the package details, resolve the video notes and fill the team line in [SUBMISSION.md](SUBMISSION.md). Leave submission to the owner.
- [ ] **The site works.** https://pinpoint.qolso.com opens in a private window; the simulator starts; the privacy page (from [privacy.md](privacy.md)) is linked in the footer; `/app/` shows the glasses app.
- [ ] **The cloud is up.** `curl https://pinpoint-api.qolso.com/api/health` returns `"ok":true,"mode":"cloud"`. If it fails, tell the lead before anything else; the sample workspace is the first thing a judge touches.
- [ ] **CORS check** (from [device-readiness.md](device-readiness.md) §1.3):
  ```sh
  curl -i -X OPTIONS https://pinpoint-api.qolso.com/api/inbox -H 'Origin: null' \
    -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: x-pinpoint-device'
  ```
  Expect `access-control-allow-origin: *` and `x-pinpoint-device` in the allowed headers.
- [ ] **Repo is public**, the README renders, and the release assets and screenshots contain no private data. Confirm local credential files are not tracked. Do not copy any credential contents into logs or the submission.
- [ ] **Checks pass:** the combined 1.2.0 results are 513 server tests, 205 glasses tests, the UI checks and 14 fixture decks (1,564 checks). Run `npm run check` for the final candidate if it has changed.
- [ ] **Package is current:** build `apps/glasses/pinpoint.ehpk` with `npm --prefix apps/glasses run pack`. Verify that the final 1.2.0 download matches the checked package before listing it on the form.

  <!-- LEAD:PACKAGE -->

- [ ] **Testing claims are accurate:** the glasses app was tested in Even's official simulator. Physical G2 and R1 testing has not been done. Label simulator images accordingly.

## 1. Discord eligibility post (1 minute)

Post in the hackathon Discord, in the channel for rules or eligibility questions:

> Hi, could you confirm eligibility for Pinpoint? It lets people read full T3 Code agent output in still, automatically turning pages on Even G2, pick a sentence with R1 and speak a correction, then reply, approve or steer a supported running agent. Notion comments and supported Gmail drafts use the same gestures. Telegram adds topics, alerts, review notes and receipts. We're entering AI Assistants & Work, Messaging & News and Best Telegram integration. We tested the glasses app in Even's official simulator, not on physical G2 glasses or an R1 ring. A point-review sample is at https://pinpoint.qolso.com; the official simulator shows the new reader and Live controls.

## 2. DoraHacks BUIDL form (10 minutes)

1. Open https://dorahacks.io/hackathon/even-realities/detail → **Submit BUIDL** (or **Edit BUIDL** if a draft exists).
2. Go field by field through [SUBMISSION.md](SUBMISSION.md) in the same order:
   - Name, tagline, short description (stay at 300 words or fewer).
   - Tracks: **AI Assistants & Work** (main), **Messaging & News** (second). Add **Best Telegram integration** wherever the special prizes are listed, and paste the "Special prize note".
   - Demo video URL, repository, website, app package.
   - How to test, team, prior work, feature requests (5, in the short form).
   - Logo, cover image, current simulator screenshots.
3. Attach `pinpoint.ehpk` if the form has an attachment field.
4. Click **Save**, reopen the page in a private window, and check that the video plays and the links open.
5. Press **Submit**. Confirm the BUIDL shows as *Submitted*, not *Draft*.

| Link to use | URL |
|---|---|
| Site | https://pinpoint.qolso.com |
| Repo | https://github.com/sonozaki7/pinpoint |
| Video | https://pinpoint.qolso.com/media/pinpoint-demo.mp4 |
| 1.2.0 release | https://github.com/sonozaki7/pinpoint/releases/tag/v1.2.0 |
| Glasses app QR | https://pinpoint.qolso.com/app/ |
| Cloud API (health) | https://pinpoint-api.qolso.com/api/health |

## 3. Even developer portal: upload a beta build (15 to 20 minutes, optional but recommended)

Even documents beta installation as an option for testing without keeping a QR session open. The documented QR session ends when the phone locks ([device-readiness.md](device-readiness.md) §2). This is a separate optional owner step, not a condition of simulator testing. Menu names below come from Even's docs ([Testing Modes](https://hub.evenrealities.com/docs/test/), [App Submission](https://hub.evenrealities.com/docs/ship/app-submission)); confirm the current labels while you click.

1. Sign in at https://hub.evenrealities.com/login with the **same email** as your Even Realities phone app. Force-quit and reopen the phone app so the developer section appears.
2. Rebuild the package: `npm --prefix apps/glasses run pack`. Check `apps/glasses/app.json` first: `package_id` `com.sonozaki7.pinpoint`, `version` 1.2.0 (a new upload needs a higher version), name `Pinpoint` (20 characters or fewer, no "Even").
3. In the portal, create the app (or use `evenhub create` from `apps/glasses`) with:
   - Name `Pinpoint`; tagline (50 characters or fewer): `Read and steer your agents on Even G2`
   - Description (up to 2,000 characters): paste the short description from SUBMISSION.md.
   - Icon: `apps/glasses/icon-24.png` (exactly 24×24, one color).
   - Screenshots: current 1.2.0 simulator captures at 576×288.
   - Privacy policy: link the privacy page and name the backend domain `pinpoint-api.qolso.com`.
4. Upload `apps/glasses/pinpoint.ehpk`. Mark the build **Beta** (the build must be tagged Beta *and* a tester must be Active, or the phone says "test version expired").
5. Add testers by their Even account email. Each tester accepts the invitation email within 7 days; their status must read **Active**.
6. On a tester's phone: Even Realities app → **Me → Beta tester → Pinpoint → Install**. It then appears on the glasses menu.
7. Share the install steps and the Even app version requirement (2.2.10 or newer) in the form's "How to test".

Do **not** press Publish unless you want the public store review. A beta upload is not a public release.

## 4. After you submit

- [ ] Re-open the submitted BUIDL and check the video, the repo and the site once more from a phone on mobile data.
- [ ] Keep the cloud running until judging ends. If you redeploy, the sample workspaces reset (by design) and desk pairings need new codes.
- [ ] Keep a charged phone with the simulator page open for Demo Day in case the Wi-Fi is poor.
- [ ] Do not change the repo's default branch or force-push before judging ends.
