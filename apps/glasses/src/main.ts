import { startReading, pauseReading, tickReading, reviewReadingPoint } from "./reading-flow";
import { readerSetSpeed } from "./reader";
import "./style.css";
import type { AppId, InboxItem, ThreadAttention } from "../../../shared/contract";
import {
  APP_VERSION, DEVICE_BUILD, HttpPinpointApi, formatPairCode, isNetworkFailure,
  normalizePairCode, pairingStatusText, SERVER_IS_CLOUD, SERVER_URL,
  type PinpointApi,
} from "./api";
import { MockPinpointApi } from "./mock";
import {
  adoptInbox, applyAsk, applyEdit, applyHealth, applyTask, applyVoice, askFailed, beginAsk,
  beginAskLoading, beginTask, beginTaskTranscribing, cancelCountdown, cancelTask, clearFlash, clearNotes,
  countdownDue, deckFailed, doubleTap, draftFor, endRecording, finishSend, focusedPoint, initialState,
  isCatchUp, markLoading, markOffline, markSending, mergeDeck, moveFocus, noteFor, openDeck, press,
  receiptDue, recordingFailed, recordingOnSurface, recordingTickDelay, resetWorkspace, routineGroupFocused,
  sendFailed, setFlash, setInboxFocus, setPersona, shouldAcceptSwipe, showReceipt, startCountdown,
  startInboxCountdown, startMarkSeen, startReview, taskDue, taskFailed, taskHeard, RECEIPT_HOLD_MS,
  TASK_HOLD_MS, wearChanged, type Effect, type SamplePersona, type State,
} from "./model";
import { MENU, MENU_ICON, pageFor, personaForMenu, type PageModel } from "./display";
import { getIconsPreference, getSamplePersona, setDeskToken, setIconsPreference, setSamplePersona } from "./device";
import { keyAction, SHORTCUT_LEGEND } from "../../../shared/controls";
import { APP_COLOR, APP_NAME, iconSvg, isIconId, type IconId } from "../../../shared/icons";
import { appTileNode, gesturesNode, iconNode, leadNode, projectNode } from "./iconhtml";
import { rasterizeImage } from "./iconpaint";
import { connectionIcon, inboxItemVisual } from "./visual";
import { connectEven } from "./even";
import type { Input } from "./events";
import { PcmRecorder, SilenceGate } from "./voice";

const params = new URLSearchParams(location.search);
const forceMock = params.get("mock") === "1";
const bootedAt = Date.now();

// ?mock=1 is the website's offline demo; add &sample=1 to also get the sample-only menu entries.
let api: PinpointApi = new MockPinpointApi({ extended: forceMock, sample: params.get("sample") === "1", workday: params.get("workday") === "1" });
let state = initialState({ demo: forceMock, loading: true, cloud: SERVER_IS_CLOUD });
const recorder = new PcmRecorder();
const silence = new SilenceGate();
let hardware: Awaited<ReturnType<typeof connectEven>> | undefined;
let clockTimer: ReturnType<typeof setTimeout> | undefined;
let tapTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let lastMenuAt = 0;
/** The menu overlay closing reports a foreground change up to this long after the choice. */
const MENU_SURFACE_GRACE_MS = 1_500;
let lastDoubleAt = 0;
let lastSwipeAt = Number.NEGATIVE_INFINITY;
let lastForegroundRefresh = 0;
let sendInFlight = false;
let inboxInFlight = false;
let resetInFlight = false;
let pairInFlight = false;
let unpairInFlight = false;
let deskMessage = "";
let samplePoll = 0;
/** A cold live deck can take ~45 s; give it 70 s before offering retry. */
const DECK_WAIT_MS = 70_000;
const SAMPLE_POLL_MS = 2_000;
const SAMPLE_POLL_ATTEMPTS = 7;

const el = {
  head: document.getElementById("glasses-head")!,
  list: document.getElementById("glasses-list")!,
  rows: document.getElementById("glasses-rows")!,
  pane: document.getElementById("glasses-pane")!,
  footer: document.getElementById("glasses-footer")!,
  badge: document.getElementById("mode-badge")!,
  host: document.getElementById("host-status")!,
  note: document.getElementById("panel-note")!,
  menu: document.getElementById("menu-panel")!,
  menuItems: document.getElementById("menu-items")!,
  up: document.querySelector<HTMLButtonElement>("#btn-up")!,
  down: document.querySelector<HTMLButtonElement>("#btn-down")!,
  tap: document.querySelector<HTMLButtonElement>("#btn-tap")!,
  double: document.querySelector<HTMLButtonElement>("#btn-double")!,
  menuButton: document.querySelector<HTMLButtonElement>("#btn-menu")!,
  wear: document.querySelector<HTMLButtonElement>("#btn-wear")!,
  modeLink: document.querySelector<HTMLAnchorElement>("#mode-link")!,
  conn: document.getElementById("conn-icon")!,
  sources: document.getElementById("sources")!,
  projects: document.getElementById("projects")!,
  projectsCard: document.getElementById("projects-card")!,
  keys: document.getElementById("keys")!,
  resetLabel: document.getElementById("reset-label")!,
  iconsButton: document.querySelector<HTMLButtonElement>("#btn-icons")!,
  iconsLabel: document.getElementById("icons-label")!,
  phoneStatus: document.getElementById("phone-status")!,
  phoneServer: document.getElementById("phone-server")!,
  phoneVersion: document.getElementById("phone-version")!,
  statusDot: document.getElementById("status-dot")!,
  resetSample: document.querySelector<HTMLButtonElement>("#btn-reset-sample")!,
  retry: document.querySelector<HTMLButtonElement>("#btn-retry")!,
  resetNote: document.getElementById("reset-note")!,
  deskStatus: document.getElementById("desk-status")!,
  deskForm: document.querySelector<HTMLFormElement>("#desk-form")!,
  deskCode: document.querySelector<HTMLInputElement>("#desk-code")!,
  pairDesk: document.querySelector<HTMLButtonElement>("#btn-pair-desk")!,
  unpairDesk: document.querySelector<HTMLButtonElement>("#btn-unpair-desk")!,
  deskNote: document.getElementById("desk-note")!,
};

