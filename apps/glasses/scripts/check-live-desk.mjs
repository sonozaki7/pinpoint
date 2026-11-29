// Headless glasses + real live desk service on loopback; connectors are in-memory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const desk = spawn(process.execPath, ["--import", "../server/node_modules/tsx/dist/loader.mjs", "scripts/live-desk-fixture.ts"],
  { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
let vite, browser;
const exit = once(desk, "exit");
let deskLog = "";
desk.stderr.on("data", chunk => deskLog = (deskLog + chunk).slice(-4000));
try {
  const port = await new Promise((resolve, reject) => {
    let lines = "";
    const timeout = setTimeout(() => reject(new Error("Fake desk did not start: " + deskLog)), 20_000);
    desk.stdout.on("data", chunk => {
      lines = (lines + chunk).slice(-8000);
      const match = /TEST_DESK_PORT=(\d+)/.exec(lines);
      if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
    });
    void exit.then(([code]) => { clearTimeout(timeout); reject(new Error("Fake desk exited " + code + ": " + deskLog)); });
  });
  const origin = `http://127.0.0.1:${port}`;
  const source = process.env.PINPOINT_TEST_GLASS_SOURCE;
  vite = await createServer({ ...(source ? { root: resolve(source), configFile: false } : {}), logLevel: "error",
    define: { "import.meta.env.VITE_PINPOINT_SERVER": JSON.stringify("/desk") },
    server: { host: "127.0.0.1", port: 0, proxy: { "/desk": { target: origin, rewrite: p => p.slice(5) } } },
  });
  await vite.listen();
  const base = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
  const screen = (page, name) => page.locator(`.glasses[data-screen="${name}"]`).waitFor();
  const key = async (page, button) => { await page.keyboard.press(button); await page.clock.runFor(420); };
  const test = async (fixture, legacy, flow) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    await page.clock.install();
    await page.addInitScript(() => {
      window.flutter_inappwebview = { callHandler: async (_handler, raw) => {
        const {method} = JSON.parse(raw);
        if (method === "getDeviceInfo") return { status: { isWearing: true } };
        if (method === "createStartUpPageContainer" || method === "updateImageRawData") return 0;
        return true;
      } };
    });
    const reviews = [];
    page.on("response", async response => {
      if (!(/\/api\/(review|edit)\//.test(new URL(response.url()).pathname)) || response.request().method() === "OPTIONS") return;
      const body = await response.json().catch(() => ({}));
      reviews.push({ method: response.request().method(), route: new URL(response.url()).pathname.includes("/api/edit/") ? "edit" : "review", ok: body.ok, status: response.status(), code: body.code, hasVersion: !!body.sourceVersion,
        matchesVersion: response.request().method() === "PUT" && response.request().postDataJSON().sourceVersion === body.sourceVersion,
        notes: body.notes?.length, error: body.error ? body.error : undefined });
    });
    page.on("console", entry => {
      if (/\[pinpoint\] review-confirm/.test(entry.text())) console.log(fixture, entry.text());
    });
    await page.goto(base + (legacy ? "?legacy=1" : ""));
    await page.locator("#developer-controls").evaluate(node => node.open = true);
    await page.waitForFunction(() => document.querySelector("#host-status")?.textContent === "Glasses connected");
    await page.evaluate(() => window.pinpoint.simulateWear(true));
    await page.locator("#glasses-list li").filter({ hasText: fixture }).click();
    try { await flow(page); } catch (error) {
      console.error(fixture, "status:", await page.locator("#glasses-head").innerText(), await page.locator("#glasses-pane").innerText(), reviews);
      throw error;
    } finally { await page.close(); }
  };
  const send = async (page, app) => {
    await screen(page, "countdown");
    const response = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/send"));
    await page.clock.runFor(5_400);
    const result = await response;
    assert.match(result.request().headers()["idempotency-key"] ?? "", /^[a-f0-9-]{36}$/);
    assert.ok(result.request().postDataJSON().sourceVersion);
    assert.ok(result.request().postDataJSON().revision);
    const data = await result.json();
    assert.equal(data.ok, true, JSON.stringify({ status: result.status(), code: data.code, error: data.error }));
    assert.equal(data.delivered, app);
  };
  const readyToSpeak = async page => {
    await key(page, "Enter");
    await page.waitForFunction(() => document.querySelector("#glasses-pane")?.textContent?.includes("Recording"));
    // The SDK transport sends synthetic PCM, then uses the real desk voice route.
    await page.evaluate(() => window._listenEvenAppMessage({
      type: "listen_even_app_data", method: "evenHubEvent",
      data: { type: "audioEvent", jsonData: { audioPcm: Array.from({ length: 320 }, () => 0) } }
    }));
    await key(page, "Enter");
  };
  const testSentence = async (fixture, free) => test(fixture, false, async page => {
    if (await page.locator('.glasses[data-screen=outline]').count()) await page.clock.runFor(4_300);
    await screen(page, "reader");
    await key(page, "Enter");
    await screen(page, "sentence");
    const late = !source && free;
    let release;
    let accepted;
    let attemptedSends = 0;
    if (late) {
      const barrier = new Promise(resolve => { release = resolve; });
      accepted = new Promise(resolve => void page.route("**/desk/api/review/test-sentence", async route => {
        const request = route.request();
        if (request.method() !== "PUT") return route.continue();
        const response = await route.fetch();
        resolve(response);
        await barrier;
        await route.fulfill({ response });
      }));
      page.on("request", request => { if (request.url().endsWith("/send")) attemptedSends++; });
    }
    const saved = accepted ?? page.waitForResponse(response => response.request().method() === "PUT");
    await readyToSpeak(page);
    try {
      const acknowledgement = await saved;
      assert.equal(acknowledgement.status(), 200);
      const body = await acknowledgement.json();
      assert.ok(body.sourceVersion);
      assert.equal(body.notes[0].pointId.startsWith("s:"), free);
      if (source && !free) {
        // The frozen app makes an extra edit call and stores its failure.
        await page.locator("#glasses-head").filter({ hasText: /This item can't be edited|Notes not confirmed/ }).waitFor();
      }
      await key(page, "Escape");
      if (!late && !source) await page.clock.runFor(36_000); // return to hands-free reading
      for (let i=0; i<8 && !await page.locator('.glasses[data-screen=decision]').count(); i++) await key(page, "ArrowDown");
      await screen(page, "decision");
      await key(page, "Enter");
      if (source) {
        if (!free) {
          await page.locator("#glasses-pane").filter({ hasText: "Notes not confirmed. Nothing sent." }).waitFor();
          assert.fail("Frozen regression: HTTP 200 save for the correct version followed by rejected edit; no send countdown");
        }
        await screen(page, "countdown");
        console.log("Frozen glasses + real fake desk: exact acknowledged note reached countdown.");
        return;
      }
      if (late) {
        await page.locator("#glasses-pane").filter({ hasText: "Saving notes..." }).waitFor();
        await page.clock.runFor(1_500);
        assert.equal(attemptedSends, 0);
        await screen(page, "decision");
        release();
        await screen(page, "countdown");
        await page.evaluate(() => window.pinpoint.simulateWear(false));
        await page.clock.runFor(5_400);
        assert.equal(attemptedSends, 0, "glasses-off cancels a countdown before dispatch");
        await screen(page, "decision");
        await page.evaluate(() => window.pinpoint.simulateWear(true));
        assert.equal(attemptedSends, 0, "wear-on must not resume a countdown");
        await key(page, "Enter");
      }
      await send(page, "t3");
    } finally { release?.(); }
  });
  if (!source || process.env.PINPOINT_TEST_CASE !== "matched") await testSentence("Desk sentence", true);
  if (!source || process.env.PINPOINT_TEST_CASE === "matched") await testSentence("Desk matched", false);
  if (source) process.exitCode = 0;
  else {
    await test("Desk point", true, async page => {
      await screen(page, "review");
      const saved = page.waitForResponse(response => response.request().method() === "PUT" && response.request().postDataJSON().notes?.length);
      await readyToSpeak(page);
      const result = await saved;
      assert.equal(result.status(), 200);
      assert.equal((await result.json()).notes[0].pointId.startsWith("s:"), false);
      for (let i=0; i<8 && !/Tap: Send/i.test(await page.locator("#glasses-footer").innerText()); i++) await key(page, "ArrowDown");
      await key(page, "Enter");
      await send(page, "t3");
    });
    await test("deps-upgrade", true, async page => {
      await screen(page, "options");
      const saved = page.waitForResponse(response => response.request().method() === "PUT" && response.request().postDataJSON().notes?.length);
      await key(page, "Enter");
      const result = await saved;
      assert.equal(result.status(), 200);
      assert.equal((await result.json()).notes[0].verdict, "answer");
      for (let i=0; i<8 && await page.locator('.glasses[data-screen=review]').count() && !/Tap: Send/i.test(await page.locator("#glasses-footer").innerText()); i++) await key(page, "ArrowDown");
      if (await page.locator('.glasses[data-screen=review]').count()) await key(page, "Enter");
      await send(page, "t3");
    });
    for (const app of ["Notion", "Gmail"]) {
      await test(`Desk ${app}`, false, async page => {
        await screen(page, "reader");
        await key(page, "Enter");
        await readyToSpeak(page);
        const expected = app === "Gmail" ? /Draft updated/ : /You said:/;
        await page.waitForFunction(source => new RegExp(source).test(document.querySelector(".glasses")?.innerText ?? ""), expected.source);
        await key(page, "Escape");
        for (let i=0; i<8 && !await page.locator('.glasses[data-screen=decision]').count(); i++) await key(page, "ArrowDown");
        await screen(page, "decision");
        await key(page, "Enter");
        await send(page, app.toLowerCase());
      });
    }
    await test("Desk empty Notion", false, async page => {
      await screen(page, "reader");
      let puts = 0;
      page.on("request", req => { if (req.method() === "PUT") puts++; });
      for (let i = 0; i < 8 && !await page.locator('.glasses[data-screen=decision]').count(); i++) await key(page, "ArrowDown");
      await screen(page, "decision");
      const fresh = page.waitForResponse(res => res.request().method() === "GET" && res.url().includes("/api/review/"));
      await key(page, "Enter");
      const empty = await (await fresh).json();
      assert.deepEqual(empty.notes, []);
      assert.ok(empty.revision);
      await send(page, "notion");
      assert.equal(puts, 0);
    });
    await test("Desk approval", false, async page => {
      await screen(page, "reader");
      let puts = 0;
      page.on("request", req => { if (req.method() === "PUT") puts++; });
      for (let i = 0; i < 8 && !await page.locator('.glasses[data-screen=decision]').count(); i++) await key(page, "ArrowDown");
      await screen(page, "decision");
      const fresh = page.waitForResponse(res => res.request().method() === "GET" && res.url().includes("/api/review/"));
      await key(page, "Enter");
      await screen(page, "countdown");
      const reviewed = await (await fresh).json();
      assert.deepEqual(reviewed.notes, []);
      assert.ok(reviewed.revision);
      const id = "notion:test-notion-approval";
      const reviewPath = origin + "/api/review/" + encodeURIComponent(id);
      const headers = { "X-Pinpoint-Device": randomUUID(), "Content-Type": "application/json" };
      const peerDeck = await (await fetch(origin + "/api/deck/" + encodeURIComponent(id), { headers })).json();
      assert.equal(reviewed.sourceVersion, peerDeck.sourceVersion);
      const point = peerDeck.points[0];
      const peerSave = await fetch(reviewPath, { method: "PUT", headers, body: JSON.stringify({
        sourceMessageId: peerDeck.sourceMessageId, sourceVersion: peerDeck.sourceVersion,
        notes: [{ pointId: point.id, verdict: "note", text: "Check this section.", quote: point.quote }], seen: [],
      }) });
      assert.equal(peerSave.status, 200, await peerSave.clone().text());
      const saved = await peerSave.json();
      assert.notEqual(saved.revision, reviewed.revision);
      const sent = page.waitForResponse(res => res.url().endsWith("/send"));
      await page.clock.runFor(5_400);
      const denied = await sent;
      assert.equal(denied.status(), 409);
      assert.equal((await denied.json()).code, "changed");
      assert.deepEqual(denied.request().postDataJSON(), { sourceVersion: reviewed.sourceVersion, revision: reviewed.revision });
      await page.locator("#glasses-pane").filter({ hasText: "Output changed. Review it again." }).waitFor();
      assert.equal(puts, 0, "the glasses must never overwrite the other device's note");
      const preserved = await (await fetch(reviewPath, { headers })).json();
      assert.equal(preserved.notes[0].text, "Check this section.");
      assert.equal(preserved.revision, saved.revision);
    });
    await test("Desk uncertain", false, async page => {
      await screen(page, "reader");
      await key(page, "Enter");
      await readyToSpeak(page);
      await page.locator("#glasses-pane").filter({ hasText: "You said:" }).waitFor();
      await key(page, "Escape");
      for (let i=0; i<8 && !await page.locator('.glasses[data-screen=decision]').count(); i++) await key(page, "ArrowDown");
      await screen(page, "decision");
      await key(page, "Enter");
      await screen(page, "countdown");
      const checked = page.waitForResponse(response => response.url().endsWith("/send"));
      await page.clock.runFor(5_400);
      const response = await checked;
      assert.equal(response.status(), 502);
      assert.equal((await response.json()).code, "send_unconfirmed");
      await page.locator("#glasses-pane").filter({ hasText: "Send unconfirmed. Check T3." }).waitFor();
      assert.doesNotMatch(await page.locator("#glasses-pane").innerText(), /Send 1 change|try again/i);
      await key(page, "Enter");
      await page.clock.runFor(6_000);
    });
    const proof = await (await fetch(origin + "/__proof")).json();
    assert.deepEqual(proof, { t3: 4, answers: 1, notion: 1, notionApprovals: 1, gmail: 1 });
    console.log("Real loopback desk: T3 exact sentence, T3 draft-tagged sentence and point notes, option answer, Notion comment and Gmail edit/send accepted by fake providers. Late save waited; glasses-off cancelled the first countdown; a lost acknowledgement after fake T3 accepted the write returned 502/send_unconfirmed and did not send twice. An empty Notion review sent its GET revision; a second-device note changed the revision during another countdown and prevented any Notion write.");
  }
} finally {
  await browser?.close();
  await vite?.close();
  if (desk.exitCode === null && desk.signalCode === null) desk.kill("SIGTERM");
  await exit;
}
