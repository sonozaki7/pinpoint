import { textWidth } from "./textfit";
import { paginateReader, type ReaderDocument, type ReaderLayoutOptions, type ReaderLine, type ReaderPage, type ReaderRange } from "./reader";

/** The display text is a projection. A shortened string or a generated label still points at
 * the source token it represents; it is never used as a quote sent back to a service. */
interface Piece extends ReaderRange { text: string; atomic?: boolean }
interface Block extends ReaderRange {
  pieces: Piece[];
  kind: NonNullable<ReaderLine["kind"]>;
  section?: string;
  sectionRange?: ReaderRange;
  detail?: "code" | "source";
  proseGroup?: number;
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const words = new Intl.Segmenter("en", { granularity: "word" });
const linksAndPaths = /https?:\/\/[^\s<>`]+|(?:[\w.@~:-]*\/){1,}[\w.@+%-]+(?::\d+(?::\d+)?)?/giu;
const inline = /!?\[([^\]\n]+)\]\(([^)\n]+)\)|(`+)([^\n]+?)\3|(\*\*|__|~~|\*|_)(?=\S)(.+?)(?<=\S)\5|\\([\\`*_{}\[\]()#+\-.!|])/gu;

function shorten(value: string): string {
  const tail = Array.from(value.slice(value.lastIndexOf("/") + 1));
  const head = Array.from(value);
  if (head.length <= 39) return value;
  // Preserve a normal filename in full; exceptionally long ones wrap as usual.
  return tail.length ? head.slice(0, 9).join("") + "…/" + tail.join("") : head.slice(0, 18).join("") + "…" + head.slice(-16).join("");
}

function splitPaths(value: string, start: number): Piece[] {
  const out: Piece[] = [];
  let cursor = 0;
  for (const match of value.matchAll(linksAndPaths)) {
    const index = match.index!;
    let token = match[0].replace(/[.,;!?):]+$/u, "");
    if (!token || (token.match(/\//g)?.length === 1 && !/[.]/.test(token))) continue;
    if (index > cursor) out.push({ start: start + cursor, end: start + index, text: value.slice(cursor, index) });
    const short = shorten(token);
    out.push({ start: start + index, end: start + index + token.length, text: short, atomic: short !== token });
    cursor = index + token.length;
  }
  if (cursor < value.length) out.push({ start: start + cursor, end: start + value.length, text: value.slice(cursor) });
  return out;
}

function inlinePieces(value: string, start: number): Piece[] {
  const out: Piece[] = [];
  let cursor = 0;
  for (const m of value.matchAll(inline)) {
    const index = m.index!;
    out.push(...splitPaths(value.slice(cursor, index), start + cursor));
    const label = m[1] ?? m[4] ?? m[6] ?? m[7] ?? m[0];
    const text = m[1] ? label : label.replace(linksAndPaths, shorten);
    out.push({ start: start + index, end: start + index + m[0].length, text, atomic: true });
    cursor = index + m[0].length;
  }
  out.push(...splitPaths(value.slice(cursor), start + cursor));
  return out;
}

export interface ReaderLink extends ReaderRange { label: string; target: string }

export function readerLinks(source: string): ReaderLink[] {
  return [...source.matchAll(inline)].flatMap(match => match[1] && match[2] ? [{
    start: match.index!, end: match.index! + match[0].length, label: match[1], target: match[2],
  }] : []);
}

function rawPieces(value: string, start: number): Piece[] {
  const out: Piece[] = [];
  let last = 0;
  for (const link of readerLinks(value)) {
    if (link.start > last) out.push({ start: start + last, end: start + link.start, text: value.slice(last, link.start) });
    out.push({ start: start + link.start, end: start + link.end, text: link.label + " [link on phone]", atomic: true });
    last = link.end;
  }
  if (last < value.length) out.push({ start: start + last, end: start + value.length, text: value.slice(last) });
  return out;
}

/** Keep ASCII-friendly punctuation and spell out unsupported glyphs rather than silently dropping
 * names/code. Offsets continue to refer to the original codepoints (UTF-16 in JS). */
export function readerGlyphs(value: string): string {
  return value.replace(/[‘’“”− ]/gu, char => ({ "‘": "'", "’": "'", "“": '"', "”": '"', "−": "-", " ": " " })[char]!)
    .replace(/[^\x20-\x7e\t\r\n·…–—]/gu, char => "\\u{" + char.codePointAt(0)!.toString(16) + "}");
}

function prose(source: string, start: number, end: number): Block[] {
  const value = source.slice(start, end);
  const bullet = /^([ \t]*)([-*+]|\d+[.)])[ \t]+/u.exec(value);
  const quote = !bullet && /^(?:[ \t]*>[ \t]*)+/u.exec(value);
  const prefix = bullet?.[0] || (quote && quote[0]) || "";
  const body = value.slice(prefix.length);
  const indent = bullet ? " ".repeat(Math.min(8, bullet[1]!.replace(/\t/g, "  ").length)) : "";
  const marker = bullet ? indent + (/\d/.test(bullet[2]!) ? bullet[2] : "·") + " " : quote ? "> " : "";
  const bodyStart = start + prefix.length;
  const result: Block[] = [];
  // Ignore punctuation inside Markdown links/code or path tokens when deciding sentence breaks.
  const masked = body.replace(inline, m => m.replace(/[.!?]/g, "_"))
    .replace(linksAndPaths, m => m.replace(/[.!?](?=.)/g, "_"));
  for (const segment of sentences.segment(masked)) {
    const a = bodyStart + segment.index;
    const b = a + segment.segment.length;
    const raw = source.slice(a, b);
    const pieces = inlinePieces(raw, a);
    if (!result.length && marker) pieces.unshift({ text: marker, start, end: bodyStart, atomic: true });
    result.push({ start: result.length ? a : start, end: b, pieces, proseGroup: start, kind: bullet ? "bullet" : "text",
      detail: pieces.some(p => p.text.includes("…") || /^!?\[.*\]\(/s.test(source.slice(p.start, p.end))) ? "source" : undefined });
  }
  return result;
}

interface TableCell extends ReaderRange { text: string }
function tableCells(source: string, range: ReaderRange): TableCell[] {
  const out: TableCell[] = [];
  const raw = source.slice(range.start, range.end).replace(/\r?\n$/, "");
  let start = 0;
  let ticks = false;
  for (let i = 0; i <= raw.length; i++) {
    if (raw[i] === "`" && raw[i - 1] !== "\\") ticks = !ticks;
    if (i !== raw.length && (raw[i] !== "|" || ticks || raw[i - 1] === "\\")) continue;
    const text = raw.slice(start, i);
    const external = !text.trim() && (start === 0 || i === raw.length);
    if (!external) {
      const offset = text.length - text.trimStart().length;
      out.push({ text: text.trim(), start: range.start + start + offset, end: range.start + i - (text.trim() ? text.length - text.trimEnd().length : 0) });
    }
    start = i + 1;
  }
  return out;
}

function blocksFor(source: string, raw: boolean, preserveHardBreaks = false): Block[] {
  const lines = [...source.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/gu)].filter(m => m[0]).map(m => ({
    start: m.index!, end: m.index! + m[0].length, text: m[0],
  }));
  const out: Block[] = [];
  let section: string | undefined;
  let sectionRange: ReaderRange | undefined;
  let fenceToken: string | undefined;
  let afterBlank = false;
  const emit = (block: Omit<Block, "section" | "sectionRange">) => out.push({ ...block, section, sectionRange });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line.text.trimEnd());
    if (raw) {
      const wasInCode = !!fenceToken;
      if (fence) {
        if (!fenceToken) fenceToken = fence[1]!;
        else if (fence[1]![0] === fenceToken[0] && fence[1]!.length >= fenceToken.length && !fence[2]!.trim()) fenceToken = undefined;
      }
      const text = line.text.replace(/(?:\r\n|[\r\n])$/u, "");
      // Fences are Markdown, not code. Keep the code itself in full, with its indentation.
      const language = fence && !wasInCode ? /^[\w+-]+/u.exec(fence[2]!.trim())?.[0] : undefined;
      const projected = fence && !wasInCode ? `Code${language ? " · " + language.slice(0, 18) : ""}` :
        fence && !fenceToken && wasInCode ? "" : text;
      emit({ ...line, kind: wasInCode || fence ? "code" : "text",
        pieces: wasInCode || fence ? [{ ...line, text: projected, atomic: projected !== text }] : rawPieces(text, line.start) });
      continue;
    }
    if (fence) {
      const opener = fence[1]!;
      let next = i + 1;
      for (; next < lines.length; next++) {
        const closer = /^\s{0,3}(`{3,}|~{3,})\s*$/u.exec(lines[next]!.text);
        if (closer && closer[1]![0] === opener[0] && closer[1]!.length >= opener.length) break;
      }
      const closed = next < lines.length;
      const count = next - i - 1;
      const end = (closed ? lines[next] : lines.at(-1))!.end;
      const lang = /^[\w+-]+/u.exec(fence[2]!.trim())?.[0];
      const text = `Code · ${count} ${count === 1 ? "line" : "lines"}${lang ? " · " + lang.slice(0, 18) : ""}`;
      emit({ start: line.start, end, kind: "code", detail: "code", pieces: [{ start: line.start, end, text, atomic: true }] });
      i = closed ? next : lines.length;
      afterBlank = false;
      continue;
    }
    if (!line.text.trim()) { afterBlank = true; continue; }
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u.exec(line.text.trimEnd());
    const underline = lines[i + 1]?.text.trim();
    const setext = !!underline && /^(?:={2,}|-{2,})$/u.test(underline) && !/^\s*[-*+>]/u.test(line.text);
    if (heading || setext) {
      const title = heading?.[1] ?? line.text.trim();
      const end = setext && !heading ? lines[++i]!.end : line.end;
      const pieces = inlinePieces(title, line.start + line.text.indexOf(title));
      section = pieces.map(p => p.text).join("");
      sectionRange = { start: line.start, end };
      emit({ start: line.start, end, kind: "heading",
        pieces: pieces.map(p => ({ ...p, text: p.text.toUpperCase(), atomic: true })) });
      afterBlank = false;
      continue;
    }
    const header = tableCells(source, line);
    const separator = lines[i + 1] && tableCells(source, lines[i + 1]!);
    if (line.text.includes("|") && separator && header.length > 1 && header.length === separator.length
      && separator.every(cell => /^:?-{3,}:?$/u.test(cell.text))) {
      let next = i + 2;
      for (; next < lines.length && lines[next]!.text.includes("|"); next++) {
        const row = lines[next]!;
        for (const [column, cell] of tableCells(source, row).entries()) {
          const label = (header[column]?.text ? inlinePieces(header[column]!.text, header[column]!.start).map(p => p.text).join("") : "") || `Column ${column + 1}`;
          emit({ start: cell.start, end: Math.max(cell.start, cell.end), kind: "table", detail: "source",
            pieces: [{ text: label + ": ", start: cell.start, end: cell.start, atomic: true }, ...inlinePieces(cell.text || "-", cell.start)] });
        }
      }
      // Without body rows there is no table projection; fall through to ordinary text.
      if (next > i + 2) { i = next - 1; afterBlank = false; continue; }
    }
    if (afterBlank && /^(?: {4}|\t)\S/u.test(line.text) && !/^\s*(?:[-*+]|\d+[.)])\s/u.test(line.text)) {
      let next = i + 1;
      while (next < lines.length && /^(?: {4}|\t)\S/u.test(lines[next]!.text)) next++;
      const end = lines[next - 1]!.end;
      emit({ start: line.start, end, kind: "code", detail: "code",
        pieces: [{ start: line.start, end, text: `Code · ${next - i} ${next - i === 1 ? "line" : "lines"}`, atomic: true }] });
      i = next - 1;
      afterBlank = false;
      continue;
    }
    // Rejoin paragraph hard wraps for sentence segmentation, but never merge list/quote blocks.
    const isStructure = (text: string) => /^\s*(?:(?:[-*+>]|\d+[.)])\s|#|`{3}|~{3}|\|)/u.test(text);
    let next = i + 1;
    if (!preserveHardBreaks && !isStructure(line.text) && !line.text.includes("|")) {
      while (next < lines.length && lines[next]!.text.trim() && !lines[next]!.text.includes("|") &&
        !isStructure(lines[next]!.text) && !/^(?:===+|---+)$/u.test(lines[next]!.text.trim())) next++;
    }
    for (const block of prose(source, line.start, lines[next - 1]!.end)) emit(block);
    i = next - 1;
    afterBlank = false;
  }
  return out;
}

