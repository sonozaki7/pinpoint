// One icon set for every Pinpoint surface: the glasses (image containers), the website lens, the phone
// page and its mirror. Pure data: no DOM here, so the server, the tests and every renderer can import it.
//
// Two kinds of icon. The services (T3 Code, Gmail, Notion, Telegram, Discord) are the services' own marks,
// as filled glyphs on a 24 x 24 grid, so they are recognised at a glance. Everything else is a line icon on
// the same grid (2 px stroke, round caps) and always sits beside the word that names what it means.

import type { AppId } from './contract.js';

/** A path is stroked; a path starting with `*` is filled. */
export type IconShape = string;

const CIRCLE = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z';
const BUBBLE = 'M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-6.5L8 20.5V17H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z';
const CLOUD = 'M7 18.5a4.5 4.5 0 0 1-.7-8.95 6 6 0 0 1 11.4 1.45 3.75 3.75 0 0 1-.45 7.5z';

export const ICON_SHAPES = {
  // Sources: where the work comes from and where your words land. These are the services' own marks, so a
  // person recognises them at a glance (T3 Code: the repo's logo.svg, MIT; Gmail, Notion, Telegram, Discord:
  // Simple Icons 16.38.1, CC0; the marks themselves belong to their owners and are used only to name them).
  t3: ['*M6.27 17.44V8.92H2.91V6.94H12.06V8.92H8.7V17.44H6.27ZM16.26 17.62C15.53 17.62 14.81 17.52 14.09 17.33C13.37 17.13 12.76 16.85 12.26 16.49L13.2 14.63C13.6 14.92 14.07 15.15 14.6 15.32C15.13 15.49 15.66 15.58 16.2 15.58C16.81 15.58 17.29 15.46 17.64 15.22C17.99 14.98 18.17 14.65 18.17 14.23C18.17 13.83 18.01 13.51 17.7 13.28C17.39 13.05 16.89 12.94 16.2 12.94H15.09V11.33L18.02 8.02L18.29 8.89H12.78V6.94H20.13V8.51L17.22 11.83L15.99 11.12H16.7C17.99 11.12 18.96 11.41 19.62 11.99C20.28 12.57 20.61 13.32 20.61 14.23C20.61 14.82 20.46 15.37 20.15 15.89C19.84 16.4 19.36 16.82 18.72 17.14C18.08 17.46 17.26 17.62 16.26 17.62Z'],
  gmail: ['*M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z'],
  notion: ['*M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z'],
  telegram: ['*M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z'],
  discord: ['*M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z'],
  chat: [BUBBLE],

  // What kind of thing needs you.
  question: [CIRCLE, 'M9.6 9.4a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2-2.4 3.5', 'M12 16.8h.01'],
  plan: ['M9 6.5h11', 'M9 12h11', 'M9 17.5h11', 'M4.5 6.5h.01', 'M4.5 12h.01', 'M4.5 17.5h.01'],
  failed: ['M12 3.8 21.5 20H2.5z', 'M12 10v4.2', 'M12 17.2h.01'],
  report: [
    'M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z',
    'M14 3v5h5',
    'M8.5 13h7',
    'M8.5 17h5',
  ],
  news: ['M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z', 'M10 20.5a2.2 2.2 0 0 0 4 0'],

  // The state of one line: replaces the words CHECK, CHANGE, NOTE, CHANGED.
  flag: ['M5.5 21V4', 'M5.5 4.5h12l-2.5 4 2.5 4h-12'],
  pencil: ['M15.5 5.5l3 3', 'M4.5 19.5l1-4L16.2 3.8a2.1 2.1 0 0 1 3 3L7.5 18.5z'],
  note: [BUBBLE, 'M7.5 9h9', 'M7.5 12.5h5.5'],
  swap: ['M4 8.5h13', 'M13.5 5l3.5 3.5-3.5 3.5', 'M20 15.5H7', 'M10.5 12 7 15.5l3.5 3.5'],
  answer: [CIRCLE, 'M8.2 12.3l2.6 2.6 5-5.2'],
  check: ['M4.5 12.5l5 5 10-11'],
  checks: ['M2.5 12.5 7 17l7.5-9', 'M11 16l1.2 1.2L21.5 7'],
  dot: ['*M12 12m-2.4 0a2.4 2.4 0 1 0 4.8 0 2.4 2.4 0 1 0-4.8 0'],
  eye: [
    'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z',
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  ],
  clock: [CIRCLE, 'M12 7.5V12l3 1.8'],

  // The four ring gestures. Always paired with the action they trigger.
  tap: ['M12 5.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z', '*M12 12m-2 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0'],
  double: [
    'M7.5 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    'M16.5 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    '*M7.5 12m-1.2 0a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0',
    '*M16.5 12m-1.2 0a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0',
  ],
  hold: ['M12 3.5a8.5 8.5 0 0 1 8.5 8.5', 'M12 20.5A8.5 8.5 0 0 1 3.5 12', '*M12 12m-4.4 0a4.4 4.4 0 1 0 8.8 0 4.4 4.4 0 1 0-8.8 0'],
  swipe: ['M12 4v16', 'M8 8l4-4 4 4', 'M8 16l4 4 4-4'],

  // What a gesture does.
  open: ['M5 12h14', 'M13 6l6 6-6 6'],
  back: ['M19 12H5', 'M11 6l-6 6 6 6'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h10'],
  mic: ['M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z', 'M5.5 11.5a6.5 6.5 0 0 0 13 0', 'M12 18v3'],
  send: ['M4 12h12', 'M12 6l6 6-6 6', 'M21 4v16'],
  undo: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  expand: ['M6 9l6 6 6-6'],
  up: ['M6 15l6-6 6 6'],
  stop: ['*M7.5 7.5h9v9h-9z'],
  retry: ['M4 12a8 8 0 0 1 14-5.3L20 9', 'M20 4v5h-5', 'M20 12a8 8 0 0 1-14 5.3L4 15', 'M4 20v-5h5'],
  reset: ['M4 12a8 8 0 1 0 2.5-5.8', 'M4 4v5h5'],
  close: ['M6 6l12 12', 'M18 6 6 18'],
  plus: ['M12 5v14', 'M5 12h14'],
  ask: ['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z', 'M20 20l-4.9-4.9'],
  phone: [
    'M7 3h10a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 17 21H7a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 7 3z',
    'M11 18h2',
  ],
  trash: ['M4.5 7h15', 'M9 7V4.5h6V7', 'M6.5 7l1 13h9l1-13', 'M10 11v5', 'M14 11v5'],

  // Where you are connected to.
  cloud: [CLOUD],
  desk: [
    'M4 4.5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z',
    'M8.5 20.5h7',
    'M12 16.5v4',
  ],
  sample: [
    'M9.5 3.5h5',
    'M10.5 3.5v6L5 19a1.5 1.5 0 0 0 1.3 2.2h11.4A1.5 1.5 0 0 0 19 19l-5.5-9.5v-6',
    'M7.5 15h9',
  ],
  offline: [CLOUD, 'M3.5 3.5l17 17'],
  lock: [
    'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z',
    'M8 11V7.5a4 4 0 0 1 8 0V11',
  ],
  folder: ['M3.5 6.5A1.5 1.5 0 0 1 5 5h4.2l2 2.5H19A1.5 1.5 0 0 1 20.5 9v8.5A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z'],
} as const satisfies Record<string, readonly IconShape[]>;

export type IconId = keyof typeof ICON_SHAPES;

export const ICON_IDS = Object.keys(ICON_SHAPES) as IconId[];

export function isIconId(value: string): value is IconId {
  return Object.prototype.hasOwnProperty.call(ICON_SHAPES, value);
}

/** The icon for each source app. Slack and Discord are companions, not review sources; Slack has no mark here. */
export const APP_ICON: Record<AppId, IconId> = {
  t3: 't3',
  notion: 'notion',
  gmail: 'gmail',
  telegram: 'telegram',
  slack: 'chat',
  discord: 'discord',
};

/** Plain names for screen readers and tooltips. Never drawn on screen next to the icon. */
export const APP_NAME: Record<AppId, string> = {
  t3: 'T3 Code',
  notion: 'Notion',
  gmail: 'Gmail',
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
};

/**
 * How each service looks on a surface with colour: the glyph on its tile, like its app icon. The glasses
 * are one green and draw only the glyph. Colours are the services' own (Simple Icons data; T3 Code's logo
 * is a white wordmark on black).
 */
export const APP_BRAND: Record<AppId, { tile: string; glyph: string }> = {
  t3: { tile: '#000000', glyph: '#ffffff' },
  notion: { tile: '#ffffff', glyph: '#000000' },
  gmail: { tile: '#ffffff', glyph: '#ea4335' },
  telegram: { tile: '#ffffff', glyph: '#26a5e4' },
  slack: { tile: '#4a154b', glyph: '#ffffff' },
  discord: { tile: '#5865f2', glyph: '#ffffff' },
};

/** One accent per service for borders and highlights on dark or light pages. */
export const APP_COLOR: Record<AppId, string> = {
  t3: '#c9c9c9',
  notion: '#d7d7d2',
  gmail: '#ea4335',
  telegram: '#26a5e4',
  slack: '#b58bd6',
  discord: '#5865f2',
};

export const ATTENTION_ICON = {
  question: 'question',
  plan: 'plan',
  failed: 'failed',
  report: 'report',
} as const satisfies Record<string, IconId>;

/** A stroked SVG for HTML surfaces. `currentColor` carries the tone, so CSS decides the colour. */
export function iconSvg(id: IconId, size = 20): string {
  const body = ICON_SHAPES[id]
    .map((shape) => (shape.startsWith('*')
      ? `<path d="${shape.slice(1)}" fill="currentColor" stroke="none"/>`
      : `<path d="${shape}"/>`))
    .join('');
  return `<svg class="ic" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" `
    + `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** How big each mark sits inside its tile (the marks differ in how much of the 24 box they fill). */
const TILE_SCALE: Record<AppId, number> = { t3: 0.8, notion: 0.68, gmail: 0.62, telegram: 0.8, slack: 0.62, discord: 0.66 };

/**
 * A service as it looks on a surface with colour: its mark on its own tile, like its app icon (Gmail's red
 * M on white, Telegram's blue plane on white, T3 Code's white wordmark on black). The tile is part of the
 * recognition, so the colours are fixed rather than themed.
 */
export function appTileSvg(app: AppId, size = 28): string {
  const { tile, glyph } = APP_BRAND[app];
  const scale = TILE_SCALE[app];
  const offset = (24 - 24 * scale) / 2;
  const body = ICON_SHAPES[APP_ICON[app]]
    .map((shape) => (shape.startsWith('*')
      ? `<path d="${shape.slice(1)}" fill="${glyph}"/>`
      : `<path d="${shape}" fill="none" stroke="${glyph}" stroke-width="${(2 / scale).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round"/>`))
    .join('');
  return `<svg class="apptile" viewBox="0 0 24 24" width="${size}" height="${size}" role="img" aria-label="${APP_NAME[app]}">`
    + `<title>${APP_NAME[app]}</title><rect width="24" height="24" rx="5.4" fill="${tile}"/>`
    + `<g transform="translate(${offset.toFixed(2)} ${offset.toFixed(2)}) scale(${scale})">${body}</g></svg>`;
}

/** Projects get a monogram tile: the first letter of the name and a stable hue, so the same project always looks the same. */
export interface ProjectBadge {
  letter: string;
  hue: number;
}

/** Names that are not a project of their own: the source app, or a catch-all. No badge for these. */
const NOT_A_PROJECT = new Set(['', 'agents', 'agent', 'gmail', 'notion', 'telegram', 'slack', 'discord', 'sample', 'pinpoint cloud']);

export function projectBadge(project: string | undefined): ProjectBadge | null {
  const name = (project ?? '').trim();
  if (NOT_A_PROJECT.has(name.toLowerCase())) return null;
  const letter = Array.from(name.replace(/^[^\p{L}\p{N}]+/u, ''))[0]?.toUpperCase();
  if (!letter) return null;
  let hash = 2166136261;
  for (const char of name.toLowerCase()) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return { letter, hue: hash % 360 };
}
