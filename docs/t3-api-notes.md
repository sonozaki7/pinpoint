# T3 Code API notes for Pinpoint

Checked live against T3 Code **0.1.11** (desktop beta) on macOS, orchestration
protocol **2**, on 2026-11-24. The client in `apps/server/src/t3/index.ts`
uses only these endpoints. No npm packages were added: reads use `fetch`,
writes use the built-in `WebSocket`.

- Default origin: `http://127.0.0.1:3773`. Confirm with
  `GET /.well-known/t3/environment` (returns `serverVersion` and
  `orchestrationProtocolVersion`).
- Config lives in `apps/server/.env` (gitignored): `T3_URL`, `T3_TOKEN`.

## 1. Token and scopes

Mint one scoped session:

```sh
~/.t3/bin/t3 auth session issue \
  --scope orchestration:read \
  --scope orchestration:operate \
  --ttl 7d \
  --label pinpoint-t3-client \
  --token-only
```

| Scope | Why Pinpoint needs it |
|---|---|
| `orchestration:read` | `GET /api/orchestration/shell`, thread detail, transcript |
| `orchestration:operate` | `POST /api/auth/websocket-ticket` and the `orchestration.dispatchCommand` RPC; also the default guard on `POST /api/voice/transcribe` |

Do not use the full default scope set. The token is a bearer credential: never
log, print, store in Git, or include in an error message. The client keeps it
in memory only.

The `/mcp` endpoint (the tool server `t3 thread …` uses internally) **rejects**
these session tokens with `401 invalid_mcp_credential`. It only accepts MCP
client sessions the server issues in-process. That is why writes go through
the WebSocket RPC instead.

## 2. Reads

All reads send:

```http
Authorization: Bearer <TOKEN>
X-T3-Orchestration-Protocol: 2
Accept: application/json
```

### GET `/api/orchestration/shell`

Query used: `?omitIdleSubagents=1&omitOlderSettled=1` (smaller payload; the
client filters those rows anyway).

Response (trimmed):

```json
{
  "schemaVersion": 2,
  "snapshotSequence": 464855,
  "threads": [
    {
      "id": "mcp:<uuid>",
      "projectId": "mcp:<uuid>",
      "title": "<thread title>",
      "status": "idle",
      "createdAt": "2026-11-23T16:49:12.544Z",
      "updatedAt": "2026-11-23T16:50:11.878Z",
      "archivedAt": null,
      "deletedAt": null,
      "settledAt": null,
      "settledOverride": null,
      "snoozedUntil": null,
      "pendingRuntimeRequest": null,
      "hasActionableProposedPlan": false,
      "latestVisibleMessage": null,
      "latestUserAuthoredMessageAt": null,
      "latestUserMessageAt": null,
      "lineage": { "parentThreadId": null, "relationshipToParent": null, "rootThreadId": "mcp:<uuid>" }
    }
  ],
  "projects": [
    { "id": "mcp:<uuid>", "title": "pinpoint", "workspaceRoot": "/Users/<user>/Desktop/Project/pinpoint" }
  ],
  "archivedThreads": []
}
```

Fields the client relies on:

- `status`: `idle`, `completed`, `failed`, `running`, `waiting`, `queued`,
  `preparing`, `starting`, or a terminal `cancelled` / `interrupted` /
  `rolled_back`.
- `pendingRuntimeRequest`: `{ id, kind, createdAt, blocking?, userOnly? }`.
  `kind` is `command`, `file-read`, `file-change`, `mcp-elicitation`,
  `permission`, `dynamic_tool_call`, `user_input`, or `auth_refresh`.
- `hasActionableProposedPlan`: true while a `proposed_plan` artifact is
  `active`.
- `settledAt` + `settledOverride` (`"settled" | "active" | null`).
- `snoozedUntil`, `archivedAt`, `deletedAt`.
- `lineage.relationshipToParent` (`"fork" | "subagent" | null`) and
  `lineage.sideChat`.
- `latestUserAuthoredMessageAt` (last message the human wrote).

