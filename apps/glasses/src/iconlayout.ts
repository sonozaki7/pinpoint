// Geometry of the icon layout on the 576 x 288 glasses canvas. Pure: it returns text boxes (the words)
// and image boxes (declarative icon cells) that line up with each other. A DOM-only step (iconpaint.ts)
// turns an image box into pixels; the unit tests check the geometry without one.
//
// Even Hub allows 8 text containers and 4 image containers per page, each image 20-288 x 20-144 px.
// The words are always in the text containers: the images only add who and where (the service, the
// project, the connection), the state of a line beside its word, and a scroll chevron. If images are off
// or fail, the same words are shown in the words-only layout.

import { ACTIONS, GESTURES, compactCueName, cueName } from "../../../shared/controls";
import { APP_ICON, projectBadge, type IconId } from "../../../shared/icons";
import type { PageModel } from "./display";
import type { TextBox } from "./even";
import { LINE_HEIGHT, pxTruncate } from "./textfit";
import { TONE_LEVEL, type Lead, type Tone } from "./visual";

export type Cell =
  | { kind: "icon"; icon: IconId; x: number; y: number; size: number; tone: Tone }
  | { kind: "project"; project: string; x: number; y: number; size: number; tone: Tone }
  | { kind: "label"; text: string; x: number; y: number; size: number; tone: Tone };

export interface ImageBox {
  name: string;
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cells: Cell[];
}

export interface IconLayout {
  text: TextBox[];
  images: ImageBox[];
}

export const MAX_IMAGE_CONTAINERS = 4;
export const IMAGE_MIN = 20;
export const IMAGE_MAX_W = 288;
export const IMAGE_MAX_H = 144;

/** Text containers take ids 1..8; image containers follow, so ids never collide on one page. */
const IMAGE_ID_BASE = 9;

const CAPTURE: Omit<TextBox, "id"> = {
  name: "capture", content: " ", brightness: 1, x: 0, y: 0, width: 576, height: 288, capture: true,
};

const LEAD_ICON = 22;
const INBOX_PITCH = 36;
const INBOX_TOP = 70;
const REVIEW_PITCH = 29;

/** True when the lead draws a project tile beside the service icon. */
function hasProjectTile(lead: Lead | undefined): boolean {
  return Boolean(lead?.app && lead.project && projectBadge(lead.project));
}

/** The lead: a plain icon, or the service's mark with the project's tile beside it. */
function leadCells(lead: Lead | undefined, top: number, height: number): Cell[] {
  if (!lead) return [];
  const y = top + Math.round((height - LEAD_ICON) / 2);
  if (lead.icon) return [{ kind: "icon", icon: lead.icon, x: 2, y, size: LEAD_ICON, tone: lead.tone }];
  if (!lead.app) return [];
  const cells: Cell[] = [{ kind: "icon", icon: APP_ICON[lead.app], x: 2, y, size: LEAD_ICON, tone: lead.tone }];
  if (hasProjectTile(lead) && lead.project) {
    cells.push({ kind: "project", project: lead.project, x: 2 + LEAD_ICON + 4, y, size: LEAD_ICON, tone: lead.tone });
  }
  return cells;
}

/** Width of the header lead image: the service's mark alone, or with the project tile. */
function leadWidth(lead: Lead | undefined): number {
  if (!lead) return 0;
  return hasProjectTile(lead) ? 56 : 30;
}

function image(
  name: string, order: number, x: number, y: number, width: number, height: number, cells: Cell[],
): ImageBox | null {
  if (cells.length === 0) return null;
  return {
    name,
    id: IMAGE_ID_BASE + order,
    x,
    y,
    width: Math.min(IMAGE_MAX_W, Math.max(IMAGE_MIN, width)),
    height: Math.min(IMAGE_MAX_H, Math.max(IMAGE_MIN, height)),
    cells,
  };
}

/** The header words, cut to the room the icons leave (pixels), so nothing runs under an image. */
function header(page: PageModel, id: number, x: number, y: number, width: number, height: number): TextBox {
  const visual = page.visual!;
  const title = pxTruncate(visual.title, width);
  const content = visual.subtitle ? `${title}\n${pxTruncate(visual.subtitle, width)}` : title;
  return { name: "header", id, content, brightness: 3, x, y, width, height };
}

