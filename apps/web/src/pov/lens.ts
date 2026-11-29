import type { PageModel } from "../../../glasses/src/display";
import type { Lead } from "../../../glasses/src/visual";
import { iconNode, appTileNode } from "../../../glasses/src/iconhtml";

/**
 * Reflow the glasses' PageModel in the browser instead of shrinking a 576-pixel
 * canvas on a phone. The model still owns pagination, words and highlighting.
 */
export function paintLens(host: HTMLElement, page: PageModel): void {
  const rows: Array<{ text: string; brightness: number; selected?: boolean; lead?: Lead; title?: string; label?: string }> = page.body ?? (page.visual?.rows.length
    ? page.visual.rows.map(row => ({ ...row, selected: row.text.startsWith("> ") }))
    : page.list?.map((text, index) => ({ text, selected: index === page.listFocus, brightness: 3 }))
      ?? page.rows);
  const heading = document.createElement("h2");
  const lead = page.visual?.lead;
  if (lead?.app) heading.append(appTileNode(lead.app, 20));
  else if (lead?.icon) heading.append(iconNode(lead.icon, 18));
  heading.append(document.createTextNode(page.title));
  const content = document.createDocumentFragment();
  content.append(heading);
  const subtitle = document.createElement("p");
  subtitle.className = "lens-subtitle";
  subtitle.textContent = page.subtitle ?? "";
  content.append(subtitle);
  const body = document.createElement("div");
  body.className = "lens-rows";
  for (const row of rows) {
    const line = document.createElement("p");
    const selected = "selected" in row ? row.selected : row.text.startsWith("> ");
    if (selected) line.dataset.selected = "";
    if (row.brightness <= 2) line.classList.add("lens-dim");
    const text = row.text.replace(/^>\s+/, "").trim();
    if (selected) {
      const marker = document.createElement("span");
      marker.className = "sr-only";
      marker.textContent = "Selected: ";
      line.append(marker);
    }
    const words = document.createElement("span");
    if (row.lead?.app) words.append(appTileNode(row.lead.app, 18));
    else if (row.lead?.icon) words.append(iconNode(row.lead.icon, 16));
    words.append(document.createTextNode(row.title ?? text));
    line.append(words);
    if (row.label) {
      line.classList.add("lens-list-row");
      const label = document.createElement("span");
      label.className = "lens-row-label";
      label.textContent = row.label;
      line.append(label);
    }
    body.append(line);
  }
  if (!page.body && (page.pane || page.message)) {
    const text = document.createElement("p");
    text.textContent = page.pane ?? page.message ?? "";
    body.append(text);
  }
  content.append(body);
  // These are also usable instructions when the hardware footer fades out.
  if (page.footer) {
    const footer = document.createElement("p");
    footer.className = "lens-footer";
    footer.textContent = page.footer;
    content.append(footer);
  }
  host.replaceChildren(content);
  host.dataset.screen = page.kind;
}