**Important:** in 0.1.11 `latestVisibleMessage` is always `null` on shell rows
(the server keeps message bodies out of shell rows on purpose). To apply the
"latest visible message is from the assistant" rule, the client reads the
transcript for the few threads that could still be plain replies. If a future
server fills the field, the client uses it and skips the extra request.

### GET `/api/orchestration/threads/:threadId`

Returns the full projection for one thread:

```json
{
  "snapshotSequence": 464855,
  "projection": {
    "thread": { "id": "mcp:<uuid>", "title": "<thread title>", "projectId": "<uuid>" },
    "messages": [
      { "id": "message:<uuid>", "role": "assistant", "text": "<full reply>", "streaming": false,
        "createdAt": "2026-11-23T16:50:11.865Z", "updatedAt": "2026-11-23T16:50:11.865Z" }
    ],
    "plans": [
      { "id": "plan:thread:mcp%3A<uuid>", "kind": "proposed_plan", "status": "active",
        "markdown": "# Plan\n..." }
    ],
    "turnItems": [
      { "id": "turn-item:...", "type": "user_input_request", "requestId": "runtime-request:...",
        "questions": [
          { "id": "Which port?", "header": "Port", "question": "Which port should it use?",
            "options": [ { "label": "8080", "description": "" }, { "label": "8787", "description": "" } ] }
        ] }
    ],
    "runtimeRequests": [
      { "id": "runtime-request:...", "kind": "user_input", "status": "pending" }
    ]
  }
}
```

Notes:

- `messages[].text` is the full text; no truncation seen (3.4 KB reply matched
  the transcript byte for byte).
- `plans[]` is the plan artifact list. A plan is actionable when
  `kind === "proposed_plan"` and `status === "active"`; `markdown` is the plan
  the user reviews. `todo_list` entries are checklists, not proposed plans.
- Questions live on `turnItems` of type `user_input_request`, joined to a
  pending entry in `runtimeRequests` by `requestId`.
- There is no separate "answer" field on a pending request; answers appear as
  `runtimeRequests[].answers` after it resolves.

### GET `/api/orchestration/threads/:threadId/transcript`

```json
{
  "threadId": "mcp:<uuid>",
  "title": "<thread title>",
  "updatedAt": "2026-11-23T16:50:11.878Z",
  "items": [
    { "position": 0, "visibility": "local", "sourceThreadId": "mcp:<uuid>",
      "sourceItemId": "turn-item:...",
      "item": { "id": "turn-item:...", "type": "user_message", "text": "…",
                "createdAt": "…", "updatedAt": "…" } }
  ]
}
```

`item.type` includes `user_message`, `assistant_message`, `reasoning`,
`command_execution`, `file_change`, `web_search`, `dynamic_tool`,
`user_input_request`, `proposed_plan`, `todo_list`, and more.
`visibility` is `local`, `inherited`, or `synthetic` (synthetic rows are not
shown to the user and are skipped when finding the latest visible message).

The transcript can be large for long threads, so the client fetches it only
for attention candidates and caches it per thread `updatedAt` for 30 seconds.

## 3. Writes (WebSocket RPC, the T3 web app path)

### POST `/api/auth/websocket-ticket`

```http
POST /api/auth/websocket-ticket
Authorization: Bearer <TOKEN>
```

```json
{ "ticket": "<one-time ticket>", "expiresAt": "2026-11-23T16:53:13.817Z" }
```

The ticket is one-time and short-lived. The client issues a fresh ticket for
each command and never logs it.

### WebSocket `/ws`

```
ws://127.0.0.1:3773/ws?orchestrationProtocol=2&wsTicket=<url-encoded ticket>
```

Every frame is one JSON object (Effect RPC JSON serialization).

Request frame:

```json
{
  "_tag": "Request",
  "id": 1,
  "tag": "orchestration.dispatchCommand",
  "payload": { "type": "message.dispatch", "...": "..." },
  "headers": []
}
```

Success frame (verified):

```json
{ "_tag": "Exit", "requestId": 1, "exit": { "_tag": "Success", "value": { "sequence": 467520 } } }
```

Failure frame:

```json
{ "_tag": "Exit", "requestId": 1, "exit": { "_tag": "Failure",
  "cause": [ { "_tag": "Fail", "error": { "message": "<reason>" } } ] } }
```

A command that streams chunks would send `{"_tag":"Chunk","requestId":1,"values":[...]}`;
the client acknowledges each with `{"_tag":"Ack","requestId":1}`. Unary
commands like `message.dispatch` answer with a single `Exit`.

### `message.dispatch` (send a plain user message)

Payload used (the same fields the web composer sends for a normal send):

```json
{
  "type": "message.dispatch",
  "commandId": "<uuid v4>",
  "threadId": "mcp:<uuid>",
  "messageId": "<uuid v4>",
  "text": "<review text>",
  "attachments": [],
  "createdBy": "user",
  "creationSource": "web",
  "dispatchMode": { "type": "start_immediately" },
  "deliveryIntent": "auto"
}
```

`dispatchMode` alternatives: `queue_after_active`, `steer_active`
(+`targetRunId`), `restart_active` (+`targetRunId`), `defer_start`.
`creationSource` is one of `web`, `mobile`, `mcp`, `provider`, `server`.

Verified live: sending a review to the sandbox thread produced a new user
message, the provider replied, and the reply appeared in the transcript.

Legacy review fallback (only before a socket submission, for an idle plain message): spawn
`~/.t3/bin/t3 thread send <threadId> -` and write the text to stdin. That CLI
uses the MCP tool `t3_thread_send` with its own in-process session. Exit code 2
means the thread is waiting for an answer. The new thread-message route never uses the CLI. Neither route retries with a
different transport after the socket sent a command and lost its confirmation:
the original command might already have landed.

### `runtime-request.respond` (answer a pending question)

```json
{
  "type": "runtime-request.respond",
  "commandId": "<uuid v4>",
  "threadId": "mcp:<uuid>",
  "requestId": "runtime-request:...",
  "answers": { "Which port?": "8787" }
}
```

`answers` is keyed by **question id**, not header text. Each value is the chosen
option's `value` when the option defines one, otherwise its `label`; a custom
typed answer is passed as the raw string. Pinpoint's `Record<string, string>`
cannot express multi-select answers (arrays); a multi-select question would
need a contract change. Approvals (`kind: "command"`) use `decision` +
`feedback` instead of `answers` and are out of scope for Pinpoint (Even's
Terminal Mode already covers them).

Verified live: a Claude thread asked "Which port should the health endpoint
use?" with options 8080 / 8787. `listAttention` returned `question`,
`getSource` returned the question and options, and answering `{"Which port
should the health endpoint use?": "8787"}` resolved the request; the provider
replied "You picked 8787…".

## 4. Plans and questions: how Pinpoint reads them

Attention rules (SPEC §6), implemented in `attentionFromSnapshot` /
`attentionKind`:

1. Eligibility: not archived, not deleted, not settled
   (`settledOverride === "active"` wins over `settledAt`), not snoozed
   (`snoozedUntil` in the future), not a subagent child
   (`lineage.relationshipToParent === "subagent"`) and not a side chat.
2. `pendingRuntimeRequest.kind === "user_input"` → `question`.
3. `hasActionableProposedPlan` → `plan`.
4. `status === "failed"` → `failed`.
5. `status` is `idle` or `completed`, and the latest visible message is from
   the assistant and newer than `latestUserAuthoredMessageAt` → `report`.

Rows sort question → plan → failed → report, newest first inside a kind.

`getSource` priority: a pending `user_input` question, the latest proposed
plan if active and not superseded by a newer answer, then the latest completed
assistant answer. T3 can leave an older artifact marked active even after a
newer proposal is implemented, so don't fall back to the older active artifact.
Conversation message text is paired with the visible turn item's phase:
commentary and partial answers are progress, not an answer you can approve.
The desk uses the exact conversation message body, not the shell summary or
deck quotes. The existing size guard for oversized reading copies still applies
(the desk relay caps each response at 2 MB); it never sends a truncated copy.

### Thread controls on Pinpoint Cloud and the desk