/** The caption inside an icon button; the icon stays. */
const word = (button: HTMLElement): HTMLElement => button.querySelector<HTMLElement>(".btn-word") ?? button;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function setText(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

/** The page as shown now: the inbox hold menu also carries the icons switch when there is a glasses host. */
function livePage(): PageModel {
  const page = pageFor(state, Date.now());
  if (page.kind !== "inbox" || !hardware) return page;
  const label = hardware.iconsOn() ? "Words only" : "Show icons";
  return { ...page, menu: [...page.menu, { id: MENU.icons, label }] };
}

function render() {
  const page = livePage();
  renderBrowser(page);
  void hardware?.render(page);
  updateButtons();
  updateMode();
  updatePhone();
  updateDesk();
  scheduleClock();
}

function el_(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The glasses preview: the service and project icons, a state icon beside each word, and every word. */
function renderBrowser(page: PageModel) {
  const visual = page.visual;
  setText(el.badge, state.demo ? "Demo data" : state.cloud ? "Pinpoint Cloud" : "Live server");

  el.pane.closest<HTMLElement>(".glasses")?.setAttribute("data-screen", page.kind);
  el.head.replaceChildren();
  if (visual) {
    const titles = el_("span", "titles");
    titles.append(el_("b", "", visual.title));
    if (visual.subtitle) titles.append(el_("i", "", visual.subtitle));
    el.head.append(leadNode(visual.lead), titles);
  } else {
    setText(el.head, page.subtitle ? `${page.title}\n${page.subtitle}` : page.title);
  }
  setText(el.pane, page.pane ?? page.message ?? "");

  el.footer.replaceChildren();
  if (visual && visual.gestures.length > 0) el.footer.append(gesturesNode(visual.gestures));
  else el.footer.append(document.createTextNode(visual?.footerText ?? page.footer));

  const hasList = Boolean(page.list);
  el.list.hidden = !hasList;
  el.list.replaceChildren();
  if (page.list) {
    state.inbox.forEach((item, index) => {
      const info = inboxItemVisual(item);
      const row = document.createElement("li");
      row.className = index === state.inboxFocus ? "selected" : "";
      row.setAttribute("aria-label", `${item.title}, ${item.summary}`);
      row.append(leadNode(info.lead), el_("span", "title", item.title), el_("span", "label", item.summary));
      row.addEventListener("click", () => {
        state = setInboxFocus(state, index);
        handleInput({ kind: "tap", listIndex: index });
      });
      el.list.append(row);
    });
  }

  el.rows.hidden = page.rows.length === 0 && !(visual && visual.rows.length > 0 && page.kind === "review");
  el.rows.replaceChildren();
  const rows = page.kind === "review" && visual
    ? visual.rows
    : page.rows.map((row) => ({ text: row.text, title: row.text, label: undefined, brightness: row.brightness, cue: undefined }));
  rows.forEach((row) => {
    const node = document.createElement("div");
    node.className = "row";
    node.dataset.brightness = String(row.brightness);
    const cue = el_("span", "cue");
    if (row.cue) cue.append(iconNode(row.cue.icon, 18, row.cue.tone));
    const focused = row.text.startsWith("> ");
    node.append(cue, el_("span", "text", `${focused ? "> " : ""}${row.title}`));
    if (row.label) node.append(el_("span", "label", row.label));
    el.rows.append(node);
  });
  el.pane.hidden = !(page.pane ?? page.message);
}

function updateButtons() {
  const record = state.recordingStartedAt !== null;
  const sendRow = state.screen === "review" && state.deck !== null && state.focus >= state.deck.points.length;
  const ask = state.ask;
  const catchUp = isCatchUp(state);
  const catchLine = catchUp ? state.deck?.points[state.focus] : undefined;
  setText(word(el.tap), state.screen === "inbox"
    ? "Open"
    : state.screen === "task"
      ? state.task?.phase === "confirm"
        ? "Start"
        : state.task?.phase === "recording"
          ? "Stop"
          : state.task?.phase === "error" ? "Retry" : state.task?.phase === "started" ? "Inbox" : "Wait"
    : state.screen === "options"
      ? "Choose"
      : state.screen === "countdown"
        ? "Undo"
        : state.screen === "receipt"
          ? "Inbox"
          : state.screen === "preview"
            ? state.sent || state.sending
              ? "Wait"
              : state.preview || state.previewLoading ? "Back" : "Retry"
            : state.screen === "review" && state.deck === null
              ? "Retry"
              : record
                ? "Stop"
                : state.askLoading
                  ? "Wait"
                  : catchUp
                  ? catchLine ? (catchLine.threadRef ? "Open" : "Read") : "Mark seen"
                  : ask
                    ? ask.pointId ? "Go to line" : "Close"
                    : routineGroupFocused(state)
                      ? "Expand"
                      : sendRow ? "Send" : focusedPoint(state)?.kind === "question" ? "Options" : "Talk");
  setText(word(el.double), state.screen === "countdown"
    ? "Undo"
    : state.screen === "receipt"
      ? "Inbox"
      : state.screen === "options"
        ? "List"
        : state.screen === "preview" && state.preview
          ? "Send"
          : state.screen === "inbox" ? "Exit" : "Back");
  setText(word(el.menuButton), "Hold menu");
  setText(word(el.wear), state.worn === false ? "Put on" : "Take off");
  el.wear.hidden = DEVICE_BUILD;
  el.up.disabled = ifInboxEmpty();
  el.down.disabled = ifInboxEmpty();
  el.note.textContent = state.demo
    ? "Demo data runs entirely in this browser. Use ?mock=1 to force it."
    : `${state.cloud ? "Cloud" : "Local"} mode: posting to ${SERVER_URL}`;
  el.modeLink.textContent = state.demo ? "Try the live server" : "Force demo data";
  el.modeLink.href = state.demo ? location.pathname : `${location.pathname}?mock=1`;
}

function updatePhone() {
  const cloud = state.cloud;
  const serverName = cloud ? "Pinpoint Cloud" : "Local server";
  const workspace = state.workspace === "sample"
    ? "Sample workspace"
    : state.workspace === "desk"
      ? state.desk?.name ? `Desk: ${state.desk.name}` : "Desk workspace"
      : null;
  const deskOffline = state.desk && !state.desk.online;
  const status = state.demo
    ? "Demo data · offline preview"
    : [
        serverName,
        workspace,
        deskOffline ? "computer offline" : state.offline ? "offline" : state.loading ? "connecting..." : "online",
      ]
      .filter(Boolean)
      .join(" · ");
  setText(el.phoneStatus, status);
  el.statusDot.dataset.state = state.demo
    ? "demo"
    : state.offline
      ? "offline"
      : state.loading
        ? "connecting"
        : "online";
  setText(
    el.phoneServer,
    state.serverVersion
      ? `Server version ${state.serverVersion}`
      : state.offline
        ? "Server not reachable"
        : "Server version unknown",
  );
  setText(el.phoneVersion, `App ${APP_VERSION}`);
  const sample = state.workspace === "sample";
  el.resetSample.disabled = !sample || resetInFlight || state.sending;
  setText(el.resetLabel, resetInFlight ? "Resetting..." : "Reset sample workspace");
  el.resetNote.hidden = sample;
  el.conn.replaceChildren(iconNode(connectionIcon(state), 22, undefined, status));
  // The switch only exists where there are glasses to draw on. Words are always the fallback.
  const icons = hardware?.iconsOn() ?? false;
  el.iconsButton.hidden = !hardware;
  el.iconsButton.setAttribute("aria-pressed", String(icons));
  setText(el.iconsLabel, icons ? "Words only" : "Show icons");
  updateSources();
}

/** Service tiles: the service's own app icon, its name, how many items are waiting, how many need you. */
const SOURCE_TILES: AppId[] = ["t3", "gmail", "notion"];

function waitingWords(count: number, need: number): string {
  return need > 0 ? `${need} ${need === 1 ? "needs" : "need"} you` : `${count} waiting`;
}

function updateSources() {
  const items = state.inbox.filter((item) => item.kind !== "catch-up");
  el.sources.replaceChildren();
  for (const app of SOURCE_TILES) {
    const mine = items.filter((item) => (item.app ?? "t3") === app);
    const need = mine.reduce((sum, item) => sum + (item.needsYou ?? 0), 0);
    const tile = document.createElement("li");
    tile.className = "src";
    tile.dataset.app = app;
    tile.dataset.lit = String(mine.length > 0);
    tile.style.setProperty("--service", APP_COLOR[app]);
    tile.title = `${APP_NAME[app]}: ${mine.length} waiting${need > 0 ? `, ${need} need you` : ""}`;
    tile.append(
      appTileNode(app, 44),
      el_("span", "name", APP_NAME[app]),
      el_("span", need > 0 ? "need" : "count", mine.length > 0 ? waitingWords(mine.length, need) : "nothing waiting"),
    );
    el.sources.append(tile);
  }

  // Projects with something waiting, most urgent first. Gmail and Notion are sources, not projects.
  const byProject = new Map<string, { app: AppId; count: number; need: number }>();
  for (const item of items) {
    if (!item.project || !projectNode(item.project)) continue;
    const entry = byProject.get(item.project) ?? { app: item.app ?? "t3", count: 0, need: 0 };
    entry.count += 1;
    entry.need += item.needsYou ?? 0;
    byProject.set(item.project, entry);
  }
  el.projects.replaceChildren();
  [...byProject.entries()].sort((a, b) => b[1].need - a[1].need || b[1].count - a[1].count).forEach(([project, entry]) => {
    const row = document.createElement("li");
    row.title = `${project}: ${entry.count} waiting${entry.need > 0 ? `, ${entry.need} need you` : ""}`;
    const tile = projectNode(project, 28);
    if (tile) row.append(tile);
    row.append(el_("span", "name", project), el_("span", entry.need > 0 ? "need" : "count", waitingWords(entry.count, entry.need)));
    el.projects.append(row);
  });
  el.projectsCard.hidden = byProject.size === 0;
}

function deskAvailable(): boolean {
  return !state.demo && (SERVER_IS_CLOUD || state.cloud);
}

function setDeskMessage(message: string) {
  deskMessage = message;
  updateDesk();
}

/** The phone card: code entry while unpaired, status + Disconnect while paired. */
function updateDesk() {
  const paired = state.desk !== null;
  const available = deskAvailable();
  setText(el.deskStatus, pairingStatusText({
    paired,
    deskName: state.desk?.name,
    online: state.desk?.online,
  }));
  el.deskStatus.dataset.state = paired ? (state.desk?.online ? "online" : "offline") : "off";
  el.deskForm.hidden = paired;
  el.deskCode.disabled = !available || pairInFlight;
  el.pairDesk.disabled = !available || pairInFlight;
  setText(el.pairDesk, pairInFlight ? "Connecting..." : "Connect");
  el.unpairDesk.hidden = !paired;
  el.unpairDesk.disabled = unpairInFlight;
  setText(el.unpairDesk, unpairInFlight ? "Disconnecting..." : "Disconnect");
  const fallback = !available
    ? "Pairing works in the Pinpoint Cloud build."
    : paired
      ? "The glasses now show this computer's inbox."
      : "The code is shown in the desk terminal.";
  setText(el.deskNote, deskMessage || fallback);
  el.deskNote.dataset.state = deskMessage && !paired ? "error" : "hint";
}

async function connectDesk() {
  if (pairInFlight || unpairInFlight) return;
  if (!deskAvailable()) {
    setDeskMessage("Pairing works in the Pinpoint Cloud build.");
    return;
  }
  const code = normalizePairCode(el.deskCode.value);
  if (!code) {
    setDeskMessage("Enter the 8-character code from your computer.");
    el.deskCode.focus();
    return;
  }
  if (!api.pair) {
    setDeskMessage("This build cannot pair with a computer.");
    return;
  }
  pairInFlight = true;
  setDeskMessage("");
  try {
    const result = await api.pair(formatPairCode(code) ?? code);
    if (!result.ok || !result.token) {
      setDeskMessage(result.error ?? "That code didn't work. Ask your computer for a new one.");
      return;
    }
    await setDeskToken(result.token);
    el.deskCode.value = "";
    state = {
      ...state,
      desk: result.desk ? { name: result.desk.name, online: true } : state.desk,
      workspace: "desk",
    };
    setDeskMessage(`Paired with ${result.desk?.name ?? "your computer"}.`);
    render();
    console.info(`[pinpoint] paired desk="${result.desk?.name ?? ""}"`);
    await loadInbox(false);
  } catch (error) {
    console.warn("[pinpoint] pair", error);
    setDeskMessage(
      isNetworkFailure(error)
        ? "Can't reach Pinpoint Cloud. Check your phone's internet."
        : "Couldn't pair. Try again.",
    );
  } finally {
    pairInFlight = false;
    render();
  }
}

async function disconnectDesk() {
  if (pairInFlight || unpairInFlight) return;
  unpairInFlight = true;
  setDeskMessage("");
  try {
    await api.unpair?.();
    await setDeskToken(null);
    state = { ...state, desk: null, workspace: "sample" };
    el.deskCode.value = "";
    setDeskMessage("Disconnected. The glasses show the sample workspace again.");
    render();
    console.info("[pinpoint] unpaired desk");
    await loadInbox(false);
  } catch (error) {
    console.warn("[pinpoint] unpair", error);
    setDeskMessage("Couldn't disconnect. Try again.");
  } finally {
    unpairInFlight = false;
    render();
  }
}

function ifInboxEmpty() {
  return state.screen === "inbox" && state.inbox.length === 0;
}

function updateMode() {
  document.body.dataset.mode = state.demo ? "demo" : "live";
}

function maybePersist(previous: State, next: State) {
  if (previous.notes === next.notes && previous.seen === next.seen) return;
  const draft = draftFor(next, Date.now());
  if (!draft) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void api.putReview(draft).catch((error) => console.warn("[pinpoint] autosave", error));
  }, 300);
}