/** The footer words, always: "Tap: talk · Double-tap: back", or a status message such as "Connecting...". */
function footer(page: PageModel, textId: number, y: number, boxes: TextBox[]): void {
  boxes.push({ name: "footer", id: textId, content: page.visual!.footerText, brightness: 2, x: 16, y: y + 2, width: 544, height: 28 });
}

/** Two columns keep gesture names readable without adding more than two text boxes. */
export function gestureFooter(page: PageModel, icons: boolean, textId: number, imageId: number): IconLayout {
  const text: TextBox[] = [];
  const images: ImageBox[] = [];
  const cues = page.cues ?? [];
  for (let column = 0; column < 2; column++) {
    const x = column === 0 ? 18 : 288;
    const group = cues.filter((_, index) => index % 2 === column);
    const indent = icons && group.length ? 29 : 0;
    const words = group.map(cue => icons ? ACTIONS[cue.action].name : cueName(cue)).join("\n");
    text.push({ name: `footer${column + 1}`, id: textId + column, content: words || " ",
      x: x + indent, y: 227, width: 270 - indent, height: 55, brightness: 2 });
    if (icons) pushImages(images, image(`ico-gestures${column + 1}`, imageId + column, x, 227, 26, 55,
      group.map((cue, index) => ({ kind: "icon", icon: GESTURES[cue.gesture].icon, x: 2, y: 3 + 27 * index, size: 20, tone: "warm" }))));
  }
  return { text, images };
}

function pushImages(images: ImageBox[], ...candidates: Array<ImageBox | null>): void {
  for (const candidate of candidates) if (candidate) images.push(candidate);
}

function inboxLayout(page: PageModel): IconLayout {
  const visual = page.visual!;
  const boxes: TextBox[] = [{ ...CAPTURE, id: 1 }];
  const images: ImageBox[] = [];
  const lead = image("ico-lead", page.cues ? 1 : 2, 16, 12, 32, 32, leadCells(visual.lead, 0, 32));
  boxes.push(header(page, 2, lead ? 56 : 16, 8, lead ? 504 : 544, 56));

  if (page.message !== undefined) {
    boxes.push({
      name: "message", id: 3, content: page.message, brightness: 3, x: 20, y: 96, width: 536, height: 128, border: true,
    });
    if (page.cues) {
      const foot = gestureFooter(page, true, 4, 2);
      boxes.push(...foot.text); images.push(...foot.images);
    } else footer(page, 4, 250, boxes);
    pushImages(images, lead);
    return { text: boxes, images };
  }

  const left: Cell[] = [];
  const more: Cell[] = [];
  visual.rows.forEach((row, index) => {
    boxes.push({
      name: `row${index + 1}`, id: 3 + index, content: row.text, brightness: row.brightness,
      x: 76, y: INBOX_TOP + index * INBOX_PITCH + 2, width: 456, height: 30,
    });
    left.push(...leadCells(row.lead, index * INBOX_PITCH, INBOX_PITCH));
    if (row.more) {
      more.push({
        kind: "icon", icon: row.more === "up" ? "up" : "expand", x: 2,
        y: index * INBOX_PITCH + Math.round((INBOX_PITCH - 20) / 2), size: 20, tone: "cool",
      });
    }
  });
  const rowsHeight = visual.rows.length * INBOX_PITCH;
  if (page.cues) {
    const foot = gestureFooter(page, true, 3 + visual.rows.length, 2);
    boxes.push(...foot.text); images.push(...foot.images);
  } else footer(page, 3 + visual.rows.length, 250, boxes);
  pushImages(
    images,
    lead,
    image("ico-rows", 0, 16, INBOX_TOP, 56, rowsHeight, left),
    page.cues ? null : image("ico-more", 1, 536, INBOX_TOP, 24, rowsHeight, more),
  );
  return { text: boxes, images };
}

