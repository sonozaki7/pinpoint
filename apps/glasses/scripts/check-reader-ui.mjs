// Drive both the offline device flow and the local HTTP-client responses through the real app.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({ server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
  const makePage = async context => {
    const page = context ? await context.newPage() : await browser.newPage({ viewport: { width: 390, height: 900 } });
    page.setDefaultTimeout(10_000);
    await page.clock.install();
    await page.addInitScript(() => {
      localStorage.setItem("pinpoint.icons", "on");
      window.__calls = [];
      window.flutter_inappwebview = { callHandler: async (_handler, raw) => {
        const message = JSON.parse(raw);
        window.__calls.push(message);
        if (message.method === "getDeviceInfo") return { status: { isWearing: true } };
        if (message.method === "createStartUpPageContainer" || message.method === "updateImageRawData") return 0;
        return true;
      } };
    });
    return page;
  };
  const screen = (page, name) => page.locator(`.glasses[data-screen="${name}"]`).waitFor();
  const head = page => page.locator("#glasses-head").innerText();
  const body = page => page.locator("#glasses-pane").innerText();
  const press = async (page, key) => { await page.keyboard.press(key); await page.clock.runFor(400); };
  const text = (page, selector, find) => page.locator(selector).filter({ hasText: find }).waitFor();

  const sample = await makePage();
  await sample.goto(`${base}?mock=1&sample=1`);
  await sample.locator("#developer-controls").evaluate(node => node.open = true);
  await sample.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
  await sample.evaluate(() => window.pinpoint.simulateWear(true));
  await sample.locator("#glasses-list li").filter({ hasText: "Import retry plan" }).click();
  await screen(sample, "outline");
  await sample.clock.runFor(4_200);
  await screen(sample, "reader");
  assert.match(await head(sample), /Page 1\/\d+ · Auto/);
  const first = await body(sample);
  const details = sample.locator("#source-links");
  assert.equal(await details.evaluate(node => node.open), false);
  assert.equal(await sample.locator("#source-link-list dd").count(), 0);
  await details.locator("summary").click();
  await text(sample, "#source-link-list", "https://example.com/");
  assert.doesNotMatch(await body(sample), /example\.com/);
  await details.locator("summary").click();
  await sample.locator("#source-link-list dd").first().waitFor({ state: "detached" });
  // Keyboard shortcuts run on the preview, not the details control.
  await sample.locator("body").click({ position: { x: 2, y: 2 } });
  // Both the keyboard and button menu use the same pause path.
  await press(sample, "h");
  assert.match(await head(sample), /Paused/);
  await sample.clock.fastForward(60_000);
  assert.equal(await body(sample), first);
  await press(sample, "h");
  assert.match(await head(sample), /Paused/);
  await press(sample, "Enter");
  await screen(sample, "sentence");
  assert.ok(await sample.locator(".reader-line.highlight").count());
  await press(sample, "Enter");
  await sample.clock.runFor(1_750);
  await text(sample, "#glasses-pane", "You said:");
  await press(sample, "Escape");
  await screen(sample, "reader");
  const pageCount = Number(/Page \d+\/(\d+)/.exec(await head(sample))[1]);
  for (let i = 0; i < pageCount; i++) {
    if (await sample.locator('.glasses[data-screen="decision"]').count()) break;
    await press(sample, "ArrowDown");
  }
  await screen(sample, "decision");
  assert.match(await body(sample), /> Send 1 change/);
  assert.doesNotMatch(await body(sample), /Approve/);
  assert.ok(await sample.evaluate(() => window.__calls.some(c => c.method === "updateImageRawData" && c.data.containerName === "ico-gestures1")));
  assert.ok(await sample.evaluate(() => window.__calls.some(c => c.method === "updateImageRawData" && c.data.containerName === "ico-lead")));
  for (const width of [320, 390, 1440]) {
    await sample.setViewportSize({ width, height: 900 });
    const widths = await sample.evaluate(() => [...document.querySelectorAll(".glasses, #glasses-pane, #glasses-footer")]
      .map(node => [node.clientWidth, node.scrollWidth]));
    assert.ok(widths.every(([client, scroll]) => scroll <= client), `reader content and gestures fit at ${width}px`);
  }
  await press(sample, "Enter");
  await screen(sample, "countdown");
  await sample.clock.runFor(5_200);
  await screen(sample, "live");
  await text(sample, "#glasses-pane", "Sample: changes sent");
  await sample.close();
  const freshSample = await makePage();
  await freshSample.goto(`${base}?mock=1&sample=1`);
  await freshSample.locator("#developer-controls").evaluate(node => node.open = true);
  await freshSample.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
  await freshSample.evaluate(() => window.pinpoint.simulateWear(true));
  await screen(freshSample, "inbox");
  await press(freshSample, "c");
  await screen(freshSample, "task");
  await press(freshSample, "Enter");
  await text(freshSample, "#glasses-pane", "Start:");
  await press(freshSample, "Enter");
  await text(freshSample, "#glasses-pane", "Started");
  await freshSample.close();

  // Deliberate contract responses for races: this host is never a real thread or an account.
  const page = await makePage();
  const plan = await readFile(new URL("../test/rehearsal-plan.md", import.meta.url), "utf8");
  let version = "first";
  let runFinished = false;
  let liveCalls = 0;
  const writes = [];
  const messageKeys = [];
  let replyAttempts = 0;
  const lastTime = new Date().toISOString();
  const item = { threadId: "thread-a", title: "Test proposal", project: "Test", attention: "plan", app: "t3",
    summary: "plan", updatedAt: lastTime, deckReady: true, pointCount: 1, draftNotes: 0 };
  await page.route("**/api/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, OPTIONS" };
    const ok = (data, status = 200) => route.fulfill({ json: data, status, headers });
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    switch (path) {
      case "/api/inbox": return ok({ items: [item, { ...item, threadId: "thread-b", kind: "working", runId: "run-old", startedAt: lastTime, title: "Test run" }] });
      case "/api/health": return ok({ mode: "live" });
      case "/api/deck/thread-a":
        return ok({ ...item, sourceMessageId: "latest-message", sourceVersion: version, headline: "Test plan", sourceText: version === "first" ? plan : "New version says test imports first.", points: [], splitter: "test", createdAt: lastTime });
      case "/api/review/thread-a":
        return ok({ threadId: "thread-a", sourceMessageId: "latest-message", sourceVersion: version, notes: [], seen: [], updatedAt: lastTime });
      case "/api/thread/thread-b/live":
        liveCalls++;
        return ok({ threadId: "thread-b", title: "Test run", state: runFinished ? "idle" : "working", runId: runFinished ? undefined : "run-old",
          startedAt: lastTime, progress: ["Checking a retry"], updatedAt: lastTime });
      case "/api/voice":
        return ok({ text: "Do not touch the export path." });
      case "/api/thread/thread-a/message":
        writes.push(req.postDataJSON());
        messageKeys.push(req.headers()["idempotency-key"]);
        version = "fresh";
        return ok({ ok: false, threadId: "thread-a", code: "changed" }, 409);
      case "/api/thread/thread-b/message": {
        const message = req.postDataJSON();
        writes.push(message);
        messageKeys.push(req.headers()["idempotency-key"]);
        if (message.intent === "steer") {
          runFinished = true;
          return ok({ ok: false, threadId: "thread-b", code: "run_finished" }, 409);
        }
        if (++replyAttempts === 1) return route.abort("connectionreset");
        return ok({ ok: true, threadId: "thread-b", delivered: "t3", mode: "queued" });
      }
      default: return ok({ error: "unexpected test route" }, 404);
    }
  });
  await page.goto(base);
  await page.locator("#developer-controls").evaluate(node => node.open = true);
  await page.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
  await page.evaluate(() => window.pinpoint.simulateWear(true));
  await page.locator("#glasses-list li").filter({ hasText: "Test proposal" }).click();
  await screen(page, "outline");
  assert.match(await body(page), /Recommendation/);
  await page.clock.runFor(4_200);
  await screen(page, "reader");
  assert.match(await head(page), /Page 1\/14/);
  // runFor fires each due timer; fastForward deliberately skips intermediate timer firings.
  await page.clock.runFor(225_000);
  await screen(page, "decision");
  assert.equal(writes.length, 0, "reading all 14 pages to the end has no writes");
  await press(page, "Enter");
  await screen(page, "countdown");
  await page.clock.runFor(5_200);
  await screen(page, "reader");
  assert.deepEqual(writes[0], { intent: "approve", expectedMessageId: "latest-message", expectedSourceVersion: "first" });
  assert.match(await body(page), /New version says test imports first/);
  assert.match(await body(page), /New output\. Read it first\./);
  await press(page, "Escape");
  await screen(page, "inbox");
  await page.locator("#glasses-list li").filter({ hasText: "Test run" }).click();
  await screen(page, "live");
  await text(page, "#glasses-pane", "Checking a retry");
  assert.equal(liveCalls, 1);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(10_000);
  assert.equal(liveCalls, 1, "hidden app sends no Live polls");
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.runFor(400);
  assert.equal(liveCalls, 2, "visible app resumes Live polling");
  const osEvent = async eventType => page.evaluate(eventType => window._listenEvenAppMessage({
    type: "listen_even_app_data", method: "evenHubEvent", data: { type: "sysEvent", jsonData: { eventType } },
  }), eventType);
  await osEvent(4); // foreground overlay covers Pinpoint
  await page.clock.fastForward(6_000);
  assert.equal(liveCalls, 2, "native overlay suspends polling");
  await osEvent(5); // overlay gives Pinpoint the display back
  await page.clock.runFor(400);
  assert.equal(liveCalls, 3, "closing the native overlay restarts polling");

  await press(page, "Enter");
  await screen(page, "message");
  await press(page, "Enter"); // manual stop stands in for the silence event in this host stub
  await screen(page, "countdown");
  assert.match(await body(page), /Do not touch the export path/);
  await page.clock.runFor(5_200);
  await screen(page, "message");
  assert.deepEqual(writes[1], { intent: "steer", text: "Do not touch the export path.", expectedRunId: "run-old" });
  assert.match(await body(page), /Do not touch the export path/);
  await page.clock.fastForward(12_000);
  assert.equal(writes.length, 2, "late steer never turns into a reply automatically");
  await press(page, "Enter");
  await screen(page, "countdown");
  await page.clock.runFor(5_200);
  await screen(page, "message");
  await text(page, "#glasses-head", "Send unconfirmed. Check T3.");
  assert.deepEqual(writes[2], { intent: "reply", text: "Do not touch the export path." });
  assert.notEqual(messageKeys[2], messageKeys[1], "changing from steer to deliberate reply starts a distinct send");
  assert.match(messageKeys[2], /^[a-f0-9-]{36}$/);
  await press(page, "Enter");
  await page.clock.runFor(5_200);
  await screen(page, "message");
  assert.equal(writes.length, 3, "uncertain reply never offers a new send");
  assert.match(await body(page), /Do not touch the export path/);
  await page.close();
  // A T3 note is visible while its background save is still in flight.
  const pendingContext = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const pendingPage = await makePage(pendingContext);
  let releaseVoice;
  const voiceBarrier = new Promise(resolve => { releaseVoice = resolve; });
  let releaseNote;
  const noteBarrier = new Promise(resolve => { releaseNote = resolve; });
  const pendingThread = { ...item, threadId: "save-pending", title: "Pending review test", attention: "report" };
  let pendingDraft = { threadId: pendingThread.threadId, sourceMessageId: "seen-message", sourceVersion: "seen-version",
    notes: [], seen: [], updatedAt: lastTime };
  let hangAfterSend;
  const pendingWrites = [];
  const taskWrites = [];
  await pendingPage.context().route("**/api/**", async route => {
    const req = route.request();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, PUT, POST, OPTIONS" };
    const ok = (json, status = 200) => route.fulfill({ json, status, headers });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    switch (new URL(req.url()).pathname) {
      case "/api/health": return ok({ mode: "live" });
      case "/api/inbox": return ok({ items: [pendingThread] });
      case "/api/deck/save-pending": return ok({ ...pendingThread, ...pendingDraft, points: [], createdAt: lastTime,
        splitter: "test", headline: "Saved later", sourceText: "The queue drops old entries." });
      case "/api/voice": await voiceBarrier; return ok({ text: "Keep the old entries." });
      case "/api/review/save-pending":
        if (req.method() === "PUT") {
          await noteBarrier;
          return ok({ ...req.postDataJSON(), revision: "visible-note-revision" });
        }
        return ok(pendingDraft);
      case "/api/review/save-pending/send":
        pendingWrites.push({ input: req.postDataJSON(), key: req.headers()["idempotency-key"] });
        if (hangAfterSend) await hangAfterSend;
        return ok({ ok: false, delivered: "t3", error: "Gateway unavailable after accepting the request" }, 502);
      case "/api/task":
        taskWrites.push({ text: req.postDataJSON().text, key: req.headers()["idempotency-key"] });
        return ok({ error: "Gateway error after starting" }, 504);
      case "/api/thread/save-pending/live":
        return ok({ threadId: pendingThread.threadId, title: pendingThread.title, state: "working", progress: [], updatedAt: lastTime });
      default: return ok({}, 404);
    }
  });
  await pendingPage.goto(base);
  await pendingPage.locator("#developer-controls").evaluate(node => node.open = true);
  await pendingPage.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
  await pendingPage.evaluate(() => window.pinpoint.simulateWear(true));
  await pendingPage.locator("#glasses-list li").filter({ hasText: pendingThread.title }).click();
  await screen(pendingPage, "reader");
  await press(pendingPage, "Enter");
  await press(pendingPage, "Enter");
  await press(pendingPage, "Enter");
  await text(pendingPage, "#glasses-pane", "Working");
  const visible = async value => pendingPage.evaluate(value => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  await visible("hidden");
  releaseVoice();
  await screen(pendingPage, "sentence");
  await visible("visible");
  await text(pendingPage, "#glasses-pane", "Keep the old entries.");
  await press(pendingPage, "Escape");
  await press(pendingPage, "ArrowDown");
  await screen(pendingPage, "decision");
  await press(pendingPage, "Enter");
  await text(pendingPage, "#glasses-pane", "Saving notes...");
  await pendingPage.clock.runFor(6_000);
  await screen(pendingPage, "decision");
  assert.deepEqual(pendingWrites, []);
  releaseNote();
  await screen(pendingPage, "countdown");
  assert.match(await head(pendingPage), /Sending in 5/);
  let hold = await pendingPage.evaluate(async () => {
    const scope = Object.keys(localStorage).find(key => key.endsWith("send-journal-v1")) ??
      "pinpoint.note-history:local-desk:send-journal-v1";
    let acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    void navigator.locks.request(scope, () => { acquired(); return new Promise(resolve => { window.__unlockSend = resolve; }); });
    await ready;
    return scope;
  });
  assert.match(hold, /send-journal-v1$/);
  await pendingPage.clock.runFor(5_200);
  await pendingPage.evaluate(() => { window.pinpoint.simulateWear(false); window.pinpoint.simulateWear(true); window.__unlockSend(); });
  await pendingPage.clock.runFor(1_000);
  assert.deepEqual(pendingWrites, [], "wear interruption cannot revive a send waiting for the cross-tab lock");
  await screen(pendingPage, "decision");
  await press(pendingPage, "Enter");
  await screen(pendingPage, "countdown");
  await pendingPage.clock.runFor(5_200);
  await screen(pendingPage, "decision");
  await text(pendingPage, "#glasses-pane", "Send unconfirmed. Check T3.");
  assert.equal(pendingWrites.length, 1);
  assert.deepEqual(pendingWrites[0].input, { sourceVersion: "seen-version", revision: "visible-note-revision" });
  assert.match(pendingWrites[0].key, /^[a-f0-9-]{36}$/);
  assert.doesNotMatch(await body(pendingPage), /Send 1 change|Try again/);

  const reopenPending = async (page = pendingPage) => {
    await page.locator("#developer-controls").evaluate(node => node.open = true);
    await page.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
    await page.evaluate(() => window.pinpoint.simulateWear(true));
    await page.locator("#glasses-list li").filter({ hasText: pendingThread.title }).click();
    await screen(page, "reader");
  };
  await pendingPage.reload();
  await reopenPending();
  await press(pendingPage, "ArrowDown");
  await screen(pendingPage, "decision");
  await text(pendingPage, "#glasses-pane", "Send unconfirmed. Check T3.");
  assert.doesNotMatch(await body(pendingPage), /Send 1 change/);
  const peer = await makePage(pendingPage.context());
  await peer.goto(base);
  await reopenPending(peer);
  await press(peer, "ArrowDown");
  await screen(peer, "decision");
  await text(peer, "#glasses-pane", "Send unconfirmed. Check T3.");
  assert.doesNotMatch(await body(peer), /Send 1 change/);
  assert.equal(pendingWrites.length, 1);
  await peer.close();

  // A fresh source can be reviewed. Reload after its POST left, before any response returned.
  pendingDraft = { ...pendingDraft, sourceVersion: "second-version" };
  await pendingPage.reload();
  await reopenPending();
  await press(pendingPage, "Enter");
  await press(pendingPage, "Enter");
  await press(pendingPage, "Enter");
  await text(pendingPage, "#glasses-pane", "Keep the old entries.");
  await press(pendingPage, "Escape");
  await press(pendingPage, "ArrowDown");
  await screen(pendingPage, "decision");
  let releaseSend;
  hangAfterSend = new Promise(resolve => { releaseSend = resolve; });
  await press(pendingPage, "Enter");
  await screen(pendingPage, "countdown");
  const left = pendingPage.waitForRequest(req => req.url().endsWith("/send"));
  await pendingPage.clock.runFor(5_200);
  assert.equal((await left).postDataJSON().sourceVersion, "second-version");
  await pendingPage.reload();
  releaseSend();
  await reopenPending();
  await press(pendingPage, "ArrowDown");
  await screen(pendingPage, "decision");
  await text(pendingPage, "#glasses-pane", "Send unconfirmed. Check T3.");
  assert.equal(pendingWrites.length, 2, "reload while in flight does not create a new request");
  assert.notEqual(pendingWrites[0].key, pendingWrites[1].key);
  await press(pendingPage, "Escape");
  await press(pendingPage, "Escape");
  await screen(pendingPage, "inbox");
  const speakTask = async () => {
    await press(pendingPage, "c");
    await screen(pendingPage, "task");
    await text(pendingPage, "#glasses-pane", "What should I start?");
    await press(pendingPage, "Enter");
  };
  await speakTask();
  await text(pendingPage, "#glasses-pane", "Start: Keep the old entries.");
  await press(pendingPage, "Enter");
  await text(pendingPage, "#glasses-pane", "Send unconfirmed. Check the app.");
  await text(pendingPage, "#glasses-pane", "Keep the old entries.");
  assert.doesNotMatch(await pendingPage.locator("#glasses-footer").innerText(), /Try again/i);
  await press(pendingPage, "Escape");
  await screen(pendingPage, "inbox");
  await speakTask();
  await text(pendingPage, "#glasses-pane", "Send unconfirmed. Check the app.");
  await press(pendingPage, "Enter");
  assert.equal(taskWrites.length, 1);
  assert.match(taskWrites[0].key, /^[a-f0-9-]{36}$/);
  await pendingContext.close();

  // Live Gmail route shapes, without a real account, across a real page reload.
  // Empty Notion approval must re-read the exact review without overwriting
  // notes, and the desk must receive the revision that was visible at start.
  const notion = await makePage();
  const notionId = "notion:approval";
  const notionSource = "The first section is ready.";
  const notionItem = { ...item, title: "Notion approval probe", app: "notion", threadId: notionId, attention: "report" };
  let notionNotes = [], notionRevision = "before", notionPuts = 0;
  const notionSends = [];
  await notion.route("**/api/**", async route => {
    const req = route.request();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, PUT, POST, OPTIONS" };
    const ok = (json, status = 200) => route.fulfill({ json, status, headers });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    switch (decodeURIComponent(new URL(req.url()).pathname)) {
      case "/api/health": return ok({ mode: "live" });
      case "/api/inbox": return ok({ items: [notionItem] });
      case `/api/deck/${notionId}`: return ok({ ...notionItem, headline: notionItem.title, sourceText: notionSource,
        sourceMessageId: "notion-answer", sourceVersion: "notion-copy", points: [], splitter: "test", createdAt: lastTime });
      case `/api/review/${notionId}`:
        if (req.method() === "PUT") notionPuts++;
        return ok({ threadId: notionId, sourceMessageId: "notion-answer", sourceVersion: "notion-copy",
          notes: notionNotes, seen: [], revision: notionRevision, updatedAt: lastTime });
      case `/api/review/${notionId}/send`:
        notionSends.push(req.postDataJSON());
        return ok({ ok: false, delivered: "notion", code: "changed", error: "Output changed. Review it again." }, 409);
      default: return ok({}, 404);
    }
  });
  await notion.goto(base);
  await notion.locator("#developer-controls").evaluate(node => node.open = true);
  await notion.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
  await notion.evaluate(() => window.pinpoint.simulateWear(true));
  await notion.locator("#glasses-list li").filter({ hasText: notionItem.title }).click();
  await screen(notion, "reader");
  await press(notion, "ArrowDown");
  await screen(notion, "decision");
  // Simulate a second device saving after open and before Send.
  const peerNote = { pointId: `s:0-${notionSource.length}`, quote: notionSource, verdict: "object", text: "Please check the diagram." };
  notionNotes = [peerNote];
  notionRevision = "peer";
  await press(notion, "Enter");
  await text(notion, "#glasses-pane", "Saved notes found. Not sent.");
  assert.deepEqual(notionSends, []);
  assert.equal(notionPuts, 0);
  await notion.reload();
  notionNotes = [];
  notionRevision = "confirmed-empty";
  await notion.locator("#developer-controls").evaluate(node => node.open = true);
  await notion.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
  await notion.evaluate(() => window.pinpoint.simulateWear(true));
  await notion.locator("#glasses-list li").filter({ hasText: notionItem.title }).click();
  await screen(notion, "reader");
  await press(notion, "ArrowDown");
  await screen(notion, "decision");
  await press(notion, "Enter");
  await screen(notion, "countdown");
  notionNotes = [peerNote];
  notionRevision = "changed-during-undo";
  await notion.clock.runFor(5_200);
  await screen(notion, "decision");
  assert.deepEqual(notionSends, [{ sourceVersion: "notion-copy", revision: "confirmed-empty" }]);
  assert.equal(notionPuts, 0);
  await notion.close();

  const mail = await makePage();
  const draftId = "gmail:test-handoff";
  const mailItem = { ...item, threadId: draftId, title: "Test mail draft", app: "gmail", attention: "report" };
  const original = "We can hand off at five.";
  const replacement = "We can hand off at noon.";
  let transcript = "Say we can hand off at noon.";
  let mailVersion = "draft-v1";
  let editError = "changed";
  let sendCalls = 0;
  let sendError = "gmail_format";
  let serverRevision = "saved-edit";
  let failSave = false;
  let saveBarrier;
  let revisionConflict = false;
  let remoteDraft;
  await mail.route("**/api/**", async route => {
    const req = route.request();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, PUT, POST, OPTIONS" };
    const ok = (json, status = 200) => route.fulfill({ json, status, headers });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    switch (decodeURIComponent(new URL(req.url()).pathname)) {
      case "/api/health": return ok({ mode: "live" });
      case "/api/inbox": return ok({ items: [mailItem] });
      case `/api/deck/${draftId}`: return ok({ ...mailItem, sourceMessageId: "wire-draft", sourceVersion: mailVersion,
        sourceText: original, recipient: "you", headline: "Handoff", points: [{ id: "p1", index: 1, kind: "draft",
          glance: "Handoff", quote: original }], splitter: "test", createdAt: lastTime });
      case `/api/review/${draftId}`:
        if (req.method() === "PUT") {
          if (saveBarrier) await saveBarrier;
          if (failSave) return ok({ error: "Save did not complete", code: "save_failed" }, 503);
          return ok({ ...req.postDataJSON(), revision: "saved-note" });
        }
        return ok(remoteDraft ?? { threadId: draftId, sourceMessageId: "wire-draft", sourceVersion: mailVersion, revision: "empty-mail", notes: [], seen: [], updatedAt: lastTime });
      case "/api/voice": return ok({ text: transcript });
      case `/api/edit/${draftId}`:
        assert.deepEqual(req.postDataJSON(), { pointId: "p1", text: transcript, quote: original, sourceMessageId: "wire-draft", sourceVersion: mailVersion });
        return ok(editError ? { ok: false, pointId: "p1", before: original, code: editError, error: "Provider detail must not drive display" } :
          { ok: true, pointId: "p1", before: original, after: replacement, method: "say", revision: "saved-edit" });
      case `/api/review/${draftId}/send`:
        sendCalls++;
        assert.deepEqual(req.postDataJSON(), { sourceVersion: mailVersion, revision: "saved-edit" });
        revisionConflict = req.postDataJSON().revision !== serverRevision;
        return ok({ ok: false, delivered: "gmail", code: revisionConflict ? "changed" : sendError,
          error: "Provider detail must not drive display" });
      default: return ok({ code: "not_found", error: "Unexpected test route" }, 404);
    }
  });
  const openMail = async () => {
    await mail.locator("#glasses-list li").filter({ hasText: mailItem.title }).click();
    await screen(mail, "reader");
  };
  const talkOnDraft = async () => {
    await press(mail, "Enter");
    await screen(mail, "sentence");
    await press(mail, "Enter");
    await press(mail, "Enter");
  };
  const toDecision = async () => {
    await press(mail, "ArrowDown");
    await screen(mail, "decision");
  };
  const noMailSend = async () => {
    assert.doesNotMatch(await body(mail), /> Send (edited )?email|Check the thread/);
    await text(mail, "#glasses-pane", "Send unconfirmed. Check Gmail.");
  };
  const mailPreviewReady = async () => {
    await mail.locator("#developer-controls").evaluate(node => node.open = true);
    await mail.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
    await mail.evaluate(() => window.pinpoint.simulateWear(true));
    await screen(mail, "inbox");
  };
  await mail.goto(base);
  await mailPreviewReady();
  await openMail();
  let releaseSave;
  saveBarrier = new Promise(resolve => { releaseSave = resolve; });
  const saving = mail.waitForRequest(request => request.method() === "PUT");
  await talkOnDraft();
  await saving;
  await press(mail, "ArrowDown");
  await mail.clock.runFor(5_200);
  await screen(mail, "sentence");
  assert.equal(sendCalls, 0, "waiting on notes never starts a countdown");
  failSave = true;
  releaseSave();
  await text(mail, "#glasses-head", "Notes didn't save. Nothing sent.");
  await text(mail, "#glasses-pane", transcript);
  assert.equal(sendCalls, 0);
  saveBarrier = undefined;
  failSave = false;
  await press(mail, "Escape");
  await talkOnDraft();
  await text(mail, "#glasses-head", "Draft changed. Review it again.");
  await text(mail, "#glasses-pane", transcript);
  // Tap the stale error to fetch the replacement copy, then exercise the format check.
  editError = "gmail_format";
  mailVersion = "draft-v2";
  await press(mail, "Enter");
  await screen(mail, "reader");
  await talkOnDraft();
  await text(mail, "#glasses-head", "Open this draft in Gmail.");
  await text(mail, "#glasses-pane", transcript);
  editError = null;
  await press(mail, "Escape");
  await screen(mail, "reader");
  await talkOnDraft();
  await text(mail, "#glasses-head", "Draft updated");
  await press(mail, "Escape");
  await toDecision();
  const attemptMailSend = async () => {
    await press(mail, "Enter");
    await screen(mail, "countdown");
    await mail.clock.runFor(5_200);
    await screen(mail, "decision");
  };
  await attemptMailSend();
  await text(mail, "#glasses-pane", "Open this draft in Gmail.");
  await press(mail, "Enter");
  await screen(mail, "countdown");
  serverRevision = "other-device-write";
  await mail.clock.runFor(5_200);
  await screen(mail, "decision");
  assert.equal(revisionConflict, true, "the client did not substitute another device's revision");
  await text(mail, "#glasses-pane", "Draft changed. Review it again.");
  await text(mail, "#glasses-pane", "Open new output");
  serverRevision = "saved-edit";
  mailVersion = "draft-v3";
  await press(mail, "Enter");
  await screen(mail, "reader");
  await talkOnDraft();
  await text(mail, "#glasses-head", "Draft updated");
  await press(mail, "Escape");
  await toDecision();
  sendError = "gmail_send_unconfirmed";
  await attemptMailSend();
  const callsAtUnconfirmed = sendCalls;
  assert.equal(callsAtUnconfirmed, 3);
  await noMailSend();

  // Back and reopen, refresh, then a real WebView reload all keep the local lock.
  await press(mail, "Escape");
  await screen(mail, "reader");
  await press(mail, "Escape");
  await screen(mail, "inbox");
  await press(mail, "h");
  assert.doesNotMatch(await mail.locator("#menu-items").innerText(), /Agree & send/);
  await press(mail, "h");
  await openMail();
  await toDecision();
  await noMailSend();
  await mail.reload();
  await mailPreviewReady();
  await openMail();
  await press(mail, "Enter");
  await screen(mail, "sentence");
  await text(mail, "#glasses-pane", transcript);
  await press(mail, "Escape");
  await toDecision();
  await noMailSend();
  assert.equal(sendCalls, callsAtUnconfirmed, "uncertainty must suppress any second dispatch");
  // The older point-list entry points also cannot offer Send, even after Refresh.
  await mail.goto(`${base}?legacy=1`);
  await mailPreviewReady();
  await mail.locator("#glasses-list li").filter({ hasText: mailItem.title }).click();
  await text(mail, "#glasses-pane", "Send unconfirmed. Check Gmail.");
  await Promise.all([
    mail.waitForResponse(response => decodeURIComponent(new URL(response.url()).pathname) === `/api/deck/${draftId}`),
    press(mail, "r"),
  ]);
  await text(mail, "#glasses-pane", "Send unconfirmed. Check Gmail.");
  await press(mail, "h");
  assert.doesNotMatch(await mail.locator("#menu-items").innerText(), /Send review|Clear notes/);
  // A new version is not confused with the locked one.
  mailVersion = "draft-v4";
  await mail.goto(base);
  await mailPreviewReady();
  await openMail();
  await toDecision();
  assert.match(await body(mail), /> Send email/);
  assert.equal(sendCalls, callsAtUnconfirmed);
  // The desk still has the earlier applied edit; a new local instruction must win
  // across reload even if its first save is blocked or fails.
  remoteDraft = { threadId: draftId, sourceMessageId: "wire-draft", sourceVersion: mailVersion,
    revision: "saved-edit", notes: [{ pointId: "p1", quote: original, verdict: "note", text: transcript, after: replacement }],
    updatedAt: lastTime, seen: [] };
  await mail.reload();
  await mailPreviewReady();
  await openMail();
  await press(mail, "Enter");
  await screen(mail, "sentence");
  await text(mail, "#glasses-pane", `Now: ${replacement}`);
  await press(mail, "Escape");
  await screen(mail, "reader");
  transcript = "Say we can hand off tomorrow.";
  let releaseOldSave;
  saveBarrier = new Promise(resolve => { releaseOldSave = resolve; });
  failSave = true;
  const changedEdit = mail.waitForRequest(request => request.method() === "PUT");
  await talkOnDraft();
  await changedEdit;
  assert.doesNotMatch(await body(mail), /We can hand off at noon/);
  await mail.reload();
  await mailPreviewReady();
  await openMail();
  await press(mail, "Enter");
  await screen(mail, "sentence");
  await text(mail, "#glasses-pane", transcript);
  await text(mail, "#glasses-pane", "Not saved yet");
  assert.doesNotMatch(await body(mail), /We can hand off at noon/);
  await press(mail, "Escape");
  await toDecision();
  assert.doesNotMatch(await body(mail), /> Send (edited )?email/);
  releaseOldSave();
  assert.equal(sendCalls, callsAtUnconfirmed);
  await mail.close();
  console.log("Gmail UI checks passed: changed and unsupported draft errors, transcript retained, unconfirmed send locked across reopen and reload, distinct version unaffected.");
  console.log("Write safety UI passed: background transcription retained; 502, reload in flight, and repeat task words cannot dispatch a second write.");
  console.log("Reader UI checks passed: menus freeze pages; sample note and send; one-tap approval reloads a changed version; Live stops hidden, late steer needs explicit reply; unknown delivery never retries.");
} finally {
  await browser?.close();
  await server.close();
}