function scheduleClock() {
  clearTimeout(clockTimer);
  const now = Date.now();
  if (state.screen === "reader" && state.reading?.reader.playing && state.reading.reader.nextAt !== null) {
    const due=state.reading.reader.nextAt;
    clockTimer=setTimeout(()=>{state=tickReading(state,Date.now());render();},Math.max(50,due-now));
    return;
  }
  if (state.recordingStartedAt !== null) {
    const delay = recordingTickDelay(now, state.recordingStartedAt);
    if (delay <= 0) {
      void stopRecording();
      return;
    }
    clockTimer = setTimeout(() => render(), Math.max(60, delay));
    return;
  }
  if (state.screen === "countdown" && state.countdownStartedAt !== null) {
    // One pane update per second, then the send itself. A tap cancels first.
    if (countdownDue(state, now)) {
      void sendReview();
      return;
    }
    const elapsed = now - state.countdownStartedAt;
    clockTimer = setTimeout(() => render(), Math.max(60, 1_000 - (elapsed % 1_000) + 30));
    return;
  }
  if (state.screen === "task" && state.task?.phase === "started" && state.task.startedAt !== undefined) {
    if (taskDue(state, now)) {
      finishTask();
      return;
    }
    clockTimer = setTimeout(finishTask, state.task.startedAt + TASK_HOLD_MS - now);
    return;
  }
  if (state.screen === "receipt" && state.receiptAt !== null) {
    if (receiptDue(state, now)) {
      finishSent();
      return;
    }
    clockTimer = setTimeout(finishSent, state.receiptAt + RECEIPT_HOLD_MS - now);
    return;
  }
  if (state.flash) {
    if (state.flash.until <= now) {
      state = clearFlash(state);
      return;
    }
    clockTimer = setTimeout(() => render(), state.flash.until - now);
  }
}

