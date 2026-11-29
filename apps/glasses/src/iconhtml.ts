// HTML building blocks for the icon layer: the browser mirror and the phone page draw icons with these.
// Every icon carries an accessible name (aria-label / title), and an icon that is not a service or project
// mark is always drawn beside the word that says what it means.

import { ACTIONS, GESTURES, cueName, type Cue } from "../../../shared/controls";
import type { AppId } from "../../../shared/contract";
import { APP_COLOR, APP_ICON, APP_NAME, appTileSvg, iconSvg, projectBadge, type IconId } from "../../../shared/icons";
import type { Lead, Tone } from "./visual";

function span(className: string, label?: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = className;
  if (label) {
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", label);
    node.title = label;
  }
  return node;
}

/** One icon. `tone` maps to the brightness classes the stylesheet defines (tone-hot, tone-warm, ...). */
export function iconNode(id: IconId, size = 20, tone?: Tone, label?: string): HTMLSpanElement {
  const node = span(`ico${tone ? ` tone-${tone}` : ""}`, label);
  node.innerHTML = iconSvg(id, size);
  return node;
}

/** A service as its app icon: the mark on its own tile, in its own colours. For surfaces with colour. */
export function appTileNode(app: AppId, size = 28): HTMLSpanElement {
  const node = span("apptile-wrap");
  node.innerHTML = appTileSvg(app, size);
  return node;
}

/** A project's monogram tile, in the project's own hue. Null for names that are only an app. */
export function projectNode(project: string | undefined, size = 22): HTMLSpanElement | null {
  const badge = projectBadge(project);
  if (!badge) return null;
  const node = span("pj", `Project ${project}`);
  node.textContent = badge.letter;
  node.style.setProperty("--hue", String(badge.hue));
  node.style.setProperty("--size", `${size}px`);
  return node;
}

/**
 * The service's mark, then the project tile: who this is about. `color` draws the app icon on its tile
 * (pages); without it the mark is a one-colour glyph in the tone's brightness (the glasses preview).
 */
export function leadNode(lead: Lead | undefined, size = 22, color = false): HTMLSpanElement {
  const node = span("lead");
  if (!lead) return node;
  if (lead.icon) {
    node.append(iconNode(lead.icon, size, lead.tone));
    return node;
  }
  if (lead.app) {
    if (color) {
      node.append(appTileNode(lead.app, size));
    } else {
      const service = iconNode(APP_ICON[lead.app], size, lead.tone, APP_NAME[lead.app]);
      service.style.setProperty("--service", APP_COLOR[lead.app]);
      service.classList.add("service");
      node.append(service);
    }
    const tile = projectNode(lead.project, size);
    if (tile) node.append(tile);
  }
  return node;
}

/** Footer pictograms: the gesture's icon, then the verb it triggers, in words. */
export function gesturesNode(cues: readonly Cue[]): HTMLSpanElement {
  const node = span("pictos");
  for (const item of cues) {
    const pair = span("cue", cueName(item));
    const verb = span("verb");
    verb.textContent = ACTIONS[item.action].name;
    pair.append(iconNode(GESTURES[item.gesture].icon, 20, "cool"), verb);
    node.append(pair);
  }
  return node;
}
