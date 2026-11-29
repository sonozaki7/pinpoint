import { strict as assert } from "node:assert";
import { access } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { createServer } from "vite";

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const executablePath = await access(chromePath).then(() => chromePath).catch(() => undefined);
const app = await createServer({ server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
let browser;

try {
  await app.listen();
  const base = app.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath, headless: true });

  // Phone-width layout: no horizontal overflow, no clipped controls.
  const phone = await browser.newPage({ viewport: { width: 320, height: 900 } });
  for (const width of [320, 390, 768, 1024, 1440]) {
    await phone.setViewportSize({ width, height: 900 });
    await phone.goto(`${base}?mock=1&legacy=1`);
    await phone.waitForFunction(() => document.querySelector("#glasses-list")?.children.length === 6);
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, `page overflow at ${width}px`);
    for (const selector of [".actions", ".gestures", ".console"]) {
      const clipped = await phone.evaluate((selector) => {
        const node = document.querySelector(selector);
        return node ? node.scrollWidth > node.clientWidth + 1 : false;
      }, selector);
      assert.equal(clipped, false, `${selector} clipped at ${width}px`);
    }
  }
  assert.match(await phone.locator("#glasses-head").textContent(), /Pinpoint · 5 need you · 2 working · 5 done today[\s\S]*demo data/);
  // The phone page: each service as its own app icon with its name and what is waiting, one row per project.
  assert.deepEqual(await phone.locator("#sources .src").evaluateAll((nodes) => nodes.map((node) => node.dataset.app)), ["t3", "gmail", "notion"]);
  assert.equal(await phone.locator("#sources .src svg.apptile").count(), 3, "each service is drawn as its own app icon");
  assert.match(await phone.locator("#sources").innerText(), /T3 Code[\s\S]*Gmail[\s\S]*Notion/);
  assert.match(await phone.locator("#sources").innerText(), /needs? you/);
  assert.ok(await phone.locator("#projects .pj").count() >= 2, "project monograms");
  assert.equal(await phone.locator("#btn-reset-sample").isDisabled(), true);
  assert.match(await phone.locator("#phone-status").innerText(), /Demo data/);
  assert.match(await phone.locator(".gestures").innerText(), /Scroll[\s\S]*Tap[\s\S]*Double-tap[\s\S]*Hold/);
  assert.match(await phone.locator(".privacy").innerText(), /transcribed, then discarded/);
  assert.equal(await phone.locator("#developer-controls").evaluate((node) => node.open), false);
  await phone.close();

  // No server must show the offline screen, never silently substitute demo data.
  const offline = await browser.newPage({ viewport: { width: 390, height: 900 } });
  await offline.route("http://127.0.0.1:8787/**", (route) => route.abort());
  await offline.goto(base);
  await offline.waitForFunction(() =>
    document.querySelector("#glasses-pane")?.textContent?.includes("Can't reach the local server"));
  assert.match(await offline.locator("#glasses-pane").textContent(), /Start it, then tap to retry/);
  assert.match(await offline.locator("#phone-status").innerText(), /offline/);
  await offline.close();

  // Mock only the Flutter host transport and drive the real pinned SDK.
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    // This scenario checks the words-only layout, which is also the fallback when images are off.
    window.localStorage.setItem("pinpoint.icons", "off");
    window.__bridgeCalls = [];
    window.flutter_inappwebview = {
      callHandler: async (handler, raw) => {
        const message = JSON.parse(raw);
        window.__bridgeCalls.push({ handler, ...message });
        if (message.method === "getDeviceInfo") return { status: { isWearing: true } };
        if (message.method === "createStartUpPageContainer") return 0;
        return true;
      },
    };
  });
  await page.goto(`${base}?mock=1&legacy=1`);
  await page.waitForFunction(() => typeof window._listenEvenAppMessage === "function");
  await page.waitForFunction(() => document.querySelector("#host-status")?.textContent?.includes("Glasses connected"));
  // The stand-in sensor must be on before a real review can count down.
  await page.evaluate(() => { window.pinpoint.simulateWear(true); });
  await page.waitForFunction(() => document.querySelector("#glasses-list")?.children.length === 6);
  await page.waitForFunction(() => window.__bridgeCalls.some((call) =>
    call.method === "rebuildPageContainer" && (call.data.listObject?.length ?? 0) > 0));
  assert.match(await page.locator("#glasses-head").textContent(), /Pinpoint · 5 need you · 2 working · 5 done today/);
  const inboxRows = await page.evaluate(() =>
    [...document.querySelectorAll("#glasses-list li")].map((node) => ({
      title: node.querySelector(".title")?.textContent ?? "",
      label: node.querySelector(".label")?.textContent ?? "",
      service: node.querySelector(".service")?.getAttribute("aria-label") ?? "",
    })));
  assert.deepEqual(inboxRows[0], { title: "flight-price", label: "question · 1 needs you", service: "T3 Code" }, "the question sorts first");
  assert.deepEqual(inboxRows[1], { title: "login-fix", label: "7 steps · 1 needs you", service: "T3 Code" });
  assert.deepEqual(inboxRows[3], { title: "launch-post", label: "7 points · 1 needs you", service: "Notion" });
  assert.deepEqual(inboxRows[4], { title: "Re: lease renewal", label: "6 lines · 1 needs you", service: "Gmail" }, "the server's own summary");
  assert.deepEqual(inboxRows[5], { title: "Since you looked", label: "3 updates · 1 needs you", service: "" }, "the catch-up row sits last");
  await page.locator("#developer-controls").evaluate((node) => { node.open = true; });

  const emit = (type, jsonData) => page.evaluate(({ type, jsonData }) => window._listenEvenAppMessage({
    type: "listen_even_app_data", method: "evenHubEvent", data: { type, jsonData },
  }), { type, jsonData });
  const calls = () => page.evaluate(() => window.__bridgeCalls);
  const waitText = (selector, text) => page.waitForFunction(
    ([selector, text]) => document.querySelector(selector)?.textContent?.includes(text),
    [selector, text],
  );

  const startup = (await calls()).find(({ method }) => method === "createStartUpPageContainer");
  const startupBoxes = [...(startup.data.textObject ?? []), ...(startup.data.listObject ?? [])];
  assert.equal(startupBoxes.filter((box) => box.isEventCapture === 1).length, 1);
  const listRebuild = (await calls())
    .filter(({ method, data }) => method === "rebuildPageContainer" && (data.listObject?.length ?? 0) > 0)
    .at(-1);
  assert.ok(listRebuild, "the inbox list was rebuilt after boot");
  assert.equal(listRebuild.data.textObject.filter((box) => box.isEventCapture === 1).length, 0);
  assert.equal(listRebuild.data.listObject.filter((box) => box.isEventCapture === 1).length, 1);
  assert.deepEqual(listRebuild.data.menuObject.menuItems.map((item) => item.itemName), ["New task", "Refresh", "Show icons"], "a question row has no Agree & send; words mode offers the icons switch");

  await page.evaluate(() => document.querySelectorAll("#glasses-list li")[1]?.click());
  await waitText("#glasses-head", "login-fix");
  await waitText("#glasses-rows", "Sign out every customer once");
  // Only what needs you is listed; the six routine steps are one row.
  assert.equal(await page.locator("#glasses-rows .row").count(), 3);
  assert.match(await page.locator("#glasses-rows").textContent(), /\+6 routine · agreed/);
  assert.match(await page.locator("#glasses-pane").textContent(), /Why: \S/);
  assert.match(await page.locator("#glasses-head").textContent(), /login-fix · 1 needs you/);
  assert.match(await page.locator("#glasses-rows .row .label").first().textContent(), /^CHECK$/, "the flag sits beside the word CHECK");
  assert.equal(await page.locator("#glasses-rows .row .cue svg").count(), 3, "every row has its state icon");
  assert.doesNotMatch(await page.locator("#glasses-head").textContent(), /objection/);

  const review = (await calls()).filter(({ method }) => method === "rebuildPageContainer").at(-1);
  assert.equal(review.data.containerTotalNum, 7);
  assert.equal(review.data.menuObject.menuItems.length, 6);
  assert.ok(review.data.menuObject.menuItems.some(item => item.itemName === "Read output"));
  assert.equal(review.data.menuObject.menuItems[0].itemName, "Ask", "Ask is the first hold-menu item");
  const reviewRows = review.data.textObject.filter((box) => box.containerName.startsWith("row"));
  assert.equal(reviewRows.length, 3);
  assert.equal(reviewRows[0].textColor, 4, "the flagged step is the brightest row on open");
  assert.match(reviewRows[0].content, /^> 4 .*CHECK$/);
  assert.deepEqual(reviewRows.slice(1).map((row) => row.textColor), [1, 2], "routine row dimmest, Send row 2");
  for (const row of reviewRows.slice(1)) {
    assert.match(row.content, /^ {3}/, `${row.containerName} has no cursor`);
  }

  await emit("sysEvent", { eventSource: 1 });
  await waitText("#glasses-pane", "Recording");
  await delay(900);
  await emit("sysEvent", { eventSource: 1 });
  await waitText("#glasses-pane", "You said: Don't sign everyone out");
  // The cursor moves to the Send row by itself and the Send row names the count.
  assert.match(await page.locator("#glasses-rows").textContent(), /> Send · 1 change, 6 OK/);
  assert.match(await page.locator("#glasses-head").textContent(), /login-fix · 1 needs you · 1 change/);
  assert.match(await page.locator("#glasses-rows .row").nth(2).textContent(), /^> Send/);
  const audio = (await calls()).filter(({ method }) => method === "audioControl");
  assert.equal(audio.at(-2)?.data.isOpen, true);
  assert.equal(audio.at(-2)?.data.source, "glasses");
  assert.equal(audio.at(-1)?.data.isOpen, false);

  // Tap starts the 5 s undo countdown; no preview screen and no second tap.
  await emit("sysEvent", { eventSource: 1 });
  await waitText("#glasses-pane", "Sending in 5 · Tap to undo");
  assert.equal(await page.locator('#glasses-footer [aria-label="Tap: Undo"]').count(), 1, "the footer is a pictogram");
  await waitText("#glasses-pane", "Review delivered to login-fix");
  await page.waitForFunction(() => document.querySelector("#glasses-list")?.children.length === 5, undefined, { timeout: 8_000 });
  assert.match(await page.locator("#glasses-head").textContent(), /4 need you · 2 working · 6 done today/);

  // Wear: off then on lands on the inbox with the status line and "Since you looked", no gesture.
  await page.evaluate(() => { window.pinpoint.simulateWear(false); });
  await page.evaluate(() => { window.pinpoint.simulateWear(true); });
  await waitText("#glasses-head", "Since you looked");
  assert.match(await page.locator("#glasses-head").textContent(), /need you · 2 working[\s\S]*Since you looked · 3 updates/);
  await page.keyboard.press("ArrowDown");
  assert.match(await page.locator("#glasses-head").textContent(), /Since you looked/, "scrolling keeps the welcome line");

  // Root double-tap must ask the host for the system exit dialog, mode 1.
  await emit("sysEvent", { eventType: 3, eventSource: 1 });
  await page.waitForFunction(() => window.__bridgeCalls.some(({ method }) => method === "shutDownPageContainer"));
  const exit = (await calls()).find(({ method }) => method === "shutDownPageContainer");
  assert.equal(exit.data.exitMode, 1);

  await page.close();

  // The icon layer, through the same pinned SDK: images are created, drawn as PNGs, and sent once.
  const icons = await browser.newPage({ viewport: { width: 390, height: 900 } });
  icons.setDefaultTimeout(10_000);
  await icons.addInitScript(() => {
    window.__bridgeCalls = [];
    window.flutter_inappwebview = {
      callHandler: async (handler, raw) => {
        const message = JSON.parse(raw);
        window.__bridgeCalls.push({ handler, ...message });
        if (message.method === "createStartUpPageContainer") return 0;
        if (message.method === "updateImageRawData") return 0;
        return true;
      },
    };
  });
  await icons.goto(`${base}?mock=1&legacy=1`);
  await icons.waitForFunction(() => window.__bridgeCalls.some((call) => call.method === "updateImageRawData"));
  await icons.waitForFunction(() => document.querySelector("#glasses-list")?.children.length === 6);
  const iconCalls = await icons.evaluate(() => window.__bridgeCalls);
  const iconRebuild = iconCalls.filter(({ method, data }) => method === "rebuildPageContainer" && (data.imageObject?.length ?? 0) > 0).at(-1);
  assert.ok(iconRebuild, "the inbox is rebuilt with image containers");
  assert.deepEqual(iconRebuild.data.imageObject.map((box) => box.containerName).sort(), ["ico-lead", "ico-more", "ico-rows"]);
  assert.ok(iconRebuild.data.textObject.some((box) => /^Tap: open/.test(box.content)), "the footer is still words");
  assert.ok(iconRebuild.data.textObject.some((box) => /question · 1 needs you/.test(box.content)), "and so is what each row needs");
  assert.equal(iconRebuild.data.listObject?.length ?? 0, 0, "icon mode draws its own rows");
  assert.ok(iconRebuild.data.containerTotalNum <= 12 && iconRebuild.data.textObject.length <= 8);
  for (const box of iconRebuild.data.imageObject) {
    assert.ok(box.width >= 20 && box.width <= 288 && box.height >= 20 && box.height <= 144, `${box.containerName} size`);
  }
  const sent = iconCalls.filter(({ method }) => method === "updateImageRawData");
  const names = sent.map((call) => call.data.containerName);
  assert.equal(new Set(names).size, names.length, "each image is sent once");
  for (const call of sent) {
    const bytes = typeof call.data.imageData === "string" ? Buffer.from(call.data.imageData, "base64") : Buffer.from(call.data.imageData);
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${call.data.containerName} is a PNG`);
  }
  assert.ok(iconRebuild.data.menuObject.menuItems.some((item) => item.itemName === "Words only"), "the hold menu can switch back to words");
  assert.match(await icons.locator("#host-status").textContent(), /Glasses connected/);

  // The phone page has the same switch: one tap and the glasses are back to words, remembered for next time.
  await icons.waitForFunction(() => !document.querySelector("#btn-icons").hidden);
  assert.equal(await icons.locator("#icons-label").textContent(), "Words only");
  const before = (await icons.evaluate(() => window.__bridgeCalls)).length;
  await icons.locator("#btn-icons").click();
  await icons.waitForFunction((count) => window.__bridgeCalls.slice(count).some((call) =>
    call.method === "rebuildPageContainer" && (call.data.imageObject?.length ?? 0) === 0 && (call.data.listObject?.length ?? 0) > 0), before);
  assert.equal(await icons.locator("#icons-label").textContent(), "Show icons");
  assert.equal(await icons.evaluate(() => window.localStorage.getItem("pinpoint.icons")), "off");
  await icons.close();
  console.log("Pinpoint browser preview and SDK transport checks passed (320-1440px, phone page with real app icons, flagged start, voice, countdown, receipt, exit mode 1, icon layer images).");
} finally {
  await browser?.close();
  await app.close();
}