function reviewLayout(page: PageModel): IconLayout {
  const visual = page.visual!;
  const boxes: TextBox[] = [{ ...CAPTURE, id: 1 }];
  const images: ImageBox[] = [];
  const width = leadWidth(visual.lead);
  const lead = image("ico-lead", 2, 16, 4, width, 28, leadCells(visual.lead, 0, 28));
  boxes.push(header(page, 2, 16 + width + 4, 4, 544 - width - 4, 28));

  const gutter: Cell[] = [];
  visual.rows.forEach((row, index) => {
    boxes.push({
      name: `row${index + 1}`, id: 3 + index, content: row.text, brightness: row.brightness,
      x: 48, y: 38 + index * REVIEW_PITCH, width: 512, height: 28,
    });
    if (row.cue) {
      gutter.push({ kind: "icon", icon: row.cue.icon, x: 4, y: index * REVIEW_PITCH + 4, size: 20, tone: row.cue.tone });
    }
  });
  const paneId = 3 + visual.rows.length;
  boxes.push({
    name: "pane", id: paneId, content: page.pane ?? "", brightness: 2,
    x: 18, y: 157, width: 540, height: 90, border: true, padding: 2,
  });
  footer(page, paneId + 1, 250, boxes);
  pushImages(images, lead, image("ico-rows", 0, 16, 38, 28, visual.rows.length * REVIEW_PITCH, gutter));
  return { text: boxes, images };
}

function optionsLayout(page: PageModel): IconLayout {
  const visual = page.visual!;
  const boxes: TextBox[] = [{ ...CAPTURE, id: 1 }];
  const images: ImageBox[] = [];
  const width = leadWidth(visual.lead);
  const lead = image("ico-lead", 2, 16, 6, width, 28, leadCells(visual.lead, 0, 28));
  boxes.push(header(page, 2, 16 + width + 4, 6, 544 - width - 4, 28));
  page.rows.forEach((row, index) => {
    boxes.push({
      name: `opt${index + 1}`, id: 3 + index, content: row.text, brightness: row.brightness,
      x: 18, y: 42 + index * 31, width: 540, height: 29,
    });
  });
  footer(page, 3 + page.rows.length, 250, boxes);
  pushImages(images, lead);
  return { text: boxes, images };
}

/** Task, countdown, receipt and preview: one pane of words under a lead. */
function paneLayout(page: PageModel): IconLayout {
  const visual = page.visual!;
  const boxes: TextBox[] = [{ ...CAPTURE, id: 1 }];
  const images: ImageBox[] = [];
  const width = leadWidth(visual.lead);
  const lead = image("ico-lead", 2, 16, 44, width, 28, leadCells(visual.lead, 0, 28));
  boxes.push(header(page, 2, 16 + width + 4, 44, 544 - width - 4, 28));
  boxes.push({ name: "pane", id: 3, content: page.pane ?? "", brightness: 4, x: 36, y: 88, width: 504, height: 84 });
  footer(page, 4, 236, boxes);
  pushImages(images, lead);
  return { text: boxes, images };
}

/** Four stationary display rows + one status/note line. The last text box can hold two
 * lines so the two gesture columns still fit the eight-text-container limit. */
