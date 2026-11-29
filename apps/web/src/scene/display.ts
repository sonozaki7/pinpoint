import type { PageModel } from "../../../glasses/src/display";
import { ACTIONS, GESTURES } from "../../../../shared/controls";
import { APP_ICON, projectBadge } from "../../../../shared/icons";
import { paintIcon, paintProject } from "../../../glasses/src/iconpaint";
import type { Lead, PageVisual, Tone } from "../../../glasses/src/visual";

/** The G2 panel is 576 × 288, one green. Draw it at 2× for a crisp texture. */
const W = 576;
const H = 288;
const SCALE = 2;
const FONT = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
const GREEN = "206, 255, 222";
const GREEN_DIM = "132, 214, 168";
const GREEN_FAINT = "96, 164, 126";
/** Importance as light: the same four tones the glasses' images use. */
const TONE_ALPHA: Record<Tone, number> = { hot: 1, warm: 0.86, cool: 0.62, dim: 0.4 };

function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${text.slice(0, mid).trimEnd()}…`).width <= max) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, Math.max(0, low)).trimEnd()}…`;
}

/** Set the largest font size, from `from` down to `to`, at which `text` fits `max`; false if none does. */
function shrinkToFit(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: number,
  from: number,
  to: number,
  max: number,
): void {
  for (let size = from; size >= to; size -= 0.5) {
    ctx.font = `${weight} ${size}px ${FONT}`;
    if (ctx.measureText(text).width <= max) return;
  }
}

/**
 * The glasses wrap their own text to the G2 pixel width; on the big display a
 * greedy wrap can leave one orphan word on its own line. This keeps the same
 * words and balances the lines so a quote reads naturally at this size.
 */
function wrapBalanced(
  ctx: CanvasRenderingContext2D,
  text: string,
  max: number,
  maxLines: number,
): string[] {
  const words = text.split(" ").filter(Boolean);
  if (words.length === 0) return [];
  let natural = 1;
  let width = 0;
  for (const word of words) {
    const wordWidth = ctx.measureText(`${word} `).width;
    if (width > 0 && width + wordWidth > max) {
      natural++;
      width = wordWidth;
    } else {
      width += wordWidth;
    }
  }
  const count = Math.min(natural, maxLines);
  if (count <= 1) return [fit(ctx, text, max)];
  const target = Math.min(max, ctx.measureText(text).width / count + 8);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(candidate).width > target && lines.length < count - 1) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  while (lines.length > count) {
    const last = lines.pop() as string;
    lines[lines.length - 1] = `${lines[lines.length - 1]} ${last}`;
  }
  return lines.map((entry) => fit(ctx, entry, max));
}

/**
 * Paints the real `PageModel` the glasses app returns. The same canvas is the
 * hero's lens texture and the large display in first person, so what you see is
 * the app's own screen, not a mock-up.
 */
