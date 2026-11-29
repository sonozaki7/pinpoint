# Pinpoint Cloud server (`PINPOINT_MODE=cloud`)

Public server for real Even G2 installs. It needs no laptop, T3 Code, Telegram
bot or API keys. It never contacts T3 or Telegram, never calls a splitter/LLM,
and ignores every `T3_*`, `TELEGRAM_*` and `SPLITTER_*` environment variable.

It has two jobs:

1. Give every device a private **sample workspace**, so the app works before a
   computer is paired.
2. Relay a paired device's requests to that device's **desk** (the owner's
   computer running `npm run desk`) over a WebSocket the desk dials out.

See [docs/desk-pairing.md](../../docs/desk-pairing.md) for the user guide,
security model and wire protocol.

## Run in production

```bash
cd apps/server
npm ci --omit=dev           # tsx and ws are runtime dependencies
PINPOINT_MODE=cloud \
PINPOINT_HOST=127.0.0.1 \
PINPOINT_PORT=8787 \
PINPOINT_SAMPLE_REPLY_MS=5000 \
WHISPER_MODEL=/models/ggml-base.en.bin \
WHISPER_THREADS=4 \
npm run start:cloud
```

`npm run start:cloud` only runs `tsx src/index.ts`; AWS/Compose/Kubernetes
style environments can pass the same variables directly. Put nginx (or the
platform proxy) in front of the service for HTTPS. The Cloud Docker service
still listens on its container's network interface; Compose publishes that
port only on the host's loopback.

**Visitor IPs.** Proxy trust is off unless `PINPOINT_NGINX_PROXY` is set.
The checked-in Compose service sets `PINPOINT_NGINX_PROXY=docker` for the
host-only nginx ingress; the normal deploy script needs no extra inputs.
Do not use it with a publicly published or host-networked container.
Use `loopback` only for a non-container nginx on the same host, and leave
the setting unset if clients reach Node directly. The old
`PINPOINT_TRUST_PROXY` and `PINPOINT_TRUSTED_PROXY_PEER` settings do not
enable this trust.

In `docker` mode Node accepts proxy headers from exact loopback addresses
and the container's one IPv4 default gateway, read from the local Linux
route table at startup. Missing or ambiguous gateway information leaves
loopback trust only. On every other connection Node uses the socket address
and ignores the headers.