function handleInput(input: Input) {
  if (input.kind === "audio") {
    if (state.recordingStartedAt !== null) {
      recorder.push(input.pcm);
      if (silence.push(input.pcm)) void stopRecording();
    }
    return;
  }
  if (input.kind === "hold") {
    // The OS claims tap-then-hold for its own contextual menu and then delivers
    // the choice as `menu`. This raw pair is for hosts that do not claim it;
    // cancel the pending 260 ms tap so it cannot fire under the overlay.
    clearTimeout(tapTimer);
    tapTimer = undefined;
    const wasPlaying = state.reading?.reader.playing;
    state = pauseReading(state);
    if (wasPlaying) render();
    console.info(`[pinpoint] hold ${input.phase}`);
    return;
  }
  if (input.kind === "wear") {
    clearTimeout(tapTimer);
    tapTimer = undefined;
    void applyWear(input.worn);
    return;
  }
  if (input.kind === "exit") {
    state=pauseReading(state);
    console.info(`[pinpoint] exit reason=${input.reason} abnormal=${input.abnormal}`);
    clearTimeout(tapTimer);
    tapTimer = undefined;
    recorder.stop();
    void hardware?.mic(false);
    state = endRecording(state);
    return;
  }
  if (input.kind === "surface") {
    state=pauseReading(state);
    // Opening or closing the menu or the exit dialog also delivers a foreground
    // event; a queued tap must not land under that overlay.
    clearTimeout(tapTimer);
    tapTimer = undefined;
    // Choosing a hold-menu entry that starts the microphone (Ask, New task) is followed by the menu
    // overlay closing, which the host reports as a foreground change. That is not a reason to stop.
    if (state.recordingStartedAt !== null && Date.now() - lastMenuAt < MENU_SURFACE_GRACE_MS) {
      console.info(`[pinpoint] surface enter=${input.enter} ignored right after a menu choice`);
      render();
      return;
    }
    if (input.enter) {
      onForeground();
    } else if (abortRecording("Recording stopped")) {
      console.info("[pinpoint] recording stopped by background");
    }
    render();
    return;
  }
  if (input.kind === "menu") {
    clearTimeout(tapTimer);
    tapTimer = undefined;
    void handleMenu(input.id);
    return;
  }
  if (input.kind === "up" || input.kind === "down") {
    const now = performance.now();
    if (!shouldAcceptSwipe(now, lastSwipeAt)) return;
    lastSwipeAt = now;
    clearTimeout(tapTimer);
    tapTimer = undefined;
    const before = state;
    if (state.screen === "inbox") {
      // A list event without an index means the first row, not "keep the old
      // highlight". A host without a native list (the browser preview, or a
      // ring event that bypasses it) still moves our own highlight.
      if (input.fromList) state = setInboxFocus(state, input.listIndex ?? 0);
      else state = moveFocus(state, input.kind === "up" ? -1 : 1);
    } else {
      state = moveFocus(state, input.kind === "up" ? -1 : 1);
    }
    maybePersist(before, state);
    render();
    if (state.screen === "review") {
      console.info(`[pinpoint] focus=${state.focus + 1}`);
    }
    return;
  }
  if (input.kind === "double") {
    clearTimeout(tapTimer);
    tapTimer = undefined;
    const now = performance.now();
    if (now - lastDoubleAt < 350) return;
    lastDoubleAt = now;
    dispatch("double");
    return;
  }
  const before = state;
  if (state.screen === "inbox" && input.fromList) {
    state = setInboxFocus(state, input.listIndex ?? 0);
  }
  maybePersist(before, state);
  render();
  clearTimeout(tapTimer);
  const tappedIndex = input.fromList ? input.listIndex : undefined;
  tapTimer = setTimeout(() => {
    tapTimer = undefined;
    dispatch("tap", tappedIndex);
  }, 260);
}

async function dispatch(kind: "tap" | "double", listIndex?: number) {
  const before = state;
  const result = kind === "tap" ? press(state, Date.now(), listIndex) : doubleTap(state);
  state = result.state;
  if (before.screen !== state.screen) {
    console.info(`[pinpoint] screen ${before.screen}->${state.screen}`);
  }
  if (before.recordingStartedAt !== null && state.recordingStartedAt === null && result.effect?.type !== "record-stop") {
    discardRecording();
  }
  maybePersist(before, state);
  render();
  if (result.effect) await runEffect(result.effect);
}

async function runEffect(effect: Effect) {
  switch (effect.type) {
    case "exit":
      console.info("[pinpoint] exit-dialog");
      if (hardware) {
        await hardware.exit();
      } else {
        setText(el.host, "Exit dialog is shown on the glasses only");
      }
      break;
    case "open":
      await openThread(effect.index);
      break;
    case "send":
      await sendReview();
      break;
    case "record-start":
      await startRecording();
      break;
    case "record-stop":
      await stopRecording();
      break;
    case "retry":
      await loadInbox(false);
      break;
    case "retry-deck":
      await retryDeck();
      break;
    case "mark-seen":
      await markSeen();
      break;
    case "task-start":
      await startTask();
      break;
    case "record-discard":
      discardRecording();
      break;
    case "wear-refresh":
      await loadInbox(true);
      break;
  }
}

