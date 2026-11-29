import {
  AudioInputSource,
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  ListContainerProperty,
  ListItemContainerProperty,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
  type EvenAppBridge,
} from "@evenrealities/even_hub_sdk";
import type { PageModel } from "./display";
import { decodeInput, type Input } from "./events";
import { gestureFooter, iconLayoutFor, imageSignature, threadLayout, type ImageBox } from "./iconlayout";

/** `text` is the words-only layout (always works); `icons` adds image containers with the icon layer. */
export type LayoutMode = "text" | "icons";

export interface TextBox {
  name: string;
  id: number;
  content: string;
  brightness: number;
  x: number;
  y: number;
  width: number;
  height: number;
  capture?: boolean;
  border?: boolean;
  padding?: number;
}

export interface PageLayout {
  text: TextBox[];
  list?: { items: string[] };
  /** Icon layer: image containers placed beside the text. Only present in `icons` mode. */
  images?: ImageBox[];
}

const CAPTURE: Omit<TextBox, "id"> = {
  name: "capture", content: " ", brightness: 1, x: 0, y: 0, width: 576, height: 288, capture: true,
};

function header(page: PageModel, id: number, y = 6, height = 28): TextBox {
  const content = page.subtitle ? `${page.title}\n${page.subtitle}` : page.title;
  return { name: "header", id, content, brightness: 3, x: 16, y, width: 544, height };
}

export function layoutFor(page: PageModel, mode: LayoutMode = "text"): PageLayout {
  if (mode === "icons") {
    const icons = iconLayoutFor(page);
    if (icons) return { text: icons.text, images: icons.images };
  }
  return textLayoutFor(page);
}

function textLayoutFor(page: PageModel): PageLayout {
  if (page.kind === "inbox") {
    if (page.list) {
      return {
        text: [
          header(page, 1, 8, 56),
          ...(page.cues ? gestureFooter(page, false, 3, 0).text :
            [{ name: "footer", id: 3, content: page.footer, brightness: 2, x: 16, y: 252, width: 544, height: 30 }]),
        ],
        list: { items: page.list },
      };
    }
    return {
      text: [
        { ...CAPTURE, id: 1 },
        header(page, 2, 8, 56),
        {
          name: "message", id: 3, content: page.message ?? "", brightness: 3,
          x: 20, y: 96, width: 536, height: 128, border: true,
        },
        ...(page.cues ? gestureFooter(page, false, 4, 0).text :
          [{ name: "footer", id: 4, content: page.footer, brightness: 2, x: 16, y: 252, width: 544, height: 30 }]),
      ],
    };
  }

  if (page.body) return { text: threadLayout(page, false).text };

  if (page.kind === "review") {
    const boxes: TextBox[] = [
      { ...CAPTURE, id: 1 },
      header(page, 2, 4),
    ];
    page.rows.forEach((row, index) => {
      boxes.push({
        name: `row${index + 1}`, id: 3 + index, content: row.text, brightness: row.brightness,
        x: 18, y: 38 + index * 29, width: 540, height: 28,
      });
    });
    const paneId = 3 + page.rows.length;
    boxes.push({
      name: "pane", id: paneId, content: page.pane ?? "", brightness: 2,
      x: 18, y: 157, width: 540, height: 90, border: true, padding: 2,
    });
    boxes.push({
      name: "footer", id: paneId + 1, content: page.footer, brightness: 2,
      x: 18, y: 250, width: 540, height: 30,
    });
    return { text: boxes };
  }

  if (page.kind === "options") {
    const boxes: TextBox[] = [
      { ...CAPTURE, id: 1 },
      header(page, 2, 6),
    ];
    page.rows.forEach((row, index) => {
      boxes.push({
        name: `opt${index + 1}`, id: 3 + index, content: row.text, brightness: row.brightness,
        x: 18, y: 42 + index * 31, width: 540, height: 29,
      });
    });
    boxes.push({
      name: "footer", id: 3 + page.rows.length, content: page.footer, brightness: 2,
      x: 18, y: 250, width: 540, height: 30,
    });
    return { text: boxes };
  }

  return {
    text: [
      { ...CAPTURE, id: 1 },
      header(page, 2, 44),
      {
        name: "pane", id: 3, content: page.pane ?? "", brightness: 4,
        x: 36, y: 88, width: 504, height: 84,
      },
      { name: "footer", id: 4, content: page.footer, brightness: 2, x: 16, y: 236, width: 544, height: 30 },
    ],
  };
}

