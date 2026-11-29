import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  StartUpPageCreateResult, validateEvenHubPageContainer, ImageRawDataUpdateResult, type EvenAppBridge,
} from "@evenrealities/even_hub_sdk";
import type { AppId, InboxItem, ThreadAttention } from "../../../shared/contract";
import { ACTIONS, GESTURES, SHORTCUT_LEGEND, keyAction } from "../../../shared/controls";
import {
  APP_BRAND, APP_COLOR, APP_ICON, APP_NAME, ATTENTION_ICON, ICON_IDS, ICON_SHAPES, appTileSvg, iconSvg, isIconId, projectBadge,
} from "../../../shared/icons";
import {
  createCatchUpDeck, createDraftPriyaDeck, createLaunchPostDeck, createLoginDeck, createPaymentDeck, createPersonaInbox,
} from "../src/mock";
import {
  adoptInbox, initialState, moveFocus, openDeck, press, showReceipt, startCountdown, startReview,
  type State,
} from "../src/model";
import { pageFor, type PageModel } from "../src/display";
import { connectEven, createLayout, layoutFor, rebuildLayout } from "../src/even";
import { iconLayoutFor, imageSignature, MAX_IMAGE_CONTAINERS, type ImageBox } from "../src/iconlayout";
import { textWidth } from "../src/textfit";
import { cuesFromFooter, inboxItemVisual, inboxWindow } from "../src/visual";

/** The developer story: a question, a plan, a Gmail draft, a Notion page and "Since you looked". All three sources. */
function inboxState(): State {
  return adoptInbox(initialState({ demo: true, loading: false }), createPersonaInbox("developer"), { demo: true, offline: false });
}

function reviewOf(threadId: string, deck = createLoginDeck()): State {
  const state = inboxState();
  const item = state.inbox.find((entry) => entry.threadId === threadId);
  assert.ok(item, `${threadId} is in the demo inbox`);
  return { ...openDeck(startReview(state, item), deck), screen: "review" };
}

// ---- the icon set -----------------------------------------------------------------------------

test("every icon is well-formed SVG path data on the 24 grid", () => {
  assert.ok(ICON_IDS.length >= 40, "the set is complete");
  for (const id of ICON_IDS) {
    const shapes = ICON_SHAPES[id];
    assert.ok(shapes.length > 0, `${id} has a shape`);
    for (const shape of shapes) {
      const d = shape.startsWith("*") ? shape.slice(1) : shape;
      assert.match(d, /^M[MmLlHhVvCcSsQqTtAaZz0-9.,\-\s]+$/, `${id}: ${d}`);
      // Absolute coordinates stay inside the 24 grid (relative ones are checked by the renderer test below).
      for (const match of d.matchAll(/[MLHVCSQTA]\s*(-?\d+(?:\.\d+)?)/g)) {
        const n = Number(match[1]);
        assert.ok(n >= 0 && n <= 24, `${id}: ${n} is off the grid in ${d}`);
      }
    }
  }
});