- `GET /api/thread/:threadId/live`: latest source ID, state, active run ID,
  start time, and up to three plain, redacted lines from **visible** assistant
  messages. The desk shares a short cache and reads T3's bounded snapshot, not
  the full transcript every time. No tool or reasoning records are included.
- `POST /api/thread/:threadId/message`: send `intent` and the matching
  `ThreadMessageInput` fields. A reply on a busy thread uses explicit
  `queue_after_active`; idle uses `start_immediately`. Don't set
  `deliveryIntent: "auto"` (T3 can change a queue or start into a steer) or
  `"steer"` (T3 can change the target to the newest run). The cloud forwards
  the result status and body unchanged. It allows 45 live reads and 12 thread
  messages per device per minute, in addition to the shared request budgets.
  An unpaired device gets sample-only behavior.
- Every reply, steer and approval needs one opaque `Idempotency-Key` per
  user action; keep the same key when checking or retrying. The relay passes
  the key separately from its transport request ID. The desk saves a reserved
  result **before** dispatch. The key is bound to the device, thread, intent,
  exact text and all expected IDs/version; changed inputs cannot reuse it.
  Retries share the current result or read the original saved result after a
  restart. A still-uncertain write returns `send_unconfirmed`: “Send unconfirmed. Check T3.”
  The desk never sends it again or assigns a mode based on the later thread
  state.
- T3 reads, cached decks and drafts, replays, and every message confirmation
  check the current allowlist. Only top-level, unarchived, undeleted threads
  with no parent are eligible. Reads share a 450 ms thread-list cache; writes
  and confirmation polls require fresh scope. If access is revoked during
  confirmation, Pinpoint stops reading and does not report a mode. Gmail,
  Notion and the fixture/sample apps keep their independent source paths.

**Private request records.** The desk stores hashes and outcome fields, never
the instruction text. The directory is mode `0700`; the database and its
SQLite side files are `0600`, including pre-existing ones. Result records
expire after 30 days and are pruned on access, much longer than the app and
relay retry deadlines. After expiry, only a key/fingerprint tombstone remains,
so even a stale retry after the window cannot resend. Approval reservations
are also kept independently of result expiry. Full or corrupt storage
refuses the send; it does not reset duplicate protection. Legacy steer
records are read using their original thread-bound identity and migrated on
an exact retry.

**Delivery reporting for reply, approve and steer.** The desk checks T3's
record for the exact message, not the placement it requested. A quick match
returns the recorded mode immediately. If T3 accepted the message but the
desk cannot verify the placement in about three seconds, the response is
`ok: true` with no mode. A repeat returns the same result even if T3 records
more information later. Old reply and approval records that did not verify
placement are replayed without a mode. None of these checks sends a message
twice.

**Steering is not atomic (verified on T3 Code 0.1.13, protocol 2).**
After opening the socket, Pinpoint rechecks the allowed project, the fresh
active run ID, and the matching running provider turn. An already finished or
different run returns `run_finished` without sending. A provider that doesn't
support native active steering returns `unsupported`. Pinpoint sends only
`{type: "steer_active", targetRunId}`, keeps the run's existing model (T3 can
restart a steer that switches models), and never asks to restart or interrupt
the run or retries through the CLI.

The run can still end after the last check. T3 can then deliver the same
message in a new turn or queue it. Pinpoint polls T3 for up to about three
seconds after the send and checks the record for the exact message ID:

| Result | What T3 must show |
| --- | --- |
| `steered` | The user-message item is a steer in the target run and original provider turn, with a provider delivery receipt. A socket acknowledgement or the message's run ID alone is not enough. |
| `started` | The message is the recorded opening input of a different run that started. |
| `queued` | The message owns a different run recorded as queued, or its turn item is marked as queued input. |
| `ok: true`, no mode | T3 accepted the message, but Pinpoint could not prove where it landed in time. |
| `send_unconfirmed` | The socket may have sent the message, but Pinpoint could not even prove acceptance. Don't resend it under a new key. |