function toTextContainers(boxes: readonly TextBox[]): TextContainerProperty[] {
  return boxes.map((box) => new TextContainerProperty({
    xPosition: box.x,
    yPosition: box.y,
    width: box.width,
    height: box.height,
    containerID: box.id,
    containerName: box.name,
    content: box.content,
    isEventCapture: box.capture ? 1 : 0,
    borderWidth: box.border ? 1 : 0,
    borderColor: 4,
    paddingLength: box.padding ?? (box.border ? 6 : 0),
    textColor: box.brightness,
  }));
}

function toImages(images: readonly ImageBox[] | undefined): ImageContainerProperty[] {
  return (images ?? []).map((box) => new ImageContainerProperty({
    xPosition: box.x,
    yPosition: box.y,
    width: box.width,
    height: box.height,
    containerID: box.id,
    containerName: box.name,
  }));
}

function toMenu(page: PageModel): MenuContainerProperty | undefined {
  if (page.menu.length === 0) return undefined;
  return new MenuContainerProperty({
    menuItems: page.menu.map((item) => new MenuItemProperty({ itemName: item.label, itemID: item.id })),
  });
}

function toList(page: PageModel): ListContainerProperty[] {
  if (!page.list) return [];
  return [new ListContainerProperty({
    xPosition: 16,
    yPosition: 70,
    width: 544,
    height: page.cues ? 149 : 174,
    containerID: 2,
    containerName: "list",
    isEventCapture: 1,
    borderWidth: 0,
    paddingLength: 0,
    itemContainer: new ListItemContainerProperty({
      itemCount: page.list.length,
      itemWidth: 500,
      isItemSelectBorderEn: 1,
      itemName: page.list,
    }),
  })];
}

export function createLayout(page: PageModel, mode: LayoutMode = "text"): CreateStartUpPageContainer {
  const layout = layoutFor(page, mode);
  const text = toTextContainers(layout.text);
  const list = layout.images ? [] : toList(page);
  const images = toImages(layout.images);
  return new CreateStartUpPageContainer({
    containerTotalNum: text.length + list.length + images.length,
    textObject: text,
    listObject: list,
    ...(images.length > 0 ? { imageObject: images } : {}),
    menuObject: toMenu(page),
  });
}

export function rebuildLayout(page: PageModel, mode: LayoutMode = "text"): RebuildPageContainer {
  const layout = layoutFor(page, mode);
  const text = toTextContainers(layout.text);
  const list = layout.images ? [] : toList(page);
  const images = toImages(layout.images);
  return new RebuildPageContainer({
    containerTotalNum: text.length + list.length + images.length,
    textObject: text,
    listObject: list,
    ...(images.length > 0 ? { imageObject: images } : {}),
    menuObject: toMenu(page),
  });
}

function shapeOf(page: PageModel, layout: PageLayout): string {
  // A change in grouped text geometry needs a rebuild, not only text upgrades.
  const key = (box: { name: string; x: number; y: number; width: number; height: number }) =>
    `${box.name}:${box.x},${box.y},${box.width},${box.height}`;
  return `${page.kind}:${layout.list?.items.length ?? "-"}:${layout.text.map(key).join("|")}:${layout.images?.map(key).join("|") ?? "-"}`;
}

function menuSignature(page: PageModel): string {
  return page.menu.map(item => `${item.id}:${item.label}`).join("\u0001");
}

function fullSignature(page: PageModel, layout: PageLayout): string {
  return [
    shapeOf(page, layout),
    page.title,
    page.subtitle ?? "",
    page.list?.join("\u0001") ?? "",
    page.message ?? "",
    page.rows.map((row) => `${row.brightness}:${row.text}`).join("\u0001"),
    page.pane ?? "",
    page.body?.map(line => `${line.brightness}:${line.text}`).join("\u0001") ?? "",
    page.footer,
    page.menu.map((item) => `${item.id}:${item.label}`).join("\u0001"),
    layout.images
      ? [...layout.text.map(signature), ...layout.images.map(imageSignature)].join("\u0001")
      : "",
  ].join("\u0002");
}