function compactThreadLayout(page: PageModel, icons: boolean): IconLayout {
  const visual = page.visual!;
  const lead = icons ? visual.lead : undefined;
  const gutter = lead ? leadWidth(lead) + 4 : 0;
  const images: ImageBox[] = [];
  const text: TextBox[] = [{ ...CAPTURE, id: 1 }];
  const headerWidth = 544 - gutter;
  text.push(page.progressOnly
    ? { name: "header", id: 2, content: pxTruncate(page.subtitle ?? "", headerWidth), brightness: 2,
        x: 16 + gutter, y: 7, width: headerWidth, height: 29 }
    : header(page, 2, 16 + gutter, 6, headerWidth, 55));
  pushImages(images, image("ico-lead", 0, 16, 7, gutter, 28, leadCells(lead, 0, 28)));

  // Group contiguous rows of equal brightness into native text containers.
  // Same y for each row regardless of grouping or whether gestures are visible.
  const startY = page.tightRecipient ? 36 : page.progressOnly ? 48 : 62;
  const rows = page.body ?? [];
  const spans: Array<{ top: number; lines: string[]; brightness: number }> = [];
  for (const [index, row] of rows.entries()) {
    const span = spans.at(-1);
    if (span?.brightness === row.brightness) span.lines.push(row.text || " ");
    else spans.push({ top: startY + index * LINE_HEIGHT, lines: [row.text || " "], brightness: row.brightness });
  }
  // The worst-case choice/anchor shading uses five groups. Put any extra
  // status lines in the last group rather than overflowing the SDK budget.
  if (spans.length > 5) {
    const remaining = spans.splice(5);
    spans[4]!.lines.push(...remaining.flatMap(span => span.lines));
  }
  spans.forEach((span, i) => text.push({ name: `body${i + 1}`, id: i + 3, brightness: span.brightness,
    x: 18, y: span.top, width: 540, height: LINE_HEIGHT * span.lines.length, content: span.lines.join("\n") }));

  const cues = page.cues ?? [];
  const slot = 136;
  if (icons) {
    // Pair icons and words in each small native image; never place an image over a text box.
    // Both strips keep the same geometry when blank, so hiding them doesn't rebuild the page.
    for (let column = 0; column < 2; column++) {
      const cells: Cell[] = [];
      cues.slice(column * 2, column * 2 + 2).forEach((cue, index) => {
        const x = index * slot;
        cells.push({ kind: "icon", icon: GESTURES[cue.gesture].icon, x: x + 2, y: 4, size: 18, tone: "warm" });
        cells.push({ kind: "label", text: compactCueName(cue, true), x: x + 26, y: 14, size: 16, tone: "warm" });
      });
      images.push({ name: `ico-gestures${column + 1}`, id: IMAGE_ID_BASE + 1 + column, x: 16 + column * slot * 2,
        y: 252, width: slot * 2, height: 28, cells });
    }
  } else {
    const content = cues.map(cue => compactCueName(cue, false)).join(" · ");
    text.push({ name: "footer", id: 8, content: pxTruncate(content, 544) || " ", brightness: 2,
      x: 16, y: 252, width: 544, height: 28 });
  }
  return { text, images };
}

export function threadLayout(page: PageModel, icons: boolean): IconLayout {
  if (page.compact) return compactThreadLayout(page, icons);
  const lead = icons ? page.visual?.lead : undefined;
  const width = lead ? leadWidth(lead) + 4 : 0;
  const lines = page.body ?? [];
  const boxes: TextBox[] = [
    { ...CAPTURE, id: 1 },
    header(page, 2, 16 + width, 6, 544 - width, 55),
  ];
  const images: ImageBox[] = [];
  pushImages(images, image("ico-lead", 0, 16, 6, width, 28, leadCells(lead, 0, 28)));
  for (let index = 0; index < 4; index++) {
    const line = lines[index];
    const status = index === 3 && lines[4] ? lines[4].text : undefined;
    const content = line?.text || " ";
    boxes.push({ name: `body${index + 1}`, id: 3 + index, content: status ? `${content}\n${status}` : content,
      x: 18, y: 66 + index * 29, width: 540, height: index === 3 ? 56 : 28, brightness: line?.brightness ?? 1 });
  }
  const foot = gestureFooter(page, icons, 7, 1);
  boxes.push(...foot.text);
  images.push(...foot.images);
  return { text: boxes, images };
}

/**
 * The icon layout for a page, or null when the page has no visual description (the text layout is then
 * used). Text boxes carry all the words; image boxes add the service, project, connection and row state.
 */
export function iconLayoutFor(page: PageModel): IconLayout | null {
  if (!page.visual) return null;
  if (page.body) return threadLayout(page, true);
  switch (page.kind) {
    case "inbox": return inboxLayout(page);
    case "review": return reviewLayout(page);
    case "options": return optionsLayout(page);
    default: return paneLayout(page);
  }
}

/** A stable fingerprint of an image's content, so an unchanged image is never sent twice. */
export function imageSignature(box: ImageBox): string {
  const cells = box.cells.map((cell) => {
    const base = `${cell.kind}:${cell.x},${cell.y},${cell.size},${TONE_LEVEL[cell.tone]}`;
    return `${base}:${cell.kind === "icon" ? cell.icon : cell.kind === "project" ? cell.project : cell.text}`;
  });
  return `${box.x},${box.y},${box.width},${box.height}|${cells.join(";")}`;
}
