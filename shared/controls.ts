// One control vocabulary for every source. A coding-agent thread (T3 Code), a Gmail draft and a Notion
// page are reviewed with the same few gestures, the same hold menu and the same keys, the way T3 Code
// and Google's apps share their muscle memory. Only the destination of Send changes, and its icon says so.
//
// Gestures are the four things the ring and the temple can do. Every footer, menu and hint on every
// surface is built from the pairs below, so a person learns the pictograms once.

import type { IconId } from './icons.js';

export type GestureId = 'swipe' | 'tap' | 'double' | 'hold';

/** The ring, in order of how often it is used. */
export const GESTURES: Record<GestureId, { icon: IconId; name: string; key: string }> = {
  swipe: { icon: 'swipe', name: 'Scroll', key: 'j / k' },
  tap: { icon: 'tap', name: 'Tap', key: 'Enter' },
  double: { icon: 'double', name: 'Double-tap', key: 'Esc' },
  hold: { icon: 'hold', name: 'Hold', key: 'H' },
};

export type ActionId =
  | 'open' | 'talk' | 'answer' | 'fix' | 'send' | 'undo' | 'back' | 'menu' | 'stop'
  | 'retry' | 'expand' | 'close' | 'seen' | 'ask' | 'start' | 'goto' | 'inbox' | 'cancel' | 'list';

/** What one tap does, as an icon, plus a plain name for screen readers. */
export const ACTIONS: Record<ActionId, { icon: IconId; name: string }> = {
  open: { icon: 'open', name: 'Open' },
  talk: { icon: 'mic', name: 'Talk' },
  answer: { icon: 'answer', name: 'Answer' },
  fix: { icon: 'pencil', name: 'Fix this line' },
  send: { icon: 'send', name: 'Send' },
  undo: { icon: 'undo', name: 'Undo' },
  back: { icon: 'back', name: 'Back' },
  menu: { icon: 'menu', name: 'Menu' },
  stop: { icon: 'stop', name: 'Stop' },
  retry: { icon: 'retry', name: 'Try again' },
  expand: { icon: 'expand', name: 'Show' },
  close: { icon: 'close', name: 'Close' },
  seen: { icon: 'eye', name: 'Mark seen' },
  ask: { icon: 'ask', name: 'Ask' },
  start: { icon: 'plus', name: 'Start' },
  goto: { icon: 'open', name: 'Go to line' },
  inbox: { icon: 'back', name: 'Inbox' },
  cancel: { icon: 'close', name: 'Cancel' },
  list: { icon: 'back', name: 'List' },
};

/** One footer pictogram: "do this gesture to get that". */
export interface Cue {
  gesture: GestureId;
  action: ActionId;
}

export const cue = (gesture: GestureId, action: ActionId): Cue => ({ gesture, action });

/** Plain-language form of a cue, for screen readers: "Tap: Talk". */
export function cueName(item: Cue): string {
  return `${GESTURES[item.gesture].name}: ${ACTIONS[item.action].name}`;
}

/**
 * Keyboard map shared by the browser preview, the phone page and the website simulator. j / k, Enter,
 * Esc and the single letters follow Gmail and T3 Code, so the hands already know them. The four ring
 * gestures stay on the arrow keys.
 */
export type KeyAction =
  | { kind: 'gesture'; gesture: 'up' | 'down' | 'tap' | 'double' | 'hold' }
  | { kind: 'shortcut'; shortcut: 'agree' | 'ask' | 'newTask' | 'refresh' };

const KEYS: Record<string, KeyAction> = {
  ArrowUp: { kind: 'gesture', gesture: 'up' },
  ArrowDown: { kind: 'gesture', gesture: 'down' },
  k: { kind: 'gesture', gesture: 'up' },
  j: { kind: 'gesture', gesture: 'down' },
  Enter: { kind: 'gesture', gesture: 'tap' },
  o: { kind: 'gesture', gesture: 'tap' },
  Escape: { kind: 'gesture', gesture: 'double' },
  u: { kind: 'gesture', gesture: 'double' },
  Backspace: { kind: 'gesture', gesture: 'double' },
  h: { kind: 'gesture', gesture: 'hold' },
  m: { kind: 'gesture', gesture: 'hold' },
  e: { kind: 'shortcut', shortcut: 'agree' },
  '/': { kind: 'shortcut', shortcut: 'ask' },
  c: { kind: 'shortcut', shortcut: 'newTask' },
  r: { kind: 'shortcut', shortcut: 'refresh' },
};

/** Look a key up in the shared map. Case-insensitive for letters, so Caps Lock never breaks it. */
export function keyAction(key: string): KeyAction | undefined {
  return KEYS[key] ?? KEYS[key.toLowerCase()];
}

/** The shortcuts a person can read at a glance: the key, and the icon of what it does. */
export const SHORTCUT_LEGEND: Array<{ key: string; icon: IconId; name: string }> = [
  { key: 'j k', icon: 'swipe', name: 'Move' },
  { key: 'Enter', icon: 'tap', name: 'Open / talk' },
  { key: 'Esc', icon: 'back', name: 'Back' },
  { key: 'e', icon: 'checks', name: 'Agree & send' },
  { key: '/', icon: 'ask', name: 'Ask' },
  { key: 'c', icon: 'plus', name: 'New task' },
  { key: 'r', icon: 'retry', name: 'Refresh' },
  { key: 'H', icon: 'menu', name: 'Menu' },
];