/**
 * On/off the head. Off mid-recording drops the audio; on lands on the inbox with the status line and
 * "Since you looked" and reloads it, with no gesture. ?mock=1 has no sensor: simulateWear() is the switch.
 */
async function applyWear(worn: boolean) {
  const before = state;
  const result = wearChanged(state, worn);
  state = result.state;
  console.info(`[pinpoint] wear=${worn ? "on" : "off"}${before.screen !== state.screen ? ` screen ${before.screen}->${state.screen}` : ""}`);
  maybePersist(before, state);
  render();
  if (result.effect) await runEffect(result.effect);
}

/** For the browser preview and the website: a stand-in for the wear sensor. */
export function simulateWear(worn: boolean) {
  const mock = api as { simulateWear?: (on: boolean) => void };
  mock.simulateWear?.(worn);
  void applyWear(worn);
}

declare global {
  interface Window { pinpoint?: { simulateWear: (worn: boolean) => void; worn: () => boolean | null } }
}
window.pinpoint = { simulateWear, worn: () => state.worn };

// ?mock=1&wear=2000 : two seconds after boot, take the glasses off and put them on (for the simulator).
const wearDemo = Number(params.get("wear"));
if (forceMock && Number.isFinite(wearDemo) && wearDemo > 0) {
  setTimeout(() => {
    simulateWear(false);
    setTimeout(() => simulateWear(true), 600);
  }, wearDemo);
}

function unreachableText(): string {
  if (state.desk && !state.desk.online) {
    return "Your computer is offline.\nStart npm run desk, then tap to retry.";
  }
  return state.cloud
    ? "Can't reach Pinpoint Cloud.\nCheck your phone's internet.\nTap to retry."
    : "Can't reach the local server.\nStart it, then tap to retry.";
}

function shortUnreachable(): string {
  if (state.desk && !state.desk.online) return "Your computer is offline. Tap to retry.";
  return state.cloud
    ? "Can't reach Pinpoint Cloud. Tap to retry."
    : "Can't reach the local server. Tap to retry.";
}

async function loadInbox(silent: boolean) {
  if (inboxInFlight) return;
  inboxInFlight = true;
  try {
    if (!silent) {
      state = markLoading(state);
      render();
    }
    const [inboxResult, healthResult] = await Promise.allSettled([api.inbox(), api.health()]);
    if (inboxResult.status === "fulfilled") {
      state = adoptInbox(state, inboxResult.value.items, {
        demo: api.mode === "demo",
        offline: false,
        status: inboxResult.value.status ?? null,
      });
      if (healthResult.status === "fulfilled") state = applyHealth(state, healthResult.value);
    } else {
      console.warn("[pinpoint] inbox", inboxResult.reason);
      if (healthResult.status === "fulfilled") state = applyHealth(state, healthResult.value);
      if (!silent || state.screen === "inbox") state = markOffline(state, unreachableText());
    }
    render();
  } finally {
    inboxInFlight = false;
  }
  if (state.screen === "inbox") {
    console.info(`[pinpoint] screen=inbox items=${state.inbox.length}${state.demo ? " demo" : ""}`);
    console.info(`[pinpoint] inbox-ids=${state.inbox.map((item) => item.threadId).join(",")}`);
    console.info(`[pinpoint] inbox-header="${pageFor(state, Date.now()).title}"`);
  }
}

async function boot() {
  console.info(`[pinpoint] server=${forceMock ? "mock" : SERVER_URL}`);
  const persona = await getSamplePersona();
  state = { ...state, persona };
  if (!forceMock) {
    api = new HttpPinpointApi(SERVER_URL, { sample: persona });
    await loadInbox(false);
  } else {
    api.setSample?.(persona);
    const [result, health] = await Promise.all([api.inbox(), api.health()]);
    state = adoptInbox(state, result.items, { demo: true, offline: false, status: result.status ?? null });
    state = applyHealth(state, health);
    render();
  }
  console.info(`[pinpoint] mode=${state.demo ? "demo" : "live"} screen=inbox items=${state.inbox.length}`);
  console.info(`[pinpoint] inbox-ids=${state.inbox.map((item) => item.threadId).join(",")}`);
  console.info(`[pinpoint] inbox-header="${pageFor(state, Date.now()).title}"`);
}

async function openThread(index: number) {
  const item = state.inbox[index];
  if (!item) return;
  await openThreadItem(item);
}

async function retryDeck() {
  const threadId = state.reviewThreadId;
  if (!threadId) return;
  const item = state.inbox.find((entry) => entry.threadId === threadId) ?? {
    threadId,
    title: state.reviewTitle || threadId,
    project: "",
    attention: "report",
    summary: "",
    updatedAt: new Date().toISOString(),
    deckReady: false,
    pointCount: 0,
    draftNotes: 0,
  } satisfies InboxItem;
  await openThreadItem(item);
}

async function openThreadItem(item: InboxItem) {
  state = startReview(state, item);
  render();
  console.info(`[pinpoint] opening=${item.threadId}`);
  const deadline = Date.now() + DECK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const result = await api.deck(item.threadId);
      if (state.loadingThreadId !== item.threadId) return;
      if ("pending" in result) {
        await sleep(700);
        continue;
      }
      const before = state;
      state = openDeck(state, result);
      if ((state.screen === "review" || state.screen === "options") && (params.get("workday") === "1" || params.get("readfirst") === "1")) state = startReading(state);
      maybePersist(before, state);
      render();
      console.info(`[pinpoint] screen=review thread=${result.threadId} focus=${state.focus + 1} points=${result.points.length}`);
      console.info(`[pinpoint] review-header="${pageFor(state, Date.now()).title}"`);
      return;
    } catch (error) {
      console.warn("[pinpoint] deck", error);
      if (state.loadingThreadId !== item.threadId) return;
      state = deckFailed(
        state,
        isNetworkFailure(error) ? shortUnreachable() : "Could not load points. Tap to retry.",
        Date.now(),
      );
      render();
      return;
    }
  }
  if (state.loadingThreadId === item.threadId) {
    state = deckFailed(state, "Still building. Tap to retry.", Date.now());
    render();
  }
}

async function startRecording() {
  if (state.recordingStartedAt === null) return;
  recorder.start();
  silence.reset();
  console.info(`[pinpoint] recording point=${focusedPoint(state)?.id ?? "none"}`);
  const ok = await hardware?.mic(true);
  if (ok === false) {
    recorder.stop();
    state = recordingFailed(state, "Mic unavailable. Tap to retry.", Date.now());
    render();
  }
}

function discardRecording() {
  recorder.stop();
  void hardware?.mic(false);
  console.info("[pinpoint] recording discarded");
}

