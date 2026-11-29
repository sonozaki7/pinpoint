# Pinpoint — Even G2 app

Review your AI agents' replies and plans on Even G2, point by point. **Ring for where, voice for what.** Built for the Heads Up hackathon (Even Realities × TVM Ventures), simulator-first.

A packaged device build talks to **Pinpoint Cloud** (`https://pinpoint-api.qolso.com`) out of the box, so the glasses work on a phone with no laptop nearby. Browser and simulator builds still talk to the local demo/live server. If the server cannot be reached, the glasses show a short offline screen with tap-to-retry instead of silently switching to sample data. `?mock=1` forces the in-memory demo. This folder started from the MIT-licensed Agent Relay scaffold (see `PRIOR_WORK.md`); its SDK wrapper, event normalization and simulator patterns were reused.

## Cloud and local servers

The server choice lives in `src/api.ts`:

| Build | Default server |
| --- | --- |
| Device (`MODE=evenhub`, used by `npm run pack`) | `CLOUD_URL` from `shared/contract.ts` |
| Browser / simulator (`npm run dev`) | `http://127.0.0.1:8787` |
| Either, with `VITE_PINPOINT_SERVER` set | that URL (local cloud mode, LAN preview, staging) |

Every request carries `X-Pinpoint-Device` on the cloud. On first run the app makes a UUID v4, stores it with the SDK's `setLocalStorage` (mirrored to `window.localStorage` as a fast cache), and reuses it on later runs. A missing or slow host storage wait is capped at 450 ms, so the first screen is never held.

Local demo servers installed before the cloud contract do not allow that header in CORS. The app tries it once, then continues without it for that session; the cloud always requires it.

When `GET /api/health` reports `mode: 'cloud'` and `workspace: 'sample'`, the inbox header becomes `Sample - N need you`, the hold menu gains `Reset sample`, an empty inbox says `All clear. Hold for menu: Reset sample`, and after a send the app polls the inbox every 2 s for 14 s so the sample agent's `report` reply appears by itself.

The phone page shown by the Even app is a production page: app name and purpose, connection and server version, plain-language gestures, `Reset sample workspace`, `Retry connection`, the privacy note, and the version. The old preview buttons and `?mock=1` switch live in the collapsed **Developer controls** section. It follows the phone's light/dark scheme and uses no external fonts or CDNs.

Lifecycle: the SDK's `FOREGROUND_ENTER`/`FOREGROUND_EXIT` events (and `document.visibilitychange` as a fallback) refresh the inbox on return and stop an in-flight recording cleanly, including the microphone.


## Screens and gestures

| Screen | Gesture | Result |
| --- | --- | --- |
| Inbox (root, native list) | Swipe up/down | Move the native list selection |
| | Tap | Open the focused thread |
| | Double-tap | **`shutDownPageContainer(1)`** — the required system exit dialog |
| | Hold menu | `Agree & send` on a non-question row (send without opening), `Refresh`, plus `Reset sample` in the cloud sample workspace |
| Review | Swipe up/down | Move the point focus; the four-row window scrolls in place |
| | Tap a step/claim/draft point | Start a voice note (it stops after 1.2 s of silence, 30 s maximum); tap again to stop early |
| | Tap a question | Open Options |
| | Tap the `> Send · 1 change, 6 OK` row | Start the 5 s undo countdown |
| | Double-tap | Back to Inbox (draft kept and autosaved) |
| | Hold menu | `Send review` (same countdown), `Read on phone`, `Clear notes`, `Refresh`, plus `Reset sample` in the sample workspace |
| Options | Tap | Choose an option; the last answer starts the countdown by itself, or `Say something else` to record |
| | Double-tap | Back to Review |
| Countdown | Tap | Undo the send and return to the review |
| Receipt | Tap | Return to the inbox before the automatic 2 s |

Opening a deck starts on its first flagged line (or line 1), and a question-first deck opens straight on its options with the recommended first option focused. After a note the cursor moves to the next flagged line or the Send row, so nobody scrolls to find Send. The send row names the destination: `Send to Priya · 1 change` for a mail draft, `Post 1 comment` / `Approve` for a Notion page, and `Send · 1 change, 6 OK` for an agent.

**Icons say who and where; words say what.** The service (T3 Code, Gmail, Notion, Telegram) is drawn as its own mark, the project as a lettered tile, the connection as a small icon, and a line's state as an icon beside the word that names it. Every number, summary, label and footer stays in words, because an icon on its own (a flag, a clock, a hold ring) is not something a person can read without learning it. The icon set is one file ([`shared/icons.ts`](../../shared/icons.ts)): the services are their real marks (T3 Code's `logo.svg`, MIT; Gmail, Notion, Telegram and Discord from Simple Icons, CC0; the marks belong to their owners and only name the service), everything else is a 24 × 24 line icon.