On the standard local desk, Pinpoint reads the single matching
`provider-turn.steer` receipt from T3's state database, read-only, then checks
the HTTP projection. It doesn't use local receipts to verify a remote T3
server. If that receipt isn't available, Pinpoint can still report a proven
start or queue from the projection, but it reports no mode for an unconfirmed
steer.

- **Codex:** T3's Codex adapter calls its native `turn/steer`. Codex's projected
  turn item can appear complete before that call finishes, so Pinpoint also
  requires the provider effect receipt. A live read-only Codex check confirmed
  that the instruction joined the same provider turn and the final answer
  followed it.
- **Claude:** T3's Claude adapter offers the message without interrupting the
  turn. It can remain pending until Claude actually starts or echoes it.
  Pinpoint also checks that T3 recorded the item's completion after that
  acknowledgement, not the initial optimistic timestamp. Verified with a test
  double, not a live Claude run.

**Approval.** Copy both `Deck.sourceMessageId` and `Deck.sourceVersion`
into `expectedMessageId` and `expectedSourceVersion`. The version is SHA-256
of the JSON pair `[sourceMessageId, fullDisplayedText]`. The desk rejects a
missing or stale value, including an edit with the same ID. The check is
repeated just before the WebSocket sends. Running threads and pending
commands, permissions or questions cannot be approved; text whose reading
copy is redacted must be reviewed and approved in T3 instead. The desk
reserves one approval for that version, even across different keys, devices,
and restarts. The legacy all-agreed review and phone shortcuts cannot bypass this requirement.

A normal answer gets the agreed approval sentence followed by any extra
words. For a native proposal on protocol 2:

1. T3 has no single conditional operation to change an existing thread's
   mode and dispatch the plan. If needed, leave plan mode with
   `thread.interaction-mode.set` and `interactionMode: "default"`.
2. Re-read the exact version, mode, and availability before sending
   `PLEASE IMPLEMENT THIS PLAN:\n` with the reviewed Markdown, any extra
   words, and `sourcePlanRef: {threadId, planId}`. T3 itself checks whether
   the plan reference is active.
3. Pinpoint **never turns plan mode back on automatically**. T3 has no
   conditional mode write; the user could make a newer choice even after
   a last read. If the mode change was not acknowledged, or a later check
   or definite send rejection stopped the plan, Pinpoint keeps the
   reservation and says “Plan mode may be off. Check T3.” If the plan
   message itself may have been sent, Pinpoint reports
   `send_unconfirmed`: “Send unconfirmed. Check T3.”

The two commands are **not atomic**. A desktop change, a lost response, or
a desk crash can leave the thread in default mode. Check T3 before sending
further work. Ordinary approvals were checked live during earlier testing;
the failure cases here were checked with test doubles.

**Display text and free-sentence review.** Known configured secrets,
including desk and Google OAuth values saved in credential files, are
removed from display text and errors before the generic secret patterns
are applied. A reading copy uses offset-preserving masks, so the text,
hash, and JavaScript UTF-16 offsets agree. The desk does not accept a quote
spanning a mask or a quote that is absent from the current original.
Hidden reasoning, tool arguments and tool output are not Live progress.
An unknown secret that is neither configured nor covered by a pattern
can still be present in ordinary assistant prose; this is not a data-loss
prevention system.

Send the exact `pointId: "s:<start>-<end>"` and `quote`, with
`sourceMessageId` and `sourceVersion` on the saved draft or edit request.
Save, preview and send reject stale versions and ranges that split a
Unicode grapheme (one visible character, such as a joined emoji).
Gmail also checks plain-text sentence boundaries. The Markdown reader has
separate anchors for wrapped prose, headings, lists, tables and code;
the server validates exact substring and strict character boundaries
for those anchors rather than trying to infer Markdown sentence breaks.
Feedback names the range and, for repeated quotes, its occurrence and
heading when available. Notion resolves the exact block by position;
cross-block notes and rejected block comments never fall back to the page.