async function stopRecording() {
  if (state.recordingStartedAt === null) return;
  const asking = state.asking;
  const tasking = state.task?.phase === "recording";
  const point = asking || tasking ? undefined : focusedPoint(state);
  const threadId = state.deck?.threadId;
  state = endRecording(state);
  // No silent waits: transcription can take a moment on the live server.
  state = tasking
    ? beginTaskTranscribing(state)
    : asking
      ? beginAskLoading(state)
      : setFlash(state, "Working...", Date.now(), 60_000);
  render();
  await hardware?.mic(false);
  const pcm = recorder.stop();
  console.info(`[pinpoint] voice pcm-bytes=${pcm.length}${asking ? " ask" : tasking ? " task" : ""}`);
  const before = state;
  try {
    const purpose = tasking ? "task" : asking ? "ask" : "note";
    const { text, verdict } = await api.voice(
      pcm,
      point && threadId ? { threadId, pointId: point.id } : threadId ? { threadId } : undefined,
      purpose,
    );
    if (tasking) {
      // A double-tap while transcribing cancelled the task; drop the late words.
      if (state.task?.phase !== "transcribing") return;
      state = taskHeard(state, text, Date.now());
      console.info(`[pinpoint] task heard="${text}"`);
      render();
      return;
    }
    if (asking) {
      await answerQuestion(threadId, text);
      return;
    }
    state = applyVoice(state, text, Date.now(), verdict);
    maybePersist(before, state);
    const noted = point ? noteFor(state, point.id) : undefined;
    console.info(`[pinpoint] note=${point?.id ?? "none"} verdict=${noted?.verdict ?? "none"} text="${text}"`);
    if (state.pendingEdit) await applyPendingEdit();
    console.info(`[pinpoint] review-header="${pageFor(state, Date.now()).title}"`);
  } catch (error) {
    console.warn("[pinpoint] voice", error);
    const message = isNetworkFailure(error)
      ? (state.cloud ? "Can't reach Pinpoint Cloud. Try again." : "Can't reach the local server. Try again.")
      : "Voice failed. Try again.";
    if (tasking) {
      if (state.task?.phase === "transcribing") state = setFlash(cancelTask(state), message, Date.now());
    } else if (asking) {
      state = askFailed(state, message, Date.now());
    } else {
      state = setFlash(state, message, Date.now());
    }
  }
  render();
}

/** The spoken question goes to POST /api/ask; its answer stays above the review. */
async function answerQuestion(threadId: string | undefined, question: string) {
  // A double-tap while "Looking..." dismissed the question; a late answer must not reopen it.
  if (!state.askLoading || state.deck?.threadId !== threadId) return;
  if (!threadId || !api.ask) {
    state = askFailed(state, "Ask is not available here.", Date.now());
    render();
    return;
  }
  try {
    const result = await api.ask(threadId, question);
    if (!state.askLoading) return;
    state = applyAsk(state, question, result);
    console.info(`[pinpoint] ask ok=${result.ok} point=${result.pointId ?? "none"} text="${question}"`);
  } catch (error) {
    console.warn("[pinpoint] ask", error);
    if (!state.askLoading) return;
    state = askFailed(
      state,
      isNetworkFailure(error)
        ? state.cloud
          ? "Can't reach Pinpoint Cloud. Try again."
          : "Can't reach the local server. Try again."
        : "Ask failed. Try again.",
      Date.now(),
    );
  }
  render();
}

/** One tap on "Start": POST /api/task, then say which agent took it. */
async function startTask() {
  const text = state.task?.text;
  if (!text) return;
  if (!api.task) {
    state = taskFailed(state, "New task is not available here.");
    render();
    return;
  }
  try {
    const result = await api.task(text);
    if (state.task?.phase !== "starting") return;
    state = applyTask(state, result, Date.now());
    console.info(`[pinpoint] task ok=${result.ok} agent=${result.agent ?? "none"} title="${result.title ?? ""}"`);
  } catch (error) {
    console.warn("[pinpoint] task", error);
    state = taskFailed(
      state,
      isNetworkFailure(error) ? shortUnreachable() : "Couldn't start it. Try again.",
    );
  }
  render();
}

/** "Started · Codex" has been up long enough; the inbox comes back by itself. */
function finishTask() {
  if (state.screen !== "task" || state.task?.phase !== "started") return;
  state = cancelTask(state);
  render();
  console.info(`[pinpoint] screen=inbox items=${state.inbox.length} after-task`);
  void loadInbox(true);
}

/** "Mark seen" on a "Since you looked" list: one tap, no countdown, back to the inbox. */
async function markSeen(threadId = state.deck?.threadId ?? state.pendingSend?.threadId) {
  if (!threadId || sendInFlight) return;
  sendInFlight = true;
  try {
    const result = await api.send(threadId);
    if (!result.ok) {
      state = sendFailed({ ...state, pendingSend: null }, "Couldn't mark seen. Try again.", Date.now());
      render();
      return;
    }
    state = setFlash(finishSend(state), "Marked seen", Date.now(), 2_500);
    render();
    console.info(`[pinpoint] marked-seen=${threadId}`);
    void loadInbox(true);
  } catch (error) {
    console.warn("[pinpoint] mark seen", error);
    state = sendFailed(
      { ...state, pendingSend: null },
      isNetworkFailure(error) ? shortUnreachable() : "Couldn't mark seen. Try again.",
      Date.now(),
    );
    render();
  } finally {
    sendInFlight = false;
  }
}

/** Sample only: Everyday, Developer or Mixed. Remember it and reload the inbox from that story. */
async function choosePersona(persona: SamplePersona) {
  if (state.workspace !== "sample" || persona === state.persona || sendInFlight || state.sending) return;
  samplePoll++;
  api.setSample?.(persona);
  void setSamplePersona(persona);
  state = setPersona(state, persona);
  render();
  console.info(`[pinpoint] sample-persona=${persona}`);
  await loadInbox(false);
  state = setFlash(state, `Sample: ${persona}`, Date.now(), 2_500);
  render();
}

/**
 * A 'draft' point is fixed in place: POST the spoken note and show the returned
 * sentence at once. The note stays saved if the edit fails.
 */
async function applyPendingEdit() {
  const pending = state.pendingEdit;
  if (!pending) return;
  const before = state;
  try {
    const result = await api.edit(pending.threadId, pending.pointId, pending.text);
    state = applyEdit(state, result);
    console.info(`[pinpoint] edit=${pending.pointId} ok=${result.ok} method=${result.method ?? "none"} after="${result.after ?? ""}"`);
  } catch (error) {
    console.warn("[pinpoint] edit", error);
    state = applyEdit(state, {
      ok: false,
      pointId: pending.pointId,
      before: "",
      error: "Couldn't change this line",
    });
  }
  maybePersist(before, state);
  render();
}