| Where | Words (unchanged) | Icons added |
| --- | --- | --- |
| Inbox row | `login-fix` … `7 steps · 1 needs you` | the service's mark and the project tile, in place of the old `Agent` / `Mail` / `Notion` tag |
| Inbox header | `Sample · 4 need you · 3 working · 7 done today` | the connection (cloud, computer, sample flask, offline) |
| Review row | `4 Sign out every customer once … CHECK` | a flag beside `CHECK`; `pencil` beside `CHANGE`, `note` beside `NOTE`, `swap` beside `CHANGED`, a check beside a chosen answer |
| Review header | `login-fix · 1 needs you · 1 change` | the service's mark and the project tile |
| Send row | `Send · 1 change, 6 OK`, `Send to Priya`, `Approve` | the destination's mark (T3 Code, Gmail or Notion) |
| Footer | `Tap: talk · Double-tap: back` | none on the glasses; the preview and the website draw the gesture's icon beside each verb |

The focused row is still the only one with a `>` cursor. Brightness is still importance (text 4..1; icons use four matching gray levels).

### One control structure for every source

A T3 Code thread, a Gmail draft and a Notion page are reviewed with the same gestures, the same hold menu in the same order and the same pictograms; only the Send destination's icon changes (`shared/controls.ts`, enforced by `test/visual.test.ts`). The browser preview, the phone page and the website share one keyboard map, taken from Gmail and T3 Code:

| Key | Does | Key | Does |
| --- | --- | --- | --- |
| `j` `k` / arrows | move | `e` | agree and send (inbox) |
| `Enter` `o` | open / talk / choose | `c` | new task |
| `Esc` `u` `Backspace` | back | `/` | ask (in a review) |
| `h` `m` | hold menu | `r` | refresh |

### How the icons reach the glasses

Even Hub allows 8 text and 4 image containers per page, each image 20–288 × 20–144 px. In icon mode a page keeps all its words in text containers and adds at most three images beside them (`src/iconlayout.ts`): the service and project marks (`ico-rows` on the inbox, `ico-lead` in the header), the row-state gutter on a review, and a scroll chevron (`ico-more`). Images are drawn on a canvas as PNGs (`src/iconpaint.ts`), sent with `updateImageRawData` one at a time, and only when their pixels change. Moving the cursor never redraws an image: row icons depend on the data, not on focus.

Icons are an enhancement with a floor of words:

- The first page is always the words-only layout. The icon layer is rebuilt on top of it, so a host that rejects images still has a screen.
- If the host refuses any image, the glasses repaint in words, say `Icons off` on the phone page, and stay there.
- Because every word is still on screen, a host that accepts images but draws nothing only loses the marks, not the meaning.
- The inbox hold menu and the phone page have **Words only** / **Show icons**; the choice is remembered (`pinpoint.icons`).
- **Not verified on real glasses.** It is verified in the official simulator (v0.9.5), through the pinned SDK transport in `npm run test:ui` and by unit tests of the geometry. See [docs/device-readiness.md](../../docs/device-readiness.md) §9.

## Run the browser preview

Requires Node.js 22.13 or newer for development. Building and checking a release package requires Node.js 22.15 or newer.

```sh
npm ci
npm run dev
```

Open `http://127.0.0.1:4173/?mock=1` (or just `http://127.0.0.1:4173/`; an unreachable server falls back to demo data). The page mirrors the 576 × 288 glasses canvas and has buttons for swipe, tap, double-tap and the hold menu, plus keyboard arrows, Enter, Escape and Backspace. The header shows `demo data` whenever the in-memory demo is active.

### Wear detection and brightness

- The app listens to the host's `DeviceStatus.isWearing`. Taken off mid-recording: the recording and the microphone stop and nothing is sent. Put on again: the inbox reloads and lands on the status line plus "Since you looked · N updates", with no gesture (the line goes away when you open something).
- Brightness is importance, per text container: rows that need you are 4, answered rows 3, routine rows 2 (under the cursor) or 1. The cursor is the `>` marker. Rows only change through `textContainerUpgrade`, and the review keeps its 8 containers.
- Mock/browser: the **Take off / Put on** button, key **W**, `window.pinpoint.simulateWear(true|false)`, or `?mock=1&wear=<ms>` (off, then on, that many ms after boot). The website can also call `wearChanged(state, worn)` from `src/model.ts` and `MockPinpointApi.simulateWear()`.

### Official Even Hub simulator

The check below runs against a real Pinpoint server in demo mode, on port 8788 so it never collides with another server on the default 8787. Run terminal 2, 3 and 4 from this folder (`apps/glasses`):

```sh
# terminal 1 — the real server, demo fixtures, real /api/voice
cd ../server
PINPOINT_MODE=demo PINPOINT_PORT=8788 npm start

# terminal 2 — the glasses dev server pointed at it
VITE_PINPOINT_SERVER=http://127.0.0.1:8788 npm run dev

# terminal 3 — the official simulator, without ?mock=1
npm run simulator -- "http://127.0.0.1:4173/" --automation-port 9898 --aid coreaudio:BuiltInMicrophoneDevice

# terminal 4 — drive the full flow and save screenshots
node scripts/check-simulator.mjs 9898 --server http://127.0.0.1:8788
```