**Saved notes and edits.** Every note keeps the exact original quotation
and the version and layout of the deck it came from. The live desk rejects
versionless note saves, edits and answers with `client_update_required`:
“Update Pinpoint on your glasses”. Older apps can still read; sample and
fixture review writes still work without a version. Preview and send stop the entire
review with “Output changed. Review it again.” if any note cannot be
verified; the saved notes stay on the desk. That includes old drafts that
did not save enough information to prove what was reviewed. Reopen the output before reviewing it again.

The desk keeps the editor's real text private; a display copy cannot replace
it. If a Gmail draft or saved edit includes private text, edit and send say
“Open this draft in Gmail.” The desk will not send a display placeholder
back to an app or agent as review text. Clean comments can still refer to
unmasked passages in a partly masked source. Literal `***` written by the
author is not Pinpoint's mask.

**Sending a T3 or Notion review.** Use `Idempotency-Key` on
`POST /api/review/:threadId/send`, just like a thread message. Reuse it for
the same confirmation, not for new work. The desk records the reviewed item,
version, revision and exact content as hashes before contacting the provider.
A lost response or crash stays reserved. A second key or another device
cannot resend the same review. For Notion, the desk reserves the whole
version because a partial send can already have posted individual comments.
Send any additional Notion feedback against a new version.
The desk returns `send_unconfirmed` with “Send unconfirmed. Check T3.”
or “Send unconfirmed. Check Notion.” If there is proof that nothing was
sent, a new action can try again. Telegram buttons use the same protection.
Gmail retains its own confirmation and duplicate protection.

### Known limits

- Read requests briefly reuse the project-access check (less than half a
  second). Writes and delivery checks verify access again.
- Very short configured values are not automatically masked. Unrecognized
  private text may still appear in normal output.
- “Since you looked” is a short catch-up view, not a complete log; it can
  miss updates. That follow-up is not part of this release.
- The desk's duplicate-send records have a storage limit. If the store is
  full or cannot be trusted, the desk refuses new sends rather than risk
  sending twice. Longer-term storage management is still a follow-up.
- Plan mode changes and message sends are separate T3 operations. No desk
  check can make them atomic or replace a user's check after an uncertain
  result.

## 5. Voice transcription (for `src/voice`)

`POST /api/voice/transcribe` with `Authorization: Bearer <TOKEN>`, body =
raw audio bytes (WAV or headerless PCM; the server sniffs the format), success
`{ "text": "<transcript>" }`. Scope: `orchestration:operate` (the endpoint's
default guard). Max body size is enforced by the server (`413` when over).
`POST /api/voice/status` reports whether a local model is ready.

## 6. Failure modes seen

| Symptom | Cause | Fix |
|---|---|---|
| `401` on shell | token expired / revoked | mint a new session, update `.env` |
| `401 invalid_mcp_credential` on `/mcp` | session token used on MCP route | expected; use `/ws` |
| `426` on `/ws` upgrade | missing/incompatible `orchestrationProtocol` | send `orchestrationProtocol=2` |
| WS closes before `Exit` | ticket reused or expired | issue a fresh ticket per command |
| Shell returns `latestVisibleMessage: null` everywhere | server 0.1.11 behavior | read the transcript for report candidates |

## 7. Live proof (2026-11-24, this machine)

- Sandbox thread `mcp:efb16037-afe1-4bf0-be0e-fa413f204a71`
  ("Pinpoint sandbox: 5-step /health plan", opencode / opencode-go deepseek
  v4.1 flash): reply appeared in `listAttention` as `report`; `getSource`
  returned the full 2.4 KB reply; `sendMessage` delivered
  "PINPOINT-RECEIVED-2" and the agent replied exactly that.
- Sandbox thread `mcp:b0840a2d-eb82-4a62-a4e1-e31959b25f7b` (Claude plan
  mode): `hasActionableProposedPlan: true`, `listAttention` → `plan`,
  `getSource` → `kind: "plan"` with the 1.9 KB markdown.
- Sandbox thread `mcp:9b63db13-0aa9-4dd4-b195-f25ea48e54f9` (Claude): pending
  `user_input`, `listAttention` → `question`, `getSource` returned the
  question and options, `answerQuestion` resolved it with `8787`.

No existing user thread was sent to during verification.
