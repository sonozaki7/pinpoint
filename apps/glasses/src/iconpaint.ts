// Draws the shared icon set onto a canvas. DOM only, and only inside functions, so importing this module
// in Node (the unit tests) is harmless. Two callers: the glasses rasterizer (one green, gray levels) and
// the website lens (the same shapes at the lens' own size and colour).

import { ICON_SHAPES, projectBadge, type IconId } from "../../../shared/icons";
import type { Cell, ImageBox } from "./iconlayout";
import { TONE_GRAY, type Tone } from "./visual";

const paths = new Map<string, Path2D>();

function pathFor(d: string): Path2D {
  let path = paths.get(d);
  if (!path) {
    path = new Path2D(d);
    paths.set(d, path);
  }
  return path;
}

/** Draw one icon with its top-left corner at (x, y) in a `size` px square. `weight` is the stroke in 24-grid units. */
export function paintIcon(
  ctx: CanvasRenderingContext2D,
  id: IconId,
  x: number,
  y: number,
  size: number,
  color: string,
  weight = 2,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 24, size / 24);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = weight;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const shape of ICON_SHAPES[id]) {
    if (shape.startsWith("*")) ctx.fill(pathFor(shape.slice(1)));
    else ctx.stroke(pathFor(shape));
  }
  ctx.restore();
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';

/**
 * A project is a rounded tile with its first letter. On the glasses it is an outline in one gray; with
 * `hue` (colour surfaces) it is a filled tile in that hue, so a project is recognisable at a glance.
 */
export function paintProject(
  ctx: CanvasRenderingContext2D,
  project: string,
  x: number,
  y: number,
  size: number,
  color: string,
  hue?: number,
): void {
  const badge = projectBadge(project);
  if (!badge) return;
  ctx.save();
  if (hue === undefined) {
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.5, size / 11);
    roundedRect(ctx, x + 1, y + 1, size - 2, size - 2, size * 0.26);
    ctx.stroke();
    ctx.fillStyle = color;
  } else {
    ctx.fillStyle = `hsl(${hue} 52% 38%)`;
    roundedRect(ctx, x, y, size, size, size * 0.26);
    ctx.fill();
    ctx.fillStyle = "hsl(0 0% 100% / 0.94)";
  }
  ctx.font = `700 ${Math.round(size * 0.58)}px ${SANS}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(badge.letter, x + size / 2, y + size / 2 + size * 0.04);
  ctx.restore();
}

const grayOf = (tone: Tone): string => {
  const level = TONE_GRAY[tone];
  return `rgb(${level}, ${level}, ${level})`;
};

/** Paint one declarative cell as gray on the glasses' black. */
export function paintCell(ctx: CanvasRenderingContext2D, cell: Cell): void {
  const color = grayOf(cell.tone);
  if (cell.kind === "icon") paintIcon(ctx, cell.icon, cell.x, cell.y, cell.size, color, 2.3);
  else if (cell.kind === "project") paintProject(ctx, cell.project, cell.x, cell.y, cell.size, color);
  else {
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = `500 ${cell.size}px ${SANS}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(cell.text, cell.x, cell.y, 106);
    ctx.restore();
  }
}

/** One image container's pixels: gray icons on black. Black is unlit on the glasses, so it reads as clear. */
export function paintImageBox(ctx: CanvasRenderingContext2D, box: ImageBox): void {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, box.width, box.height);
  for (const cell of box.cells) paintCell(ctx, cell);
}

/** PNG bytes of one image box, as base64. The host converts the PNG to its 4-bit gray itself. */
export async function rasterizeImage(box: ImageBox): Promise<string> {
  const canvas = document.createElement("canvas");
  canvas.width = box.width;
  canvas.height = box.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable");
  paintImageBox(ctx, box);
  const url = canvas.toDataURL("image/png");
  return url.slice(url.indexOf(",") + 1);
}