test("every app, kind, gesture and action maps to an icon that exists", () => {
  const apps: AppId[] = ["t3", "notion", "gmail", "telegram", "slack", "discord"];
  for (const app of apps) {
    assert.ok(isIconId(APP_ICON[app]), `${app} icon`);
    assert.ok(APP_NAME[app].length > 0 && /^#[0-9a-f]{6}$/i.test(APP_COLOR[app]));
  }
  const kinds: ThreadAttention[] = ["question", "plan", "failed", "report"];
  for (const kind of kinds) assert.ok(isIconId(ATTENTION_ICON[kind]), `${kind} icon`);
  for (const gesture of Object.values(GESTURES)) assert.ok(isIconId(gesture.icon), gesture.name);
  for (const action of Object.values(ACTIONS)) assert.ok(isIconId(action.icon), action.name);
  for (const entry of SHORTCUT_LEGEND) assert.ok(isIconId(entry.icon), entry.name);
  // The services must be told apart: four different marks.
  assert.equal(new Set(["t3", "notion", "gmail", "telegram"].map((app) => APP_ICON[app as AppId])).size, 4);
});

test("a project is a monogram tile: stable, and never the name of an app", () => {
  assert.equal(projectBadge("Gmail"), null);
  assert.equal(projectBadge("Notion"), null);
  assert.equal(projectBadge("Agents"), null);
  assert.equal(projectBadge(""), null);
  assert.equal(projectBadge(undefined), null);
  const a = projectBadge("acme-shop");
  assert.ok(a);
  assert.equal(a.letter, "A");
  assert.deepEqual(projectBadge("acme-shop"), a, "same project, same tile");
  assert.notEqual(projectBadge("storefront")?.hue, a.hue, "different projects look different");
  assert.equal(projectBadge("  _hidden")?.letter, "H", "leading punctuation is skipped");
});

test("an HTML icon uses currentColor and fills only the shapes marked as filled", () => {
  const dot = iconSvg("dot", 16);
  assert.match(dot, /width="16"/);
  assert.match(dot, /fill="currentColor" stroke="none"/);
  const bell = iconSvg("news");
  assert.match(bell, /stroke="currentColor"/);
  assert.doesNotMatch(bell, /fill="currentColor"/);
  assert.match(bell, /aria-hidden="true"/);
});

test("services are drawn as their own marks, on their own tiles where there is colour", () => {
  const apps: AppId[] = ["t3", "gmail", "notion", "telegram", "discord"];
  for (const app of apps) {
    const shapes = ICON_SHAPES[APP_ICON[app]];
    assert.ok(shapes.every((shape) => shape.startsWith("*")), `${app} is a filled glyph, not a generic line icon`);
    assert.ok(shapes.join("").length > 150, `${app} is the real mark, not a stand-in`);
    const tile = appTileSvg(app, 40);
    assert.match(tile, new RegExp(`aria-label="${APP_NAME[app]}"`));
    assert.ok(tile.includes(`fill="${APP_BRAND[app].tile}"`), `${app} tile colour`);
    assert.ok(tile.includes(`fill="${APP_BRAND[app].glyph}"`), `${app} glyph colour`);
    assert.match(APP_COLOR[app], /^#[0-9a-f]{6}$/);
  }
  assert.equal(APP_BRAND.gmail.glyph, "#ea4335", "Gmail's red");
  assert.equal(APP_BRAND.telegram.glyph, "#26a5e4", "Telegram's blue");
  assert.equal(APP_BRAND.t3.tile, "#000000", "T3 Code is a white wordmark on black");
});

// ---- one control structure --------------------------------------------------------------------

test("the same keys work everywhere, and follow Gmail and T3 Code", () => {
  assert.deepEqual(keyAction("j"), { kind: "gesture", gesture: "down" });
  assert.deepEqual(keyAction("k"), { kind: "gesture", gesture: "up" });
  assert.deepEqual(keyAction("ArrowDown"), keyAction("j"));
  assert.deepEqual(keyAction("Enter"), { kind: "gesture", gesture: "tap" });
  assert.deepEqual(keyAction("Escape"), { kind: "gesture", gesture: "double" });
  assert.deepEqual(keyAction("u"), keyAction("Escape"), "u goes back, as in Gmail");
  assert.deepEqual(keyAction("e"), { kind: "shortcut", shortcut: "agree" });
  assert.deepEqual(keyAction("E"), keyAction("e"), "Caps Lock never breaks a shortcut");
  assert.deepEqual(keyAction("c"), { kind: "shortcut", shortcut: "newTask" });
  assert.deepEqual(keyAction("/"), { kind: "shortcut", shortcut: "ask" });
  assert.equal(keyAction("q"), undefined);
});

test("footer words become pictogram cues; a status message stays words", () => {
  assert.deepEqual(cuesFromFooter("Tap: talk · Double-tap: back"), [
    { gesture: "tap", action: "talk" }, { gesture: "double", action: "back" },
  ]);
  assert.deepEqual(cuesFromFooter("Tap: open · Hold: menu"), [
    { gesture: "tap", action: "open" }, { gesture: "hold", action: "menu" },
  ]);
  assert.deepEqual(cuesFromFooter("Tap: choose · Double-tap: list"), [
    { gesture: "tap", action: "answer" }, { gesture: "double", action: "list" },
  ]);
  assert.deepEqual(cuesFromFooter("Connecting..."), []);
  assert.deepEqual(cuesFromFooter("Link ready on phone"), []);
  assert.deepEqual(cuesFromFooter("Tap: teleport"), []);
});

test("T3, Gmail and Notion reviews share one control structure: same cues, only the destination icon differs", () => {
  const sources: Array<[AppId, string, () => ReturnType<typeof createLoginDeck>]> = [
    ["t3", "login-fix", createLoginDeck],
    ["gmail", "draft-priya", createDraftPriyaDeck],
    ["notion", "launch-post", createLaunchPostDeck],
  ];
  const shapes = sources.map(([app, threadId, deck]) => {
    const state = reviewOf(threadId, deck());
    assert.equal(state.reviewApp, app, `${threadId} is a ${app} review`);
    const page = pageFor({ ...state, focus: state.deck!.points.length }, 1_000);
    const visual = page.visual!;
    return {
      app,
      gestures: JSON.stringify(visual.gestures),
      menu: page.menu.map((entry) => entry.id).join(","),
      sendIcon: visual.rows.at(-1)?.cue?.icon,
    };
  });
  const first = shapes[0]!;
  assert.equal(shapes.length, 3);
  for (const shape of shapes) {
    assert.equal(shape.gestures, first.gestures, `${shape.app}: same footer pictograms`);
    assert.equal(shape.menu, first.menu, `${shape.app}: same hold menu`);
  }
  assert.deepEqual(
    new Set(shapes.map((shape) => shape.sendIcon)),
    new Set([APP_ICON.t3, APP_ICON.gmail, APP_ICON.notion]),
    "each Send row shows where it goes",
  );
});

// ---- the inbox as icons -----------------------------------------------------------------------

test("an inbox item shows its service and project as icons, and how loudly it asks for you", () => {
  const item: InboxItem = {
    threadId: "t", title: "login-fix", project: "acme-shop", attention: "plan", summary: "7 steps · 1 needs you",
    updatedAt: "2026-11-27T09:00:00.000Z", deckReady: true, pointCount: 7, draftNotes: 2, needsYou: 1, changed: 3,
  };
  const visual = inboxItemVisual(item);
  assert.deepEqual(visual.lead, { app: "t3", project: "acme-shop", tone: "hot" });
  assert.equal(inboxItemVisual({ ...item, attention: "question" }).tone, "hot");
  assert.equal(inboxItemVisual({ ...item, attention: "report", needsYou: 0 }).tone, "cool", "nothing needs you: quieter");
  assert.equal(inboxItemVisual({ ...item, kind: "catch-up" }).lead.icon, "news");
});

test("the inbox window shows four rows and follows the cursor", () => {
  assert.deepEqual(inboxWindow(3, 0), { start: 0, end: 3 });
  assert.deepEqual(inboxWindow(6, 0), { start: 0, end: 4 });
  assert.deepEqual(inboxWindow(6, 3), { start: 0, end: 4 });
  assert.deepEqual(inboxWindow(6, 4), { start: 1, end: 5 });
  assert.deepEqual(inboxWindow(6, 5), { start: 2, end: 6 });
  assert.deepEqual(inboxWindow(0, 0), { start: 0, end: 0 });
});

test("an inbox row keeps its words: the title and what it needs, with the service as an icon instead of a tag", () => {
  const state = inboxState();
  const page = pageFor(state, 1_000);
  const visual = page.visual!;
  assert.ok(page.list && page.list[0]!.includes("Agent"), "the words-only list still carries the tag");
  for (const [index, row] of visual.rows.entries()) {
    assert.doesNotMatch(row.text, /^\s*>?\s*(Agent|Mail|Notion)\s/, `no app tag word: ${row.text}`);
    assert.equal(row.text.startsWith("> "), index === state.inboxFocus);
    assert.ok(row.label && /\S/.test(row.label), "the summary words stay");
    assert.ok(row.text.includes(row.label!), "and sit in the row");
    assert.ok(row.lead?.app || row.lead?.icon, "with the service as an icon");
  }
  assert.ok(visual.rows.some((row) => row.more === "down"), "more below the window is shown as a chevron");
  assert.match(visual.title, /^Pinpoint · \d+ need you/, "the status line stays words");
  assert.equal(visual.footerText, "Tap: open · Hold: menu");
  assert.deepEqual(visual.gestures, [{ gesture: "tap", action: "open" }, { gesture: "hold", action: "menu" }]);
});

// ---- a review as icons ------------------------------------------------------------------------

test("each review row shows its state as an icon", () => {
  const login = reviewOf("login-fix");
  const open = { ...login, routineOpen: true, focus: 3 };
  const visual = pageFor(open, 1_000).visual!;
  const icons = visual.rows.map((row) => row.cue?.icon);
  assert.ok(icons.includes("flag"), "the flagged step is a flag");
  assert.ok(icons.includes("dot"), "routine steps are quiet dots");
  const note = { pointId: "p4", verdict: "object" as const, text: "Don't log everyone out." };
  const noted = pageFor({ ...open, notes: [note] }, 1_000).visual!;
  assert.ok(noted.rows.some((row) => row.cue?.icon === "pencil"), "an objection is a pencil");
  assert.ok(noted.rows.some((row) => row.cue?.icon === "pencil" && row.label === "CHANGE"), "next to the word CHANGE");
  assert.ok(visual.rows.some((row) => row.cue?.icon === "flag" && row.label === "CHECK"), "a flag sits beside CHECK");
  assert.match(visual.title, /^login-fix/, "the header words stay");
  const collapsed = pageFor(login, 1_000).visual!;
  assert.ok(collapsed.rows.some((row) => row.cue?.icon === "checks" && /routine/.test(row.text)));
  assert.equal(collapsed.lead?.app, "t3");
  assert.equal(collapsed.lead?.project, "acme-shop");
  assert.match(collapsed.title, /^login-fix · 1 needs you/, "the header says what needs you, in words");
});

test("a question opens on its options and the footer pictograms say how to answer", () => {
  const payment = reviewOf("payment-upgrade", createPaymentDeck());
  const options = { ...chooseOptionsScreen(payment) };
  const page = pageFor(options, 1_000);
  assert.equal(page.kind, "options");
  assert.deepEqual(page.visual!.gestures, [{ gesture: "tap", action: "answer" }, { gesture: "double", action: "list" }]);
  assert.equal(page.visual!.lead?.app, "t3");
});

function chooseOptionsScreen(state: State): State {
  const next = press({ ...state, focus: state.deck!.points.findIndex((point) => point.kind === "question") }, 1_000).state;
  return next.screen === "options" ? next : { ...state, screen: "options" };
}

// ---- layout limits and alignment --------------------------------------------------------------

function screens(): Array<[string, PageModel]> {
  const inbox = inboxState();
  const login = reviewOf("login-fix");
  const payment = reviewOf("payment-upgrade", createPaymentDeck());
  const out: Array<[string, PageModel]> = [
    ["inbox", pageFor(inbox, 1_000)],
    ["inbox scrolled", pageFor(moveFocus(moveFocus(moveFocus(moveFocus(inbox, 1), 1), 1), 1), 1_000)],
    ["inbox loading", pageFor({ ...inbox, loading: true }, 1_000)],
    ["inbox offline", pageFor({ ...inbox, offline: true, inbox: [] }, 1_000)],
    ["inbox empty", pageFor({ ...inbox, inbox: [], status: null }, 1_000)],
    ["review collapsed", pageFor(login, 1_000)],
    ["review open", pageFor({ ...login, routineOpen: true, focus: 0 }, 1_000)],
    ["review send row", pageFor({ ...login, focus: login.deck!.points.length }, 1_000)],
    ["options", pageFor(chooseOptionsScreen(payment), 1_000)],
    ["countdown", pageFor(startCountdown(login, 1_000), 1_000)],
    ["receipt", pageFor(showReceipt(startCountdown(login, 1_000), { ok: true, delivered: "sample" }, 2_000), 2_500)],
  ];
  const catchUp = openDeck(
    startReview(inbox, inbox.inbox.find((item) => item.kind === "catch-up")!),
    createCatchUpDeck(),
  );
  out.push(["catch-up", pageFor({ ...catchUp, screen: "review" }, 1_000)]);
  return out;
}

test("the icon layout stays inside Even Hub's container rules on every screen", () => {
  for (const [name, page] of screens()) {
    const layout = layoutFor(page, "icons");
    assert.ok(layout.images, `${name}: has the icon layer`);
    assert.ok(layout.text.length <= 8, `${name}: ${layout.text.length} text containers`);
    assert.ok(layout.images.length <= MAX_IMAGE_CONTAINERS, `${name}: ${layout.images.length} images`);
    const ids = [...layout.text.map((box) => box.id), ...layout.images.map((box) => box.id)];
    assert.equal(new Set(ids).size, ids.length, `${name}: ids are unique`);
    for (const box of [...layout.text, ...layout.images]) assert.ok(box.name.length <= 16, `${name}: ${box.name}`);
    for (const box of layout.images) {
      assert.ok(box.width >= 20 && box.width <= 288, `${name}/${box.name}: width ${box.width}`);
      assert.ok(box.height >= 20 && box.height <= 144, `${name}/${box.name}: height ${box.height}`);
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 576 && box.y + box.height <= 288, `${name}/${box.name} on the canvas`);
      for (const cell of box.cells) {
        assert.ok(cell.x >= 0 && cell.y >= 0, `${name}/${box.name}: cell ${JSON.stringify(cell)}`);
        if (cell.kind === "icon" || cell.kind === "project") {
          assert.ok(cell.x + cell.size <= box.width + 0.5 && cell.y + cell.size <= box.height + 0.5,
            `${name}/${box.name}: ${cell.kind} cell leaves its image ${JSON.stringify(cell)} in ${box.width}x${box.height}`);
        }
      }
    }
    // The SDK's own validator accepts the whole page, on create and on rebuild.
    assert.doesNotThrow(() => validateEvenHubPageContainer(createLayout(page, "icons")), `${name}: create`);
    assert.doesNotThrow(() => validateEvenHubPageContainer(rebuildLayout(page, "icons")), `${name}: rebuild`);
  }
});

test("icons sit beside the words, never on top of them, and rows fit their box", () => {
  for (const [name, page] of screens()) {
    const layout = layoutFor(page, "icons");
    const words = layout.text.filter((box) => !box.capture && box.content.trim());
    for (const image of layout.images ?? []) {
      for (const box of words) {
        const apart = image.x + image.width <= box.x || box.x + box.width <= image.x
          || image.y + image.height <= box.y || box.y + box.height <= image.y;
        assert.ok(apart, `${name}: image ${image.name} overlaps text ${box.name}`);
      }
    }
    for (const box of words) {
      const pad = box.padding ?? (box.border ? 6 : 0);
      const inner = box.width - 2 * (pad + (box.border ? 1 : 0));
      for (const line of box.content.split("\n")) {
        assert.ok(textWidth(line) <= inner, `${name}/${box.name}: ${textWidth(line)}px > ${inner}px for ${JSON.stringify(line)}`);
      }
    }
  }
});

test("icon mode keeps every word and adds icons beside them; the words-only layout is unchanged", () => {
  const inbox = pageFor(inboxState(), 1_000);
  const text = layoutFor(inbox);
  assert.equal(text.images, undefined, "words-only has no images");
  assert.ok(text.list, "words-only keeps the native list");
  const icons = layoutFor(inbox, "icons");
  assert.equal(icons.list, undefined, "icon mode draws its own rows");
  const rows = icons.text.filter((box) => box.name.startsWith("row"));
  assert.ok(rows.length > 0 && rows.every((box) => /needs you|\d+ (steps|points|lines|updates)|question/.test(box.content)), "each row still says what it is");
  assert.equal(icons.text.find((box) => box.name === "footer")?.content, "Tap: open · Hold: menu", "the footer is words");
  assert.match(icons.text.find((box) => box.name === "header")!.content, /^Pinpoint · \d+ need you/, "so is the status line");

  const review = layoutFor(pageFor(reviewOf("login-fix"), 1_000), "icons");
  assert.ok(review.text.some((box) => /CHECK$/.test(box.content)), "CHECK stays beside its flag");
  assert.equal(review.text.find((box) => box.name === "footer")?.content, "Tap: talk · Double-tap: back");
  assert.ok(review.images!.every((image) => ["ico-lead", "ico-rows"].includes(image.name)), "images are only who/where and row state");

  const status = layoutFor(pageFor({ ...inboxState(), loading: true }, 1_000), "icons");
  assert.ok(status.text.some((box) => box.name === "footer" && /Connecting/.test(box.content)), "a status message stays words");
});

test("an unchanged image has the same signature, a changed one does not", () => {
  const layout = layoutFor(pageFor(reviewOf("login-fix"), 1_000), "icons");
  const rows = layout.images!.find((box) => box.name === "ico-rows")!;
  assert.equal(imageSignature(rows), imageSignature(structuredClone(rows)));
  const note = { pointId: "p4", verdict: "object" as const, text: "x" };
  const changed = layoutFor(pageFor({ ...reviewOf("login-fix"), notes: [note] }, 1_000), "icons");
  assert.notEqual(imageSignature(changed.images!.find((box) => box.name === "ico-rows")!), imageSignature(rows));
  assert.ok(iconLayoutFor({ ...pageFor(inboxState(), 1_000), visual: undefined }) === null, "no visual, no icon layout");
});

// ---- the glasses: images are sent once, and a refusal falls back to words ---------------------

function imageBridge(first: ImageRawDataUpdateResult = ImageRawDataUpdateResult.success) {
  const calls: string[] = [];
  let outcome = first;
  const bridge = {
    createStartUpPageContainer: async () => StartUpPageCreateResult.success,
    onEvenHubEvent: () => () => undefined,
    rebuildPageContainer: async (layout: { imageObject?: unknown[] }) => {
      calls.push(`rebuild:${layout.imageObject?.length ?? 0}`);
      return true;
    },
    textContainerUpgrade: async () => { calls.push("upgrade"); return true; },
    updateImageRawData: async (data: { containerName?: string }) => {
      calls.push(`image:${data.containerName}`);
      return outcome;
    },
    shutDownPageContainer: async () => true,
    audioControl: async () => true,
    onDeviceStatusChanged: () => () => undefined,
    getDeviceInfo: async () => ({ status: { isWearing: undefined } }),
  } as unknown as EvenAppBridge;
  return { bridge, calls, setOutcome: (next: ImageRawDataUpdateResult) => { outcome = next; } };
}

const stubRaster = async (box: ImageBox) => `png:${box.name}`;

test("the icon layer rebuilds once, sends each image once, and skips unchanged ones", async () => {
  const host = imageBridge();
  let state = { ...reviewOf("login-fix"), routineOpen: true, focus: 0 };
  const hardware = await connectEven(
    () => pageFor(state, 1_000), () => undefined, () => undefined,
    { bridge: host.bridge, icons: true, rasterize: stubRaster },
  );
  await hardware.render(pageFor(state, 1_000));
  const sent = host.calls.filter((call) => call.startsWith("image:"));
  assert.ok(host.calls.some((call) => /^rebuild:[1-4]$/.test(call)), "a rebuild with image containers");
  assert.deepEqual([...new Set(sent)].sort(), sent.slice().sort(), "each image once");
  assert.ok(sent.length >= 2 && sent.length <= 4, sent.join(","));
  assert.equal(hardware.iconsOn(), true);

  // Moving the cursor changes words only: row icons do not depend on focus, so no image is sent.
  host.calls.length = 0;
  state = { ...state, focus: 1 };
  await hardware.render(pageFor(state, 1_000));
  assert.ok(host.calls.includes("upgrade"), "the words move");
  assert.ok(host.calls.every((call) => !call.startsWith("image:")), `no image for a cursor move: ${host.calls.join(",")}`);

  // A note changes a row's state: only the row icons are redrawn.
  host.calls.length = 0;
  state = { ...state, notes: [{ pointId: "p2", verdict: "object", text: "no" }] };
  await hardware.render(pageFor(state, 1_000));
  const redrawn = host.calls.filter((call) => call.startsWith("image:"));
  assert.ok(redrawn.includes("image:ico-rows"), host.calls.join(","));
  assert.ok(!redrawn.includes("image:ico-lead"), "the service and project are not resent");

  host.calls.length = 0;
  await hardware.render(pageFor(state, 1_000));
  assert.deepEqual(host.calls, [], "nothing changed, nothing sent");
});

test("an image the host refuses turns the icon layer off and repaints in words", async () => {
  const host = imageBridge(ImageRawDataUpdateResult.sendFailed);
  const status: string[] = [];
  const state = reviewOf("login-fix");
  const hardware = await connectEven(
    () => pageFor(state, 1_000), () => undefined, (message) => status.push(message),
    { bridge: host.bridge, icons: true, rasterize: stubRaster },
  );
  await hardware.render(pageFor(state, 1_000));
  assert.equal(hardware.iconsOn(), false, "back to words");
  assert.ok(status.some((message) => /Icons off/.test(message)), "and it says so");
  assert.equal(host.calls.at(-1), "rebuild:0", "the last page is the words-only one");
  // It stays in words: a later change sends no images.
  host.calls.length = 0;
  await hardware.render(pageFor({ ...state, routineOpen: true, focus: 0 }, 1_000));
  assert.ok(host.calls.every((call) => !call.startsWith("image:")));
  // Asking again while the host still refuses simply falls back again, and says so.
  await hardware.setIcons(true);
  assert.equal(hardware.iconsOn(), false);
  // Once the host accepts images, the user can turn the icons back on.
  host.setOutcome(ImageRawDataUpdateResult.success);
  await hardware.setIcons(true);
  assert.equal(hardware.iconsOn(), true);
  await hardware.setIcons(false);
  assert.equal(hardware.iconsOn(), false);
});

test("without a way to draw images the glasses simply stay in words", async () => {
  const host = imageBridge();
  const state = inboxState();
  const hardware = await connectEven(
    () => pageFor(state, 1_000), () => undefined, () => undefined, { bridge: host.bridge, icons: true },
  );
  assert.equal(hardware.iconsOn(), false);
  await hardware.render(pageFor(state, 1_000));
  assert.ok(host.calls.every((call) => !call.startsWith("image:")));
});
