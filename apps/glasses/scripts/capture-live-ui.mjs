// Official simulator framebuffer, not a browser mock screenshot. Only localhost and mock data are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as portServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createServer } from "vite";
import { compositeGlassesPng, decodeGlassesPng, maxAlphaIn } from "./png.mjs";

const args = process.argv.slice(2);
const codeOnly = args.includes("--code-only");
const timing = args.includes("--timing");
const jumpOnly = args.includes("--jump");
const errorsOnly = args.includes("--errors");
const recipientsOnly = args.includes("--recipients");
const sourceArg = args.find(arg => !arg.startsWith("--"));
const actual = sourceArg ? await readFile(resolve(sourceArg), "utf8") : null;
const out = resolve("../../demo/out/live-ui-checks/pass2");
const pageFolder = join(out, "rehearsal");
const errorsFolder = join(out, "errors");
const recipientsFolder = resolve("../../demo/out/live-ui-checks/gmail-recipients");
await mkdir(recipientsOnly ? recipientsFolder : errorsOnly ? errorsFolder : codeOnly ? out : pageFolder, { recursive: true });
const target = "Add a focused check that fails if the release manifest lists anything other than the cloud origin.";
const targetAt = actual?.indexOf(target) ?? -1;
assert.ok(codeOnly || errorsOnly || recipientsOnly || targetAt >= 0, "pass the local rehearsal Markdown, --errors, or --code-only");
const require = createRequire(import.meta.url);