async function sendReview() {
  const threadId = state.deck?.threadId ?? state.pendingSend?.threadId;
  if (!threadId || sendInFlight || state.sending) return;
  // A debounced autosave must not land after send clears the draft and
  // recreate it with the notes that were just delivered.
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const known = new Map<string, ThreadAttention>(
    state.inbox.map((item) => [item.threadId, item.attention]),
  );
  if (state.deck) known.set(state.deck.threadId, state.deck.attention);
  state = markSending(state);
  render();
  sendInFlight = true;
  try {
    const draft = draftFor(state, Date.now());
    if (draft) await api.putReview(draft);
    const result = await api.send(threadId);
    if (!result.ok) {
      console.warn("[pinpoint] send rejected", result.error);
      state = sendFailed(state, "Send failed. Try again.", Date.now());
      render();
      return;
    }
    console.info(`[pinpoint] sent ${result.delivered} lines=${result.receipt?.lines.length ?? 0}`);
    state = showReceipt(state, result, Date.now());
    render();
    if (state.workspace === "sample") void pollSampleReply(known);
  } catch (error) {
    console.warn("[pinpoint] send", error);
    state = sendFailed(
      state,
      isNetworkFailure(error) ? shortUnreachable() : "Send failed. Try again.",
      Date.now(),
    );
    render();
  } finally {
    sendInFlight = false;
  }
}

/** The sample agent replies about 5 s after a send; refresh quietly until it lands. */
async function pollSampleReply(known: Map<string, ThreadAttention>) {
  const run = ++samplePoll;
  for (let attempt = 0; attempt < SAMPLE_POLL_ATTEMPTS; attempt++) {
    await sleep(SAMPLE_POLL_MS);
    if (run !== samplePoll || state.workspace !== "sample") return;
    await loadInbox(true);
    if (run !== samplePoll) return;
    const reply = state.inbox.find((item) => {
      const before = known.get(item.threadId);
      return item.attention === "report" && before !== "report";
    });
    if (reply) {
      console.info(`[pinpoint] sample-reply=${reply.threadId}`);
      if (state.screen === "inbox") {
        state = setFlash(state, "Agent replied", Date.now(), 3_000);
        render();
      }
      return;
    }
  }
}

function finishSent() {
  if (state.screen !== "receipt") return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  state = finishSend(state);
  render();
  console.info(`[pinpoint] screen=inbox items=${state.inbox.length} focus=${state.inboxFocus}`);
  void loadInbox(true);
}

async function refreshCurrent() {
  const deck = state.deck;
  if (!deck) {
    await retryDeck();
    return;
  }
  try {
    const result = await api.deck(deck.threadId);
    if ("pending" in result) {
      state = setFlash(state, "Still building points", Date.now(), 2_500);
    } else if (state.deck?.threadId === deck.threadId) {
      state = mergeDeck(state, result);
      state = setFlash(state, "Refreshed", Date.now(), 2_000);
      console.info(`[pinpoint] refreshed points=${result.points.length}`);
    }
  } catch (error) {
    console.warn("[pinpoint] refresh", error);
    state = setFlash(state, "Refresh failed", Date.now(), 3_000);
  }
  render();
}

async function readOnPhone() {
  const deck = state.deck;
  const point = focusedPoint(state) ?? deck?.points[deck.points.length - 1];
  if (!deck || !point) return;
  if (state.workspace === "sample") {
    state = setFlash(state, "No phone link in sample workspace", Date.now(), 4_000);
    render();
    return;
  }
  try {
    const result = await api.phone(deck.threadId, point.id);
    if (result.link) console.info(`[pinpoint] phone-link=${result.link}`);
    state = setFlash(state, result.ok ? "Link ready on phone" : "Phone link failed", Date.now(), 3_000);
  } catch (error) {
    console.warn("[pinpoint] phone", error);
    state = setFlash(state, "Phone link failed", Date.now(), 3_000);
  }
  render();
}

/** Switch the glasses between the icon layer and words only; remembered for next time. */
async function toggleIcons() {
  if (!hardware) return;
  const on = !hardware.iconsOn();
  await setIconsPreference(on);
  await hardware.setIcons(on);
  state = setFlash(state, hardware.iconsOn() ? "Icons on" : "Words only", Date.now(), 2_500);
  render();
}

async function handleMenu(id: number) {
  const now = Date.now();
  if (now - lastMenuAt < 300) return;
  lastMenuAt = now;
  if (state.screen === "reader") {
    if (id>=MENU.readPoint && id<MENU.readPoint+100) state=reviewReadingPoint(state,id-MENU.readPoint);
    else if (id===MENU.readRestart) state=startReading(state,true);
    else if ([MENU.readSlow,MENU.readNormal,MENU.readFast].includes(id as 16|17|18) && state.reading) state={...state,reading:{...state.reading,reader:readerSetSpeed(state.reading.reader,id===MENU.readSlow?120:id===MENU.readFast?180:150,now)}};
    render();return;
  }
  if (id===MENU.read && state.deck) {state=startReading(state);render();return;}
  if (id === MENU.icons) {
    await toggleIcons();
    return;
  }
  if (id === MENU.reset) {
    await resetSampleWorkspace();
    return;
  }
  const persona = personaForMenu(id);
  if (persona) {
    if (state.screen === "inbox") await choosePersona(persona);
    return;
  }
  if (state.screen === "inbox") {
    if (id === MENU.refresh) await loadInbox(false);
    if (id === MENU.agree) {
      const item = state.inbox[state.inboxFocus];
      if (item && item.attention !== "question" && item.kind !== "catch-up") {
        state = startInboxCountdown(state, item, now);
        render();
        console.info(`[pinpoint] agree-send=${item.threadId}`);
      }
    }
    if (id === MENU.markSeen) {
      const item = state.inbox[state.inboxFocus];
      if (item?.kind === "catch-up") {
        state = startMarkSeen(state, item);
        render();
        await markSeen(item.threadId);
      }
    }
    if (id === MENU.newTask) {
      // The next sentence is the request; it stops by itself when you stop talking.
      state = beginTask(state, now);
      if (state.screen !== "task") return;
      render();
      console.info("[pinpoint] task-start");
      await startRecording();
    }
    return;
  }
  if (isCatchUp(state)) {
    if (id === MENU.markSeen && state.deck && !state.sending) {
      state = { ...state, sending: true };
      render();
      await markSeen();
    } else if (id === MENU.refresh) {
      await refreshCurrent();
    }
    return;
  }
  switch (id) {
    case 1:
      // "Send review" is the same undo countdown as the Send row.
      if (state.screen === "countdown") {
        state = cancelCountdown(state);
        render();
      } else {
        state = startCountdown(state, Date.now());
        render();
      }
      break;
    case 2:
      await readOnPhone();
      break;
    case 3: {
      const before = state;
      state = clearNotes(state, Date.now());
      maybePersist(before, state);
      render();
      break;
    }
    case MENU.refresh:
      await refreshCurrent();
      break;
    case MENU.ask:
      // Ask: the same microphone as a note, but the words become a question.
      if (state.screen !== "review" || !state.deck || state.recordingStartedAt !== null) break;
      state = beginAsk(state, Date.now());
      render();
      console.info("[pinpoint] ask-start");
      await startRecording();
      break;
  }
}