function signature(box: TextBox): string {
  return `${box.brightness}\u0000${box.content}`;
}

/**
 * One bridge write at a time. The SDK transport is asynchronous and the page
 * can change while a rebuild is in flight, so overlapping calls can interleave
 * with containers being replaced. A failed write must not stall the writes
 * behind it.
 */
export class SerialWrites {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export type ExitDialogStep = "ignore" | "repaint" | "close";

/**
 * The exit dialog inverts the foreground pair: ENTER means the dialog just
 * appeared (the host already cleared our page), EXIT means the user answered
 * "No" (the dialog closed and the page is still blank). Either way the page
 * must be repainted; SYSTEM_EXIT/ABNORMAL_EXIT means the app is really going
 * away, so only the flag is cleared.
 */
export function exitDialogStep(
  open: boolean,
  type: OsEventTypeList | undefined,
): ExitDialogStep {
  if (!open) return "ignore";
  if (
    type === OsEventTypeList.FOREGROUND_ENTER_EVENT ||
    type === OsEventTypeList.FOREGROUND_EXIT_EVENT
  ) {
    return "repaint";
  }
  if (
    type === OsEventTypeList.SYSTEM_EXIT_EVENT ||
    type === OsEventTypeList.ABNORMAL_EXIT_EVENT
  ) {
    return "close";
  }
  return "ignore";
}

export interface ConnectEvenOptions {
  /** Injectable for tests; production waits for the host bridge. */
  bridge?: EvenAppBridge;
  /** Start with the icon layer on. It switches itself off, and says so, if the host rejects an image. */
  icons?: boolean;
  /** Draws one image box to PNG bytes (base64). Production draws on a canvas; tests inject a stub. */
  rasterize?: (box: ImageBox) => Promise<string>;
}

/** An image the host refused: the icon layer cannot be trusted on this device, so fall back to words. */
class ImageRejected extends Error {}

export async function connectEven(
  getPage: () => PageModel,
  onInput: (input: Input) => void,
  setHostStatus: (message: string) => void,
  options: ConnectEvenOptions = {},
) {
  const bridge = options.bridge ?? await waitForEvenAppBridge();
  const rasterize = options.rasterize;
  // The first page is always the words-only layout, which is the one proven on the host. The icon layer
  // is rebuilt on top of it on the first render, so a host that rejects images still has a screen.
  let mode: LayoutMode = options.icons && rasterize ? "icons" : "text";
  const initial = getPage();
  const result = await bridge.createStartUpPageContainer(createLayout(initial));
  if (result !== StartUpPageCreateResult.success) {
    throw new Error("Even Hub rejected the initial display");
  }
  const initialLayout = layoutFor(initial);
  let shape = shapeOf(initial, initialLayout);
  let menuShape = menuSignature(initial);
  let full = fullSignature(initial, initialLayout);
  let signatures = new Map(initialLayout.text.map((box) => [box.name, signature(box)]));
  const imageSigs = new Map<string, string>();
  let exitDialogOpen = false;
  const writes = new SerialWrites();

  /** Repaint even when the signature says nothing changed. */
  function repaint() {
    return writes.run(() => apply(getPage(), true)).catch((error) => {
      console.error("[pinpoint] display", error);
      setHostStatus("Even Hub display update failed");
    });
  }

  const unsubscribe = bridge.onEvenHubEvent((event) => {
    const step = exitDialogStep(exitDialogOpen, event.sysEvent?.eventType);
    if (step === "repaint") {
      // A cancelled dialog leaves the page blank; rebuild behind it and again
      // when it closes. A repeated host event is harmless because writes queue.
      if (event.sysEvent?.eventType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
        exitDialogOpen = false;
      }
      void repaint();
    } else if (step === "close") {
      exitDialogOpen = false;
    }
    const input = decodeInput(event);
    if (input) onInput(input);
  });
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", (event) => { if (!event.persisted) unsubscribe(); });
  }
  // Wear status (DeviceStatus.isWearing). The first report only seeds it; later flips are events.
  let lastWorn: boolean | undefined;
  const reportWear = (worn: boolean | undefined) => {
    if (typeof worn !== "boolean" || worn === lastWorn) return;
    lastWorn = worn;
    onInput({ kind: "wear", worn });
  };
  const unsubscribeWear = bridge.onDeviceStatusChanged?.((status) => reportWear(status.isWearing));
  void bridge.getDeviceInfo?.().then((info) => reportWear(info?.status.isWearing)).catch(() => undefined);
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", (event) => { if (!event.persisted) unsubscribeWear?.(); });
  }
  const connected = "Glasses connected";
  setHostStatus(connected);
  console.info("[pinpoint] ready");

  /** Send the images that changed. A refusal throws ImageRejected so the caller can drop to words. */
  async function sendImages(images: readonly ImageBox[] | undefined) {
    if (!images || !rasterize) return;
    for (const box of images) {
      const sig = imageSignature(box);
      if (imageSigs.get(box.name) === sig) continue;
      const data = await rasterize(box);
      const outcome = await bridge.updateImageRawData(new ImageRawDataUpdate({
        containerID: box.id,
        containerName: box.name,
        imageData: data,
      }));
      if (outcome !== ImageRawDataUpdateResult.success) {
        throw new ImageRejected(`Even Hub rejected image ${box.name}: ${String(outcome)}`);
      }
      imageSigs.set(box.name, sig);
    }
  }

  async function rebuild(page: PageModel, layout: PageLayout) {
    const ok = await bridge.rebuildPageContainer(rebuildLayout(page, mode));
    if (!ok) throw new Error("Even Hub rejected the page rebuild");
    shape = shapeOf(page, layout);
    menuShape = menuSignature(page);
    full = fullSignature(page, layout);
    signatures = new Map(layout.text.map((box) => [box.name, signature(box)]));
    imageSigs.clear();
  }

  async function apply(page: PageModel, force = false) {
    try {
      await applyOnce(page, force);
    } catch (error) {
      if (!(error instanceof ImageRejected)) throw error;
      // Icons are an enhancement. Say so once, go back to words, and stay there until the user turns them on.
      console.error("[pinpoint] icons", error);
      setHostStatus("Icons off: the glasses refused an image");
      mode = "text";
      await rebuild(page, layoutFor(page, mode));
    }
  }

  async function applyOnce(page: PageModel, force: boolean) {
    const layout = layoutFor(page, mode);
    const nextFull = fullSignature(page, layout);
    if (!force && nextFull === full) return;
    const nextShape = shapeOf(page, layout);
    // The native list cannot be edited in place, so the words-only inbox is always rebuilt.
    const mustRebuild = force || nextShape !== shape || menuSignature(page) !== menuShape || (!layout.images && page.kind === "inbox");
    if (mustRebuild) {
      await rebuild(page, layout);
      await sendImages(layout.images);
      return;
    }
    for (const box of layout.text) {
      const next = signature(box);
      if (signatures.get(box.name) === next) continue;
      const ok = await bridge.textContainerUpgrade(new TextContainerUpgrade({
        containerID: box.id,
        containerName: box.name,
        content: box.content,
        textColor: box.brightness,
      }));
      if (!ok) throw new Error(`Even Hub rejected ${box.name}`);
      signatures.set(box.name, next);
    }
    full = nextFull;
    await sendImages(layout.images);
  }

  return {
    render(page: PageModel) {
      return writes.run(() => apply(page)).catch((error) => {
        console.error("[pinpoint] display", error);
        setHostStatus("Even Hub display update failed");
      });
    },
    /** Whether the glasses are drawing the icon layer right now. */
    iconsOn(): boolean {
      return mode === "icons";
    },
    /** Switch the icon layer on or off and repaint. Off always works; on needs a way to draw images. */
    setIcons(on: boolean): Promise<void> {
      mode = on && rasterize ? "icons" : "text";
      return repaint() as Promise<void>;
    },
    async exit() {
      exitDialogOpen = true;
      await writes.run(async () => {
        try {
          if (!await bridge.shutDownPageContainer(1)) setHostStatus("Even Hub exit could not open");
        } catch {
          setHostStatus("Even Hub exit could not open");
        }
      });
    },
    async mic(on: boolean) {
      try {
        return await bridge.audioControl(on, on ? AudioInputSource.Glasses : undefined);
      } catch {
        return false;
      }
    },
  };
}
