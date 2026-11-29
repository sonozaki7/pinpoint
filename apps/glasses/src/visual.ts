// The visual layer: the icons that sit beside the words of each screen. Pure functions over the same State
// and PageModel the text renderer uses, so the glasses, the browser mirror, the phone page and the website
// lens all draw one source of truth. Nothing here touches the DOM.
//
// The rule: icons say WHO and WHERE (the service, the project, the connection) and mark the STATE of a
// line next to the word that names it. Words say WHAT it is, HOW MANY and WHAT TO DO ("7 steps · 1 needs
// you", "CHECK", "Tap: talk"). An icon is never the only carrier of a meaning that is not obvious.

import type { AppId, InboxItem, Point } from "../../../shared/contract";
import { cue, type ActionId, type Cue, type GestureId } from "../../../shared/controls";
import type { IconId } from "../../../shared/icons";
import { isCatchUp, needsYou, noteFor, type State } from "./model";

/** Importance, on the same 4..1 scale the text brightness uses. */
export type Tone = "hot" | "warm" | "cool" | "dim";

export const TONE_LEVEL: Record<Tone, number> = { hot: 4, warm: 3, cool: 2, dim: 1 };

/** Gray value (0-255) the glasses image gets for each tone: the micro-LED shows brightness, not colour. */
export const TONE_GRAY: Record<Tone, number> = { hot: 255, warm: 205, cool: 150, dim: 92 };

/** Where a screen is about: the source service and, for coding agents, the project. */
export interface Lead {
  app?: AppId;
  /** Project name; drawn as a monogram tile, or not at all for names that are only the app. */
  project?: string;
  /** A plain icon when the lead is not a service (cloud, computer, sample, news). */
  icon?: IconId;
  tone: Tone;
}

export interface RowVisual {
  /** Review rows: the state of this line, beside its word (CHECK, CHANGE, NOTE ...). */
  cue?: { icon: IconId; tone: Tone };
  /** Inbox rows: service + project of this item. */
  lead?: Lead;
  /** The whole row as the glasses draw it: cursor, words, and the right-aligned label, cut to fit. */
  text: string;
  /** The same row split for roomier surfaces (the lens, the phone preview): the words and the label. */
  title: string;
  label?: string;
  /** Text brightness 1..4 for the row's words, on the same scale as the text layout. */
  brightness: number;
  /** More rows above / below the window. Drawn as a chevron at the edge. */
  more?: "up" | "down";
}

export interface PageVisual {
  /** Header lead: the service and project the screen is about, or the connection on the inbox. */
  lead?: Lead;
  /** The header words, as in the words-only layout ("Sample · 4 need you · 3 working"). */
  title: string;
  subtitle?: string;
  rows: RowVisual[];
  /** The footer words, always ("Tap: talk · Double-tap: back"). */
  footerText: string;
  /** The same footer as gesture + verb pairs, for surfaces that draw a pictogram beside each verb. */
  gestures: Cue[];
}

// ---------------------------------------------------------------------------------------------------
// Footer cues, read from the footer text itself so the pictograms can never disagree with the words.

const GESTURE_WORD: Record<string, GestureId> = {
  tap: "tap", "double-tap": "double", hold: "hold", scroll: "swipe",
};

const VERB: Record<string, ActionId> = {
  open: "open", talk: "talk", stop: "stop", answer: "answer", choose: "answer", fix: "fix", send: "send",
  undo: "undo", back: "back", list: "list", expand: "expand", "mark seen": "seen", "go to line": "goto",
  close: "close", retry: "retry", "try again": "retry", inbox: "inbox", start: "start", cancel: "cancel",
  menu: "menu",
};

/** "Tap: talk · Double-tap: back" -> two cues. Anything that is not a gesture list is a message: no cues. */
export function cuesFromFooter(footer: string): Cue[] {
  const out: Cue[] = [];
  for (const part of footer.split(" · ")) {
    const match = /^(Tap|Double-tap|Hold|Scroll): (.+)$/i.exec(part.trim());
    const gesture = match ? GESTURE_WORD[match[1]!.toLowerCase()] : undefined;
    const action = match ? VERB[match[2]!.trim().toLowerCase()] : undefined;
    if (!gesture || !action) return [];
    out.push(cue(gesture, action));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Inbox

/** The four rows the inbox shows at once; the window follows the cursor. */
export const INBOX_ROWS = 4;

export function inboxWindow(total: number, focus: number, rows = INBOX_ROWS): { start: number; end: number } {
  const size = Math.min(rows, total);
  const start = Math.min(Math.max(0, focus - (size - 1)), Math.max(0, total - size));
  return { start, end: start + size };
}

/** Who an inbox item is from, and how loudly it asks for you: needs you is bright, news is dim. */
export function inboxItemVisual(item: InboxItem): { lead: Lead; tone: Tone } {
  const app = item.app ?? "t3";
  const urgent = (item.needsYou ?? 0) > 0 || item.attention === "question" || item.attention === "failed";
  const tone: Tone = item.kind === "catch-up" ? "dim" : urgent ? "hot" : "cool";
  return {
    lead: item.kind === "catch-up" ? { icon: "news", tone } : { app, project: item.project, tone },
    tone,
  };
}

/** Which icon says where the inbox is coming from. */
export function connectionIcon(state: State): IconId {
  if (state.offline) return "offline";
  if (state.workspace === "desk") return "desk";
  if (state.workspace === "sample" || state.demo) return "sample";
  return "cloud";
}

// ---------------------------------------------------------------------------------------------------
// Review

/** The state of one line as an icon, drawn beside its word: flag + CHECK, pencil + CHANGE, note + NOTE. */
export function pointCue(point: Point, state: State): { icon: IconId; tone: Tone } {
  if (isCatchUp(state)) {
    const target = point.threadRef
      ? state.inbox.some((item) => item.threadId === point.threadRef && item.kind !== "catch-up")
      : false;
    if (point.flag) return { icon: "flag", tone: "hot" };
    return target ? { icon: "open", tone: "cool" } : { icon: "dot", tone: "dim" };
  }
  const note = noteFor(state, point.id);
  if (note) {
    if (note.after !== undefined) return { icon: "swap", tone: "warm" };
    if (note.verdict === "object") return { icon: "pencil", tone: "warm" };
    if (note.verdict === "note") return { icon: "note", tone: "warm" };
    return { icon: "answer", tone: "warm" };
  }
  if (point.risk === "high" || point.flag) return { icon: "flag", tone: "hot" };
  if (point.changed) return { icon: "swap", tone: "hot" };
  if (point.kind === "question") return { icon: "question", tone: "hot" };
  return needsYou(point) ? { icon: "flag", tone: "hot" } : { icon: "dot", tone: "dim" };
}