function wrapBlock(source: string, block: Block, opts: ReaderLayoutOptions): ReaderLine[] {
  const intervals: Array<{ first: number; last: number; start: number; end: number }> = [];
  let rendered = "";
  for (const piece of block.pieces) {
    const glyph = (s: string) => readerGlyphs(s).replace(/\r\n|[\r\n]/gu, " ");
    if (piece.atomic) {
      const text = glyph(piece.text);
      intervals.push({ first: rendered.length, last: rendered.length + text.length, start: piece.start, end: piece.end });
      rendered += text;
      continue;
    }
    let offset = piece.start;
    for (const char of piece.text) {
      const text = glyph(char);
      intervals.push({ first: rendered.length, last: rendered.length + text.length, start: offset, end: Math.min(piece.end, offset + char.length) });
      rendered += text;
      offset += char.length;
    }
  }
  if (block.kind === "code" && !rendered) {
    return [{ start: block.start, end: block.end, sourceText: source.slice(block.start, block.end),
      text: "", kind: "code", anchor: { start: block.start, end: block.end } }];
  }
  const lines = paginateReader(rendered, opts).pages.flatMap(page => page.lines);
  let cursor = 0;
  return lines.filter(line => block.kind === "code" || line.text.trim()).map(line => {
    while (cursor < intervals.length && intervals[cursor]!.last <= line.start) cursor++;
    let last = cursor;
    while (last + 1 < intervals.length && intervals[last + 1]!.first < line.end) last++;
    const start = Math.max(block.start, intervals[cursor]?.start ?? block.start);
    const end = Math.min(block.end, intervals[last]?.end ?? block.end);
    return { start, end, text: line.text, sourceText: source.slice(start, end), kind: block.kind,
      anchor: { start: block.start, end: block.end } };
  });
}

