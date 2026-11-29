## Finding

Pinpoint 1.2.0 should ship with only `https://pinpoint-api.qolso.com` on its network allow-list. The [current manifest](https://example.com/manifest) also allows `http://127.0.0.1:8787` and `http://127.0.0.1:8788`. Port `8787` is the default local server. Port `8788` is used for the simulator’s demo-server check. On a phone, `127.0.0.1` points to the phone itself, not the developer’s Mac.

This is a release-package concern, not evidence of a network failure. The extra entries do not replace or block the cloud entry. The device build defaults to Pinpoint Cloud unless `VITE_PINPOINT_SERVER` overrides it. Cross-origin resource sharing (CORS) is a separate browser check: the API must accept the app’s origin and request headers, including `X-Pinpoint-Device`. The server source allows that header, but reading the source does not prove what the live server returns.

## Options and tradeoffs

- **Production-only manifest and the existing local workflow.** The documented browser and simulator flows open a local development URL. They do not run the release package. Keep the local server defaults and overrides. This is the smallest change, but it does not provide an installable package pointed at a local server.
- **Production manifest plus an explicit development manifest.** This supports packaged testing against an approved development server when needed. A phone would need a reachable address, not the Mac’s loopback address. A second manifest adds upkeep and a risk of packaging the wrong one.
- **Generate separate manifests at build time.** This avoids maintaining two full copies, but adds build logic and another way to select the wrong output. The current need does not justify it.

## Recommendation

After approval, remove only the two loopback entries from `app.json` and update the glasses README to explain why local testing still works. Keep the network permission description and microphone permission unchanged. The [package command](https://example.com/package-command) type-checks and builds `dist-even`, then passes `app.json` directly to `evenhub pack`. Keep that path. Add a focused check that fails if the release manifest lists anything other than the cloud origin. Check the build inputs separately so a local server override cannot slip into the release bundle.

## Verification

- **Automated checks:** Run the workspace `check` command and `git diff --check`. Build and pack locally. Inspect the manifest inside the new `.ehpk` for version `1.2.0` and the exact cloud-only list. This proves what was packaged, not what a phone can reach or what the store will accept.
- **Official simulator:** Run the documented `8788` flow without `?mock=1`. Confirm the inbox loads from the demo server and a review produces a receipt. This proves the local workflow still works, not that the packaged app’s allow-list works on a phone.
- **Real hardware:** The remaining release check is to install the exact package on a paired phone and G2, then load an inbox and confirm a review receipt against the cloud using a test account. This is a separate check, not part of the approved-local-only work. Until it happens, phone networking and live CORS remain unverified.

This turn was read-only. No files were changed or generated, and no builds or tests were run.