The script verifies the demo server has the current fixtures, then runs: inbox → open `login-fix` (lands on flagged point 4) → voice note → the cursor moves to Send → tap Send → 5 s undo countdown → receipt → inbox with the thread gone → open the payment question (lands on its options) → choose an answer → countdown → root double-tap exit. PNGs are written to `demo/shots/glasses-01-inbox.png` … `glasses-13-exit.png`. (The live-server script still describes the older preview flow; the mock flow above is exercised by `npm run test:ui`.)

The voice note is real audio: the script makes the phrase with macOS `say`, plays it through the speakers while the simulator records from the MacBook microphone selected with `--aid`, and the server transcribes the captured PCM through its own `/api/voice` route. Keep the Mac's output audible and the microphone unmuted for this check; it is a real room recording, not injected bytes. The script also decodes each review screenshot and proves the focused row's peak alpha is 255 against 197 for the dim rows, so the brightness difference is in the saved PNG, not only in the DOM.

**Simulator caveat:** version 0.9.5 accepts `shutDownPageContainer(1)` and blanks the glasses framebuffer, but does not draw the system exit dialog itself (the app logs `[pinpoint] exit-dialog`). The same call is asserted through a mocked host by `npm run test:ui`. A Vite hot reload can leave the next startup page rejected; restart the simulator after code changes.

## Data and voice

- `VITE_PINPOINT_SERVER` sets the server origin. Without it, a device build uses Pinpoint Cloud and a dev/simulator build uses `http://127.0.0.1:8787`. `?mock=1` forces the in-memory demo.
- Device builds send `X-Pinpoint-Device`, a per-install UUID v4 kept in SDK storage; the cloud uses it to keep a private sample workspace per device.
- `?mock=1` and the demo server use the plain-language fixtures in `demo/fixtures`: `login-fix` (plan, 7 steps, risky step 4), `payment-upgrade` (question with three options) and `inbox-morning` (report, 6 points). They are imported at build time, not fetched.
- In the cloud sample workspace a send triggers a sample-agent `report` reply after about 5 s; the app polls for it and shows it without a manual refresh.
- After a successful send the app hides that thread locally. The demo server keeps its static fixtures, so without this filter the thread would come back on the next inbox refresh; the filter is cleared by a page reload, and it is not used in the cloud sample workspace (the sample agent may reuse the thread).
- Voice: tap starts `audioControl(true, AudioInputSource.Glasses)`, PCM frames are buffered, and a second tap (or 20 s) stops the mic and POSTs the raw s16le 16 kHz mono bytes to `/api/voice`. The `no / don't / not / wrong / instead / stop / never` heuristic picks `x` versus `*`; a question answer uses `=`. The simulator check feeds real speech through the host microphone; the demo-mode server transcribes it for real (T3's transcription endpoint in the check run).
- Every change to notes or seen points is autosaved with `PUT /api/review/:threadId`.

## Permissions and packaging

The release check reads the complete finished package, verifies its integrity and built assets, and checks its actual manifest. It rejects extra network addresses and non-cloud release server overrides. Bad addresses are named without logging URL credentials.

`app.json` requests:

- **network** — allows only Pinpoint Cloud (`https://pinpoint-api.qolso.com`) in a release. Keep local development addresses out of the release manifest; the browser/simulator can load a local development page directly.
- **g2-microphone** — records the short voice note about the focused point; the audio is transcribed, then discarded.

```sh
npm run pack          # builds and verifies pinpoint.ehpk (SDK 0.0.16)
npm run check:package # checks the finished package against the source and build
npm run icon   # writes icon-24.png (24x24, 1-bit) and the 4x brand preview
```

`icon-24.png` is the Hub store icon, not part of the package: exactly 24×24, every visible pixel opaque `#F4F4F4`, and every lit pixel starting a complete 2×2 block (the CLI's `pl()` check). Upload it with `evenhub create … --icon icon-24.png` or `evenhub update --icon icon-24.png`; `app.json` does not carry an icon field.

## Checks

```sh
npm test          # tsx --test: focus, four-row window, word labels, pixel fitting, exit repaint, store icon, cloud API, icon set, control structure, icon layout limits, image fallback
npm run build     # tsc --noEmit + vite build
npm run test:ui   # 320–1440 px preview + mocked SDK transport (words layout and icon layer), exit mode 1
```

The UI check needs Google Chrome or Playwright Chromium (`npx playwright install chromium`). The simulator check needs the simulator running with `--automation-port`, a demo server (pass its URL with `--server`), and macOS `say`/`afplay`/`ffmpeg` for the real voice note.

## Known limits

- Simulator-only: no BLE timing/flicker, no ring-vs-temple distinction, brightness levels are indicative, and the system exit dialog is not drawn (see caveat above).
- Real-hardware risks: the simulator cannot prove the phone's network reachability, cloud CORS, SDK storage behaviour across app restarts, or that the Even app keeps the WebView alive while the phone is locked. The packaged build is bounded by the `app.json` network whitelist and SDK `0.0.16`.
- The simulator check exercises the real server in demo mode on port 8788, including `/api/voice`; live T3 threads and real Telegram delivery belong to the server-side checks.
- One fixed firmware font; strings are normalised to printable ASCII plus `·` and fitted to the measured pixel width of each container.