/** Markdown's presentation and the raw output are two views of the same source, never two versions. */
export function paginateMarkdown(source: string, opts: ReaderLayoutOptions = {}, raw = false): ReaderDocument {
  const max = opts.maxLines ?? 4;
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("maxLines must be a positive integer");
  const pages: ReaderPage[] = [];
  let group: ReaderLine[] = [];
  let section: string | undefined;
  let sectionRange: ReaderRange | undefined;
  let detail: ReaderPage["detail"];
  let code = false;
  let lastEnd = 0;
  let previousProse: number | undefined;
  function flush() {
    if (!group.length) return;
    // Source slices partition the input, even when a page projects text out of order (table labels)
    // or wraps a shortened token that still maps to its entire original source range.
    const end = Math.max(lastEnd, ...group.map(line => line.end));
    const displayText = group.map(line => line.text).join("\n");
    pages.push({ index: pages.length, start: lastEnd, end, sourceText: source.slice(lastEnd, end),
      lines: group, displayText, wordCount: [...words.segment(displayText)].filter(w => w.isWordLike).length, section, sectionRange, detail, code });
    lastEnd = end;
    group = [];
    detail = undefined;
    code = false;
  }
  const blocks = blocksFor(source, raw, opts.preserveHardBreaks);
  for (const [index, block] of blocks.entries()) {
    if (opts.headingsInHeader && !raw && block.kind === "heading" && blocks[index + 1]?.sectionRange === block.sectionRange) {
      flush();
      // The header draws the section name. Its source range remains available on the page.
      continue;
    }
    const projected = wrapBlock(source, block, opts);
    const tail = group.at(-1), first = projected[0];
    const joined = tail && first ? `${tail.text} ${first.text.trimStart()}` : "";
    const shares = Boolean(opts.shareShortRows && !raw && tail && !tail.parts && first && joined &&
      sectSame() && Array.from(joined).length <= (opts.maxChars ?? 56) &&
      (opts.measure ?? textWidth)(joined) <= (opts.maxPx ?? 520) - 10);
    function sectSame() {
      return block.proseGroup !== undefined && previousProse === block.proseGroup && sectionRange === block.sectionRange;
    }
    // Start a sentence on a fresh page if it will not fit here. Short adjacent pieces
    // can share a row, but never split a sentence just to fill that row.
    const added = projected.length - (shares ? 1 : 0);
    if (group.length && (block.detail === "code" || block.kind === "heading" || (raw && block.kind === "code" && !code) ||
      (projected.length <= max && group.length + added > max) ||
      (block.kind !== "code" && code))) flush();
    if (shares && group.at(-1) === tail && tail && first) {
      group[group.length - 1] = { ...tail, end: first.end, text: joined, anchor: undefined,
        sourceText: source.slice(tail.start, first.end), parts: [tail, { ...first, text: first.text.trimStart() }] };
      detail = block.detail || detail;
      projected.shift();
    }
    previousProse = block.proseGroup;
    for (const line of projected) {
      if (group.length === max) flush();
      section = block.section;
      sectionRange = block.sectionRange;
      detail = block.detail || detail;
      code ||= block.kind === "code";
      group.push(line);
    }
    if (block.detail === "code") flush();
  }
  flush();
  if (!pages.length && source.trim()) return paginateReader(source, opts);
  if (pages.length && lastEnd < source.length) {
    const last = pages.at(-1)!;
    last.end = source.length;
    last.sourceText = source.slice(last.start);
  }
  return { source, pages };
}