const vite = await createServer({
  server: { host: "127.0.0.1", port: 0, hmr: false },
  logLevel: "error",
  plugins: actual || errorsOnly || recipientsOnly ? [{
    name: "local-rehearsal-text",
    enforce: "pre",
    transform(code, id) {
      if (recipientsOnly && id.endsWith("/src/mock.ts")) {
        return code.replace('    this.runs.clear();', `    this.runs.clear();
          this.inboxItems = ["you", "release-preflight-and-compatibility-review-checks@follow-up-and-verification-workflow.release-operations.example.com"].map((recipient, i) => {
            const threadId = "recipient-" + i;
            const title = i ? "Long address example" : "Self-addressed example";
            const createdAt = new Date(2000000000000 - i * 1000).toISOString();
            this.decks.set(threadId, { threadId, title, attention: "report", recipient, sourceVersion: "sample-v1",
              sourceMessageId: "draft-" + i, headline: "Sample draft", sourceText: "This is a simulator-only message.", createdAt,
              splitter: "fixture", points: [] });
            return { threadId, title, app: "gmail", attention: "report", kind: "review", project: "Sample", deckReady: true,
              updatedAt: createdAt, summary: "Sample draft", draftNotes: 0, pointCount: 0 };
          }); return;`);
      }
      if (errorsOnly && id.endsWith("/src/mock.ts")) {
        const fixtures = [
          ["approve-used", "Plan approval", "t3", "plan", "hash-current"],
          ["missing-version", "Older desk", "t3", "report", undefined],
          ["desk-update", "Desk update", "t3", "report", "hash-current"],
          ["busy", "Agent busy", "t3", "report", "hash-current"],
          ["uncertain", "Send status", "t3", "report", "hash-current"],
          ["draft-changed", "Draft review", "gmail", "report", "hash-current"],
          ["open-gmail", "Email draft", "gmail", "report", "hash-current"],
          ["earlier-notes", "Newer copy", "t3", "report", "hash-current"],
        ];
        return code.replace('    this.runs.clear();', `    this.runs.clear();
          this.inboxItems = ${JSON.stringify(fixtures)}.map(([name, title, app, attention, sourceVersion], i) => {
            const threadId = "error-" + name;
            const createdAt = new Date(2000000000000 - i * 1000).toISOString();
            const sourceText = app === "gmail" ? "We can hand off at five." :
              attention === "plan" ? "I propose a small release check." : "The local checks are complete.";
            this.decks.set(threadId, { threadId, title, attention, sourceVersion, sourceMessageId: threadId + "-output",
              headline: "Sample error exercise", sourceText, createdAt, splitter: "fixture",
              points: [{ id: "p1", index: 1, kind: app === "gmail" ? "draft" : "claim", quote: sourceText, glance: sourceText }] });
            return { threadId, title, app, attention, kind: "review", project: "Sample", deckReady: true,
              updatedAt: createdAt, summary: "Sample error", draftNotes: 0, pointCount: 1 };
          });
          return;`)
          .replace('    const snapshot = await this.live(threadId);', `    const problem = { "error-approve-used": ["changed", "This version was already approved."],
            "error-busy": ["not_allowed", "Wait for the running turn."],
            "error-desk-update": ["failed", "Update Pinpoint on your computer"] }[threadId];
            if (problem) return { ok: false, threadId, code: problem[0], error: problem[1] };
            if (threadId === "error-uncertain") return { ok: true, threadId, delivered: "sample" };
            const snapshot = await this.live(threadId);`)
          .replace('    const saved = this.drafts.get(threadId);', `    if (threadId === "error-earlier-notes") return {
            threadId, sourceMessageId: threadId + "-output", sourceVersion: "hash-older",
            notes: [{ pointId: "p1", verdict: "note", text: "Keep the fallback until tests pass." }],
            seen: [], updatedAt: new Date().toISOString(),
          };
            const saved = this.drafts.get(threadId);`)
          .replace(/(  edit\([^\n]+\{\n)/, '$1' + `    if (threadId === "error-draft-changed" || threadId === "error-open-gmail")
            return Promise.resolve({ ok: false, pointId, before: "", error: threadId === "error-draft-changed" ? "Draft changed. Review it again." : "Open this draft in Gmail." });
          `)
          .replace('    if (purpose === "steer")', `    if (context?.threadId?.startsWith("error-"))
            return Promise.resolve({ text: purpose === "note" ? "Change the handoff to noon." : "Keep the fallback until tests pass." });
            if (purpose === "steer")`);
      }
      if (!actual || !id.endsWith("/src/thread-sample.ts")) return;
      const a = code.indexOf("export const SAMPLE_AGENT_OUTPUT");
      const b = code.indexOf("export const SAMPLE_AGENT_REPLY");
      assert.ok(a >= 0 && b > a);
      // Only this loopback dev server sees the supplied text. Not written to a bundle, log, or public fixture.
      const overrides = {
        SAMPLE_AGENT_OUTPUT: actual,
        SAMPLE_THREAD_TITLE: "Release manifest review",
        SAMPLE_THREAD_NOTE: "Add a negative test for a local origin.",
        SAMPLE_THREAD_STEER: "Keep the local simulator check separate.",
        SAMPLE_THREAD_PROGRESS: ["Sample: checking the manifest", "Checking the packaged allow-list", "Checking local development still works"],
        SAMPLE_THREAD_STEERED: ["Sample: captured your steer", "Checking the simulator separately"],
        SAMPLE_AGENT_REPLY: "# Release checks\nThe sample pack uses only the cloud origin. A separate local simulator check remains in the plan.\n\nThis is simulated. No package was released.",
      };
      return code.slice(0, a).split("\n").filter(line => !Object.keys(overrides).some(key => line.startsWith("export const " + key + " "))).join("\n") +
        "\n" + Object.entries(overrides).map(([key, value]) => `export const ${key} = ${JSON.stringify(value)};`).join("\n");
    },
  }] : [],
});
const temp = await mkdtemp(join(tmpdir(), "pinpoint-even-check-"));
const app = join(temp, "Pinpoint Simulator Check.app");
const processName = join(app, "Contents/MacOS/evenhub-simulator");
const appArgs = { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" };
const socket = portServer();
await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const origin = `http://127.0.0.1:${port}`;
let simulatorPid;

function listening() {
  try {
    const owners = execFileSync("/usr/sbin/lsof", ["-t", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], appArgs).trim().split(/\s+/);
    for (const owner of owners) {
      const args = execFileSync("/bin/ps", ["-p", owner, "-o", "args="], appArgs);
      if (args.includes(basename(temp)) && args.includes(`--automation-port ${port}`)) return Number(owner);
    }
  } catch { /* the port may not be listening yet */ }
}
async function api(path, body) {
  const response = await fetch(origin + path, {
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(3_000),
  });
  assert.ok(response.ok, `${path}: ${response.status}`);
  return response;
}

let cursor;
let latest = "";
let ready = false;
const last = () => latest;
async function peek() {
  const { entries } = await (await api(cursor === undefined ? "/api/console" : `/api/console?since_id=${cursor}`)).json();
  for (const entry of entries ?? []) {
    cursor = Math.max(cursor ?? -1, entry.id);
    if (entry.message?.startsWith("[pinpoint simulator] ")) latest = entry.message;
    if (entry.message === "[pinpoint] ready") ready = true;
    assert.ok(!entry.message?.startsWith("[uncaught]") && !entry.message?.startsWith("[unhandledrejection]"), "simulator JavaScript error");
  }
  return latest;
}
const screen = name => new RegExp(`screen=${name} `);
async function until(pattern, timeout = 14_000) {
  const deadline = Date.now() + timeout;
  while (!pattern.test(await peek())) {
    if (Date.now() > deadline) throw new Error(`Expected ${pattern}, saw ${last()}`);
    await wait(180);
  }
  return last();
}
async function input(action) {
  await api("/api/input", { action });
  await wait(action === "double_click" ? 450 : action === "click" ? 400 : 320);
}
async function shot(name, icons = false, folder = out) {
  await wait(115);
  const png = Buffer.from(await (await api("/api/screenshot/glasses")).arrayBuffer());
  assert.equal(png.readUInt32BE(16), 576);
  assert.equal(png.readUInt32BE(20), 288);
  if (icons) {
    assert.ok(maxAlphaIn(png, { x: 16, y: 6, width: 55, height: 28 }) > 0, "service icon must be visible");
    assert.ok(maxAlphaIn(png, { x: 18, y: 252, width: 26, height: 28 }) > 0, "gesture icons must be visible");
  }
  await writeFile(join(folder, name + ".png"), compositeGlassesPng(png));
  return png;
}

async function errors() {
  const order = ["approve-used", "missing-version", "desk-update", "busy", "uncertain", "draft-changed", "open-gmail", "earlier-notes"];
  async function backToInbox() {
    for (let i = 0; i < 4 && !screen("inbox").test(await peek()); i++) await input("double_click");
    await until(screen("inbox"));
  }
  async function open(name) {
    await backToInbox();
    const focus = new RegExp(`focus=error-${name} `);
    const from = /focus=error-([\w-]+) /.exec(await peek())?.[1];
    const direction = order.indexOf(name) >= order.indexOf(from) ? "down" : "up";
    for (let i = 0; i < order.length && !focus.test(await peek()); i++) await input(direction);
    await until(focus);
    await input("click");
    await until(screen("reader"));
  }
  async function decide() {
    for (let i = 0; i < 6 && !screen("decision").test(await peek()); i++) await input("down");
    await until(screen("decision"));
  }
  await open("missing-version");
  await decide();
  await shot("missing-version", true, errorsFolder);

  for (const name of ["approve-used", "desk-update", "busy", "uncertain"]) {
    await open(name);
    await decide();
    await input("click");
    await until(screen("countdown"));
    await until(/screen=message .*message=error/);
    await shot(name, true, errorsFolder);
  }
  for (const name of ["draft-changed", "open-gmail"]) {
    await open(name);
    await input("click");
    await until(screen("sentence"));
    await input("click");
    await until(/screen=sentence .*editError=true/);
    await shot(name, true, errorsFolder);
  }
  await open("earlier-notes");
  await decide();
  await input("down");
  await input("down");
  await input("click");
  await until(screen("older-notes"));
  await shot("earlier-notes", true, errorsFolder);
  console.log("Official simulator: all eight offline error/version screens captured.");
}

try {
  await vite.listen();
  const installed = require.resolve("@evenrealities/sim-darwin-arm64/bin/evenhub-simulator");
  // Launch the unmodified binary in a task-owned background app; leave existing native apps alone.
  await mkdir(join(app, "Contents/MacOS"), { recursive: true });
  await cp(installed, processName, { preserveTimestamps: true });
  await writeFile(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>evenhub-simulator</string>
  <key>CFBundleIdentifier</key><string>local.pinpoint.simulatorcheck</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>`);
  const url = `${vite.resolvedUrls.local[0]}?mock=1&sample=1&simcheck=1`;
  execFileSync("/usr/bin/open", ["-gn", "-a", app, "--args", "--automation-port", String(port), "--no-glow", url], appArgs);
  for (let i = 0; i < 80 && !simulatorPid; i++) {
    await wait(200);
    simulatorPid = listening();
  }
  assert.ok(simulatorPid, "official simulator did not start its automation endpoint");
  await until(recipientsOnly ? /screen=inbox .*focus=recipient-0/ : errorsOnly ? /screen=inbox .*focus=error-approve-used/ : /screen=inbox .*focus=flight-price/);
  for (let i = 0; i < 40 && !ready; i++) { await wait(180); await peek(); }
  assert.ok(ready, "SDK event handler did not attach");
  await wait(475);
  if (recipientsOnly) {
    for (const name of ["you", "long-address"]) {
      await input("click");
      await until(screen("reader"));
      await input("down");
      await until(screen("decision"));
      await shot(name + "-send-choice", false, recipientsFolder);
      await input("click");
      await until(screen("countdown"));
      await shot(name + "-countdown", false, recipientsFolder);
      await input("click");
      await until(screen("decision"));
      await input("double_click");
      await input("double_click");
      await until(screen("inbox"));
      if (name === "you") await input("down");
    }
    console.log("Official simulator captured four recipient frames in", recipientsFolder);
  } else if (errorsOnly) {
    await errors();
  } else {
    if (!codeOnly && !timing && !jumpOnly) await shot("inbox");
    await input("down");
    await peek();
    await until(/screen=inbox .*focus=sample-import-review/);
    await input("click");
    await until(screen("outline"));
    if (!timing && !codeOnly && !jumpOnly) await shot("outline", true);
    if (jumpOnly) {
      await input("down");
      await input("down");
      await shot("outline-selected", true);
      await input("click");
      await until(/screen=reader .*page=8\/14 /);
      for (let i = 0; i < 8 && !screen("decision").test(await peek()); i++) await input("down");
      await until(screen("decision"));
      await shot("decision-skipped", true);
      console.log("Official simulator: two swipes and one tap jumped to Recommendation; decision disclosed skipped pages.");
    } else {
    await until(screen("reader"));
    if (timing) {
      const start = Date.now();
      let lastTrace = "";
      while (Date.now() - start < 410_000) {
        const trace = await peek();
        if (trace !== lastTrace) console.log(((Date.now() - start) / 1000).toFixed(1), trace);
        lastTrace = trace;
        if (screen("decision").test(trace)) break;
        await wait(1_000);
      }
      assert.match(last(), screen("decision"));
      await shot("timed-decision", true);
    } else if (codeOnly) {
      for (let i = 0; i < 12 && !/detail=code/.test(await peek()); i++) await input("down");
      await until(/screen=reader .*detail=code/);
      await shot("code-summary", true);
      await input("click");
      await until(screen("source"));
      await shot("code", true);
      console.log("Official simulator: code summary and full code captured.");
    } else {
      const visible = await shot("footer-visible", true);
      await until(/screen=reader .*page=1\/14 .*footer=0/);
      const hidden = await shot("footer-hidden");
      const body = frame => decodeGlassesPng(frame).pixels.subarray(48 * 576 * 4, 234 * 576 * 4);
      assert.ok(body(visible).equals(body(hidden)), "hiding the footer leaves the reading text in the same pixels");
      const total = Number(/page=1\/(\d+)/.exec(last())?.[1]);
      assert.equal(total, 14);
      for (let i = 1; i <= total; i++) {
        await until(new RegExp(`screen=reader .*page=${i}/${total} `));
        await shot(`page-${String(i).padStart(2, "0")}`, false, pageFolder);
        if (i === 9) {
          await input("click");
          await until(screen("sentence"));
          const anchor = new RegExp(`screen=sentence anchor=${targetAt}-${targetAt + target.length} page=9/${total} `);
          for (let j = 0; j < 5 && !anchor.test(await peek()); j++) await input("down");
          await until(anchor);
          await shot("sentence-highlighted", true);
          await input("click");
          await until(/screen=sentence .*notes=1 voice=false/);
          await shot("note-pinned", true);
          await input("double_click");
          await until(new RegExp(`screen=reader .*page=9/${total} `));
        }
        await input("down");
      }
      await until(screen("decision"));
      await shot("decision", true);
      await input("click");
      await until(screen("countdown"));
      await until(/screen=live .*confirmed=true/);
      await shot("live", true);
      await input("click");
      await until(screen("message"));
      await until(screen("countdown"));
      await shot("steer-countdown", true);
      await until(/screen=live .*reply=true/, 24_000);
      await shot("new-reply", true);
      await input("click");
      await until(/screen=reader .*page=1\//);
      for (let i = 0; i < 8 && !screen("decision").test(await peek()); i++) await input("down");
      await until(screen("decision"));
      await shot("decision-report", true);
      await input("double_click");
      await until(screen("reader"));
      await input("double_click");
      await until(screen("inbox"));
      for (let i = 0; i < 20 && !/focus=sample-import-tests/.test(await peek()); i++) await input("down");
      await until(/screen=inbox .*focus=sample-import-tests/);
      await shot("working-inbox");
      console.log(`Official simulator: ${total} rehearsal pages, exact sentence, pinned note, decision, Live, steer undo, and fresh reply captured.`);
  }
  }
  }
} finally {
  // Stop only our launch. If it did not reach the listener, look for the task-owned app path.
  let owned = simulatorPid ? [simulatorPid] : [];
  if (!owned.length) {
    try {
      owned = execFileSync("/bin/ps", ["-ax", "-o", "pid=,args="], appArgs).split("\n")
        .filter(line => line.includes(processName) && line.includes(`--automation-port ${port}`))
        .map(line => Number(line.trim().split(/\s+/)[0]));
    } catch { /* no process to stop */ }
  }
  for (const pid of owned) {
    try {
      const args = execFileSync("/bin/ps", ["-p", String(pid), "-o", "args="], appArgs);
      if (args.includes(basename(temp)) && args.includes(`--automation-port ${port}`)) process.kill(pid);
    } catch { /* already stopped */ }
  }
  await vite.close();
  await rm(temp, { recursive: true, force: true });
}