nginx must **overwrite** `X-Real-IP` with its actual incoming peer
(`$remote_addr`). Node accepts a single valid address there; if absent,
repeated, or invalid it uses its own socket peer. Only a Cloudflare edge in
the [published IPv4 and IPv6 ranges](https://www.cloudflare.com/ips/) can
supply a single valid `CF-Connecting-IP`. Otherwise Node uses
`X-Real-IP` itself. `X-Forwarded-For` is never trusted. IPv4-mapped IPv6 is
treated as IPv4; other IPv6 visitors share a bucket for the first 64 bits
of their address. Visitor addresses are not logged.

The [checked-in edge list](src/cloud/cloudflareRanges.ts) was copied on
2026-11-29 from [IPv4](https://www.cloudflare.com/ips-v4) and
[IPv6](https://www.cloudflare.com/ips-v6). There is no runtime network
lookup. If Cloudflare adds ranges, traffic from them shares the edge IP's
limits until the list is refreshed. Remove retired ranges promptly too:
reassigned ranges must not keep proxy trust. Refresh both lists from
Cloudflare, run the address and quota tests, and redeploy the app. If the
proxy chain changes or cannot be trusted, turn this setting off and
expect shared socket-based limits until fixed.

The nginx site must pass WebSocket upgrades for `/api/desk/connect`
(`proxy_http_version 1.1`, `Upgrade`/`Connection` headers). The deployed
`pinpoint-api.qolso.com` site already does.

`WHISPER_MODEL` must point at a readable whisper.cpp ggml model (or leave it
empty and let the server find/download `ggml-base.en.bin`). whisper-cli writes
its temporary audio under `PINPOINT_DATA_DIR` (default `apps/server/.data`),
so give the process a writable data folder.

Deploy the repo root, not just `apps/server`: the sample workspace and its
fixture decks are read from `demo/sample/workspace.json` and `demo/fixtures/`.

## What a device sees

Device routes (other than `GET`/`HEAD /api/health` and valid CORS preflights) must carry
`X-Pinpoint-Device: <uuid>`. The glasses generate one random UUID on first run
and keep it in SDK storage.

### Unpaired (the default)

Each UUID gets a private sample workspace:

- Inbox order is the shared rule every Pinpoint surface uses
  (`shared/inbox-order.ts`): question, plan, failed, report, newest first within
  a kind, and unseen "Since you looked" lines last because they are news, not
  work. `demo/sample/workspace.json` lists the threads of each story: `mixed`
  by default (login-fix, saturday-plan, flight-price, landlord-reply,
  launch-post), or `developer` / `everyday` via `X-Pinpoint-Sample`. Decks are
  the verified fixture decks, so every thread is ready immediately.
- Saving a review, sending it, the inbox status and the sample agent's reply are
  all scoped to that UUID. Sending a review removes the thread; after
  `PINPOINT_SAMPLE_REPLY_MS` (default 5000 ms) the agent replies under the same
  title as a report, and that reply has its own 1–4 point deck.
- `POST /api/sample/reset` (204) restores the story's starting threads and
  cancels pending replies and tasks.
- `GET /api/health` returns `workspace: "sample"` and `pairing: true`.

### Paired to a desk

The phone stores a device token returned by `POST /api/pair` and sends it as
`X-Pinpoint-Token` on every request. The cloud then relays the raw request to
the paired desk instead of using the sample workspace:

- Relay requests and responses carry base64 bodies. The cloud never writes
  those payloads to disk or logs them.
- Every review write (including preview) requires `bound-review-send:v1` on
  the current desk connection. Older desks can still read. Gmail edit and send
  also require `safe-gmail-send:v1` when the cloud cannot establish a non-Gmail
  source. Relaunch the upgraded desk; reconnects never inherit capabilities.
- Live review sends require the glasses' own `Idempotency-Key`: 1–128 ASCII
  letters, digits, dots, underscores, colons or hyphens. The relay does not
  create or retry a write. The sample still accepts older clients without a
  key and replays a keyed send's result during the sample session.
- `GET /api/health` is answered by the cloud, not the desk, and returns
  `workspace: "desk"`, `pairing: true`, and
  `desk: { name, online }`.
- An offline desk returns HTTP 503. For a write that never went to the desk,
  it says `Desk offline. Nothing sent.` If a write may have arrived before
  the acknowledgement was lost, it returns `send_unconfirmed` (504 for a
  timeout, 502 for a lost connection) and tells the person where to check.
  Check the named app before making another write.
- An invalid or unknown token cannot reach a desk. Older phones see an
  isolated sample workspace after a cloud restart or token revocation, with a
  separate failed-credential limit.
- `DELETE /api/pair` revokes this device's token; no valid token means no-op.

The relay sits above the per-device sample router in `src/cloud/workspace.ts`;
paired requests never allocate a sample workspace.

## Pairing API

| Method & path | Body / headers | Result |
|---|---|---|
| `GET /api/desk/connect` | `Authorization: Bearer <deskSecret>` (WebSocket upgrade) | Desk socket; SHA-256 of the secret becomes its id |
| `POST /api/pair` | `{code}`, device header | `{ok, token, desk:{name}}` or `{ok:false,error}` |
| `DELETE /api/pair` | device header + `X-Pinpoint-Token` | `{ok:true}` |

Codes are 8 characters from an unambiguous alphabet, shown as `K7Q4-2MXP`,
valid for ten minutes, single use. Five attempts are allowed per device and
per IP per ten minutes; the sixth gets 429 with `Retry-After`. Codes and tokens
are stored as SHA-256 hashes only. Pairing a device again replaces its old
token.

## Limits

- Up to 300 requests/min per IP and 120 requests/min per device, with
  separate buckets for authenticated desk and sample traffic. Failed token
  attempts have a 30/min per-IP limit and do not consume paired quota.
- Live polling: 45/min per device; authenticated Live has a separate
  900/min per-IP allowance so shared office networks can poll at 2 seconds.
  The ordinary 300/min per-IP and 120/min per-device limits still apply
  to the other paired routes; Live also uses the 120/min device budget.
  Thread messages: 12/min per device. The sample Live lane allows 1,200/min
  per IP; the ordinary sample lane still allows 300/min per IP. Both use the
  per-device budgets and a server-wide 60,000/min sample request cap.
- Sample JSON bodies up to 64 KB; sample voice up to 960,000 bytes (30 s PCM).
- Relay: 2 MB each way, 65 s timeout, exact method and path allowlist.
  Preflights are cloud-only and must name an allowed method for that path.
  Only the health endpoint supports `HEAD`.
- Pairing: 5 attempts per device and per IP per 10 minutes; 5,000 live desks,
  5,000 live codes and 20,000 tokens are the in-memory caps. New desk
  registrations are limited to 20/min per visitor bucket. Reconnects are
  exempt. Disconnected desks without a paired device or live code become
  eligible for removal after 30 seconds; existing pairings are not evicted
  to admit new ones.
- Voice for unpaired devices: whisper-cli only, 2 concurrent transcriptions,
  queue wait up to 20 s (then 503 + `Retry-After`), 20 voice requests/min per
  device. Paired devices transcribe on their own desk via the relay.
- `PINPOINT_SCRIPTED_TRANSCRIPTS` still works when explicitly set (recording
  helper), otherwise voice is real whisper.cpp.

## State and restarts

All cloud state is intentionally **in memory**:

- restarting the process wipes every sample workspace, desk registration,
  pairing code and device token;
- devices fall back to the sample workspace and must pair again with a fresh
  code;
- the desk's secret lives only on the desk (`apps/server/.data/desk.json`,
  mode 600), so the desk reconnects with the same identity, but the cloud
  treats it as a new desk.

Keep one process; there is no shared store. The sample device store keeps at
most 5,000 workspaces (least recently used is dropped) and treats a device idle
for 7 days as new. Each sample workspace keeps only the latest 12 finished
tasks, up to 128 seen IDs and 32 notes per review, and bounded control
receipts. Reset starts a new sample review session.

## Logs

One line per HTTP request, e.g.:

```text
[cloud] GET /api/inbox 200 7ms device=bd7662a5
```

and desk lifecycle lines with a short desk hash:

```text
[desk] upgrade desk=2288fff8
[desk] online desk=2288fff8 online=1 total=1
[desk] offline desk=2288fff8 online=0
```

No bodies, transcripts, query strings, tokens, secrets or full IPs are logged.