export class LensPainter {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private page: PageModel | null = null;
  private compact = false;
  private secondary = 13;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    canvas.width = W * SCALE;
    canvas.height = H * SCALE;
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) throw new Error("Canvas 2D is unavailable");
    this.ctx = ctx;
    this.ctx.scale(SCALE, SCALE);
  }

  get hasPage(): boolean {
    return this.page !== null;
  }

  draw(page: PageModel): void {
    this.page = page;
    // On a phone the whole 576-wide screen is squeezed into ~380 CSS px, so
    // the 12–13 px secondary lines would land near 8 px. Bump just those two
    // lines when the rendered panel is small; the desktop panel is unchanged.
    const cssWidth = this.canvas.getBoundingClientRect().width;
    this.compact = cssWidth > 0 && cssWidth < 500;
    // 19 units is ~11.5 CSS px at 348 px wide; on anything narrower (small
    // phones) raise it just enough to stay near 11 CSS px, capped at 21.
    this.secondary = this.compact
      ? Math.min(21, Math.max(19, (11 * W) / Math.max(cssWidth, 1)))
      : 13;
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.textBaseline = "alphabetic";
    ctx.shadowColor = `rgba(${GREEN}, 0.48)`;
    ctx.shadowBlur = 6;

    if (page.visual) {
      this.drawVisual(page, page.visual);
      ctx.restore();
      return;
    }

    this.drawHeader(page);

    let y = page.subtitle ? (this.compact ? 86 : 82) : 60;
    if (page.list && page.list.length > 0) {
      // Five rows fit; the window follows the cursor, as the native list does.
      const focus = page.listFocus ?? 0;
      const start = Math.min(Math.max(0, focus - 4), Math.max(0, page.list.length - 5));
      const rows = page.list.slice(start, start + 5);
      for (const [index, item] of rows.entries()) {
        this.drawListRow(item, start + index === focus, y);
        y += 31;
      }
    } else if (page.rows.length > 0) {
      for (const row of page.rows.slice(0, 4)) {
        this.drawPointRow(row.text, row.brightness, y);
        y += 34;
      }
    }

    const pane = page.pane ?? page.message ?? "";
    if (pane) {
      const top = page.rows.length > 0 || (page.list?.length ?? 0) > 0 ? y + 14 : 118;
      ctx.font = `400 18.5px ${FONT}`;
      ctx.fillStyle = `rgba(${GREEN}, 0.9)`;
      const lines = wrapBalanced(ctx, pane.replace(/\s+/g, " ").trim(), 532, top > 220 ? 2 : 3);
      for (const [index, line] of lines.entries()) {
        ctx.fillText(line, 22, top + index * 22);
      }
    }

    ctx.shadowBlur = 0;
    const footerSize = this.secondary;
    ctx.font = `400 ${footerSize}px ${FONT}`;
    ctx.fillStyle = `rgba(${GREEN_FAINT}, 0.92)`;
    ctx.fillText(fit(ctx, page.footer, 530), 22, this.compact ? 282 : 280);
    ctx.restore();
  }

  private drawHeader(page: PageModel): void {
    const ctx = this.ctx;
    shrinkToFit(ctx, page.title, 500, 21, 15.5, 532);
    ctx.fillStyle = `rgba(${GREEN}, 0.98)`;
    ctx.fillText(fit(ctx, page.title, 532), 22, 30);
    if (page.subtitle) {
      const size = this.compact ? this.secondary : 13;
      ctx.font = `400 ${size}px ${FONT}`;
      ctx.fillStyle = `rgba(${GREEN_DIM}, ${this.compact ? 0.9 : 0.82})`;
      ctx.fillText(fit(ctx, page.subtitle, 532), 22, this.compact ? 56 + Math.max(0, size - 19) : 51);
    }
  }

  /** One icon in a tone, centred on (cx, cy). */
  private icon(id: Parameters<typeof paintIcon>[1], cx: number, cy: number, size: number, tone: Tone, bold = false): void {
    const color = `rgba(${GREEN}, ${TONE_ALPHA[tone]})`;
    paintIcon(this.ctx, id, cx - size / 2, cy - size / 2, size, color, bold ? 2.4 : 2);
  }

  /** The service's mark, then the project's tile: who this screen is about. Returns the width used. */
  private lead(lead: Lead | undefined, x: number, cy: number, size: number): number {
    if (!lead) return 0;
    if (lead.icon) {
      this.icon(lead.icon, x + size / 2, cy, size, lead.tone);
      return size;
    }
    if (!lead.app) return 0;
    this.icon(APP_ICON[lead.app], x + size / 2, cy, size, lead.tone, true);
    let used = size;
    if (lead.project && projectBadge(lead.project)) {
      const before = this.ctx.shadowBlur;
      this.ctx.shadowBlur = 0;
      paintProject(this.ctx, lead.project, x + size + 6, cy - size / 2, size, `rgba(${GREEN}, ${TONE_ALPHA[lead.tone]})`);
      this.ctx.shadowBlur = before;
      used += 6 + size;
    }
    return used;
  }

  /** Footer: the gesture's pictogram, then the verb it triggers, in words. */
  private footerLine(visual: PageVisual, x: number, cy: number, size: number): void {
    const ctx = this.ctx;
    ctx.shadowBlur = 0;
    if (visual.gestures.length === 0) {
      ctx.font = `400 ${this.secondary}px ${FONT}`;
      ctx.fillStyle = `rgba(${GREEN_FAINT}, 0.92)`;
      ctx.fillText(fit(ctx, visual.footerText, 530), x, cy + 5);
      return;
    }
    let cursor = x;
    for (const item of visual.gestures) {
      this.icon(GESTURES[item.gesture].icon, cursor + size / 2, cy, size, "cool");
      cursor += size + 7;
      const word = ACTIONS[item.action].name;
      ctx.font = `500 ${Math.max(this.secondary, 14)}px ${FONT}`;
      ctx.fillStyle = `rgba(${GREEN_DIM}, 0.95)`;
      ctx.fillText(word, cursor, cy + 5);
      cursor += ctx.measureText(word).width + 26;
    }
  }

  /** The selected row: a soft band and a bar on the left, instead of a ">" glyph. */
  private band(y: number, h: number): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.fillStyle = `rgba(${GREEN}, 0.09)`;
    ctx.beginPath();
    ctx.roundRect(14, y, 548, h, 7);
    ctx.fill();
    ctx.fillStyle = `rgba(${GREEN}, 0.95)`;
    ctx.fillRect(14, y + 5, 3, h - 10);
    ctx.restore();
  }

  /** A row's words on the left and its label (7 steps · 1 needs you, CHECK) right-aligned and quieter. */
  private rowWords(title: string, label: string | undefined, x: number, baseline: number, right: number, focused: boolean, alpha: number): void {
    const ctx = this.ctx;
    let labelWidth = 0;
    if (label) {
      ctx.font = `500 ${this.compact ? 15 : 14}px ${FONT}`;
      labelWidth = ctx.measureText(label).width;
      ctx.fillStyle = `rgba(${focused ? GREEN : GREEN_DIM}, ${focused ? 0.95 : 0.85})`;
      ctx.fillText(label, right - labelWidth, baseline);
      labelWidth += 18;
    }
    const room = right - x - labelWidth;
    shrinkToFit(ctx, title, focused ? 500 : 400, 20, 16, room);
    ctx.fillStyle = focused ? `rgba(${GREEN}, 1)` : `rgba(${GREEN}, ${alpha})`;
    if (focused) ctx.shadowBlur = 10;
    ctx.fillText(fit(ctx, title, room), x, baseline);
    ctx.shadowBlur = 6;
  }

  /**
   * The icon-first screen, drawn from the same `PageVisual` the glasses send: the service's mark and the
   * project at the left, a state icon beside the word that names it, and every word kept (the status line,
   * "7 steps · 1 needs you", CHECK, the footer verbs). Icons say who and where; words say what.
   */
  private drawVisual(page: PageModel, visual: PageVisual): void {
    const ctx = this.ctx;
    const k = this.compact ? 1.18 : 1;
    const isInbox = page.kind === "inbox";
    const headCy = isInbox ? 30 : 28;

    // header: lead, then the title words (with the status line on the inbox)
    const leadW = this.lead(visual.lead, 22, headCy, 26 * k);
    const titleX = 22 + leadW + (leadW ? 12 : 0);
    const titleRoom = 554 - titleX;
    shrinkToFit(ctx, visual.title, 500, 21, 14.5, titleRoom);
    ctx.fillStyle = `rgba(${GREEN}, 0.98)`;
    ctx.fillText(fit(ctx, visual.title, titleRoom), titleX, headCy + 7);
    if (visual.subtitle) {
      const size = this.compact ? this.secondary : 13;
      ctx.font = `400 ${size}px ${FONT}`;
      ctx.fillStyle = `rgba(${GREEN_DIM}, ${this.compact ? 0.9 : 0.82})`;
      ctx.fillText(fit(ctx, visual.subtitle, titleRoom), titleX, headCy + 7 + size + 5);
    }

    let y = visual.subtitle ? 78 : 64;
    if (isInbox && page.list && visual.rows.length > 0) {
      const pitch = 36;
      for (const row of visual.rows) {
        const focused = row.text.startsWith("> ");
        const cy = y + pitch / 2 - 2;
        if (focused) this.band(y - 2, pitch - 2);
        this.lead(row.lead, 24, cy, 24 * k);
        const alpha = row.brightness <= 1 ? 0.6 : row.brightness >= 3 ? 0.92 : 0.74;
        // One column for every title, with or without a project tile, so the words line up.
        this.rowWords(row.title, row.label, 24 + 24 * k * 2 + 6 + 14, cy + 6, row.more ? 528 : 554, focused, alpha);
        if (row.more) this.icon(row.more === "up" ? "up" : "expand", 548, cy, 16, "cool");
        y += pitch;
      }
    } else if (page.kind === "review" && visual.rows.length > 0) {
      const pitch = 34;
      for (const row of visual.rows) {
        const focused = row.text.startsWith("> ");
        const cy = y + pitch / 2 - 3;
        if (focused) this.band(y - 3, pitch - 3);
        if (row.cue) this.icon(row.cue.icon, 32, cy, 22 * k, row.cue.tone, true);
        const alpha = row.brightness >= 4 ? 0.94 : row.brightness <= 1 ? 0.62 : 0.86;
        this.rowWords(row.title, row.label, 58, cy + 6, 554, focused, alpha);
        y += pitch;
      }
    } else if (page.rows.length > 0) {
      // options: numbered answers, one per row
      for (const row of page.rows.slice(0, 4)) {
        this.drawPointRow(row.text, row.brightness, y);
        y += 34;
      }
    }

    const pane = page.pane ?? page.message ?? "";
    if (pane) {
      const hasRows = page.rows.length > 0 || visual.rows.length > 0;
      const top = hasRows ? y + 14 : 118;
      ctx.font = `400 18.5px ${FONT}`;
      ctx.fillStyle = `rgba(${GREEN}, 0.9)`;
      const lines = wrapBalanced(ctx, pane.replace(/\s+/g, " ").trim(), 532, top > 220 ? 2 : 3);
      for (const [index, line] of lines.entries()) ctx.fillText(line, 22, top + index * 22);
    }

    this.footerLine(visual, 22, this.compact ? 270 : 268, 22 * k);
  }

  private drawListRow(text: string, focused: boolean, y: number): void {
    const ctx = this.ctx;
    const maxRow = focused ? 496 : 514;
    shrinkToFit(ctx, text, focused ? 500 : 400, 20, 16, maxRow);
    const news = /^.{0,12}Since you looked/.test(text);
    if (focused) {
      ctx.fillStyle = `rgba(${GREEN}, 1)`;
      ctx.fillText("›", 20, y);
      ctx.shadowBlur = 10;
    }
    ctx.fillStyle = focused
      ? `rgba(${GREEN}, 0.99)`
      : news ? `rgba(${GREEN_FAINT}, 0.78)` : `rgba(${GREEN}, 0.8)`;
    ctx.fillText(fit(ctx, text, maxRow), focused ? 38 : 22, y);
    ctx.shadowBlur = 6;
  }

  /**
   * Review rows come in three tones, as on the glasses: the focused row is full
   * and glowing, a line that needs you (CHECK, CHANGE, a note) is bright, and
   * routine lines (+N routine · agreed) sit back, dim.
   */
  private drawPointRow(text: string, brightness: number, y: number): void {
    const ctx = this.ctx;
    const focused = brightness >= 4;
    const lead = text.replace(/^(?:> | {1,3})/, "");
    const match = /^(.*?\S)( {2,})(\S.*)$/.exec(lead);
    let body = match?.[1] ?? lead;
    const label = match?.[3] ?? "";
    const hasCursor = text.startsWith("> ");
    body = body.trimEnd();
    const needs = label.length > 0 && !/^(OPEN|SEND)$/.test(label);
    const routine = /^\+\d+ routine/.test(body);
    const tone = focused ? 1 : needs && !routine ? 0.94 : 0.5;
    const rgb = focused || (needs && !routine) ? GREEN : GREEN_DIM;

    ctx.font = `${focused ? 500 : 400} 19.5px ${FONT}`;
    let labelWidth = 0;
    if (label) {
      ctx.font = `${needs ? 500 : 400} 12px ${FONT}`;
      labelWidth = ctx.measureText(label).width + 18;
      ctx.fillStyle = `rgba(${needs ? GREEN : GREEN_FAINT}, ${focused || needs ? 0.98 : 0.8})`;
      ctx.fillText(label, 554 - ctx.measureText(label).width, y);
      ctx.font = `${focused ? 500 : 400} 19.5px ${FONT}`;
    }

    if (hasCursor) {
      ctx.fillStyle = `rgba(${GREEN}, 1)`;
      ctx.fillText("›", 20, y);
      ctx.shadowBlur = 10;
    }
    shrinkToFit(ctx, body, focused ? 500 : 400, 19.5, 16, 532 - labelWidth - 16);
    ctx.fillStyle = `rgba(${rgb}, ${tone})`;
    if (!focused && !needs) ctx.shadowBlur = 0;
    ctx.fillText(fit(ctx, body, 532 - labelWidth - 16), 38, y);
    ctx.shadowBlur = 6;
  }
}