async function resetSampleWorkspace() {
  if (state.workspace !== "sample" || resetInFlight || sendInFlight || state.sending) return;
  samplePoll++;
  resetInFlight = true;
  updatePhone();
  try {
    await api.resetSample();
    state = resetWorkspace(state);
    render();
    await loadInbox(false);
    state = setFlash(state, "Sample reset", Date.now(), 3_000);
    console.info("[pinpoint] sample-reset");
    render();
  } catch (error) {
    console.warn("[pinpoint] reset sample", error);
    state = setFlash(
      state,
      isNetworkFailure(error) ? shortUnreachable() : "Reset failed. Try again.",
      Date.now(),
    );
    render();
  } finally {
    resetInFlight = false;
    updatePhone();
  }
}

/** Drop an in-flight recording and say so; returns false when idle. */
function abortRecording(message: string): boolean {
  const { state: next, discard } = recordingOnSurface(state);
  if (!discard) return false;
  state = next;
  recorder.stop();
  void hardware?.mic(false);
  state = setFlash(state, message, Date.now(), 3_000);
  console.info("[pinpoint] recording aborted");
  return true;
}

function stopRecordingForBackground() {
  if (abortRecording("Recording stopped")) render();
}

function onForeground() {
  // Coming back from a lock or an overlay cancels any recording and closes the
  // microphone. It is never re-armed automatically; the user taps to start.
  if (abortRecording("Recording canceled")) render();
  void hardware?.mic(false);
  const now = Date.now();
  if (now - bootedAt < 2_500) return;
  if (now - lastForegroundRefresh < 1_500) return;
  lastForegroundRefresh = now;
  void loadInbox(state.offline ? false : true);
}

function emit(kind: "up" | "down" | "tap" | "double") {
  if (kind === "up" || kind === "down") handleInput({ kind });
  else if (kind === "tap") handleInput({ kind: "tap" });
  else handleInput({ kind: "double" });
}

el.up.addEventListener("click", () => emit("up"));
el.down.addEventListener("click", () => emit("down"));
el.tap.addEventListener("click", () => emit("tap"));
el.double.addEventListener("click", () => emit("double"));
el.wear.addEventListener("click", () => simulateWear(state.worn === false));
el.menuButton.addEventListener("click", () => {
  el.menu.hidden = !el.menu.hidden;
  if (!el.menu.hidden) renderMenu();
});
el.resetSample.addEventListener("click", () => { void resetSampleWorkspace(); });
el.retry.addEventListener("click", () => { void loadInbox(false); });
el.iconsButton.addEventListener("click", () => { void toggleIcons(); });
el.deskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void connectDesk();
});
el.unpairDesk.addEventListener("click", () => { void disconnectDesk(); });

// SDK hosts report FOREGROUND_ENTER/EXIT; browsers and other hosts get this.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { state=pauseReading(state); stopRecordingForBackground(); render(); }
  else onForeground();
});

function renderMenu() {
  const wasPlaying = state.reading?.reader.playing;
  state = pauseReading(state);
  if (wasPlaying) render();
  const page = livePage();
  el.menuItems.replaceChildren();
  for (const item of page.menu) {
    const button = document.createElement("button");
    button.type = "button";
    const icon = MENU_ICON[item.id];
    if (icon) button.append(iconNode(icon, 16));
    button.append(document.createTextNode(item.label));
    button.addEventListener("click", () => {
      el.menu.hidden = true;
      void handleMenu(item.id);
    });
    el.menuItems.append(button);
  }
  if (page.menu.length === 0) {
    const empty = document.createElement("span");
    empty.textContent = "This screen has no menu items.";
    el.menuItems.append(empty);
  }
}

/** The shortcuts that are hold-menu entries: Gmail's e, c and /, and refresh. Only fire when the screen offers them. */
function runShortcut(shortcut: "agree" | "ask" | "newTask" | "refresh") {
  const id = { agree: MENU.agree, ask: MENU.ask, newTask: MENU.newTask, refresh: MENU.refresh }[shortcut];
  if (livePage().menu.some((entry) => entry.id === id)) void handleMenu(id);
}

// One key map for every surface (shared/controls.ts): j/k and the arrows move, Enter/o open, Esc/u/Backspace
// go back, h/m hold, e agrees, c starts a task, / asks, r refreshes.
window.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  // A focused button keeps its own Enter; typing in a field is never a shortcut.
  if (target instanceof HTMLButtonElement || target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
  if (event.key === "w" || event.key === "W") {
    simulateWear(state.worn === false);
    event.preventDefault();
    return;
  }
  const action = keyAction(event.key);
  if (!action) return;
  if (action.kind === "shortcut") runShortcut(action.shortcut);
  else if (action.gesture === "hold") {
    el.menu.hidden = !el.menu.hidden;
    if (!el.menu.hidden) renderMenu();
  } else emit(action.gesture);
  event.preventDefault();
});

/** Static icons in the page markup: `<span class="ico" data-icon="tap">`. */
function hydrateIcons() {
  document.querySelectorAll<HTMLElement>("[data-icon]").forEach((node) => {
    const id = node.dataset.icon ?? "";
    if (isIconId(id)) node.innerHTML = iconSvg(id as IconId, node.closest(".gestures") && !node.closest(".does") ? 30 : 20);
  });
  el.keys.replaceChildren();
  for (const entry of SHORTCUT_LEGEND) {
    const item = document.createElement("li");
    item.title = entry.name;
    item.setAttribute("aria-label", `${entry.key}: ${entry.name}`);
    const key = document.createElement("kbd");
    key.textContent = entry.key;
    const name = document.createElement("span");
    name.textContent = entry.name;
    item.append(key, iconNode(entry.icon, 16, "cool"), name);
    el.keys.append(item);
  }
}
hydrateIcons();

render();

if (DEVICE_BUILD) el.modeLink.hidden = true;

void getIconsPreference().then((icons) => connectEven(
  livePage,
  handleInput,
  (message) => setText(el.host, message),
  { icons, rasterize: rasterizeImage },
)).then((connected) => {
  hardware = connected;
  render();
}).catch((error) => {
  console.info("[pinpoint] glasses host unavailable", error);
  setText(el.host, "Browser preview · no glasses host");
});

void boot();
