/**
 * Chalkboard palette + Manim-style entry-animation math (pure functions).
 *
 * The board is a dark chalk surface, so stored element colors from older
 * lessons (#333/#000/…) would vanish on it: `chalkInk`/`chalkFill` lift dark
 * values to chalk white (or a lightened fill) at render time, while new
 * writes already default to chalk colors in `elements.ts`.
 *
 * Timing rules keep every entry animation inside 0.4–1.4s total, adapting
 * to content (line/row count, latex length, line distance). All values are
 * pure so tests can pin them without a DOM.
 */

/** Chalk white — main ink on the dark board. */
export const CHALK_INK = '#f5f2e8';
/** Dimmed chalk for hints/empty state. */
export const CHALK_DIM = 'rgba(245, 242, 232, 0.72)';
/** Default chalk blue for new shape fills. */
export const CHALK_FILL = '#8fc7f5';
/** Board surface (chalk green). */
export const CHALK_BOARD = '#2e4a3c';
/** Dialog backdrop behind the framed board. */
export const CHALK_BOARD_DEEP = '#1b2f27';
/** Title bar, one step darker than the board. */
export const CHALK_BAR = '#23382f';
/** Ink for text drawn on light surfaces (table header themes). */
export const CHALK_DARK_INK = '#1f2f27';
/** Book-feel CJK stack — system fonts only, no network fonts. */
export const BOARD_FONT =
  'KaiTi, STKaiti, "Kaiti SC", "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", serif';

export const MIN_BOARD_TIME = 0.4;
export const MAX_BOARD_TIME = 1.4;

function channelLuminance(value: number): number {
  const s = value / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** Parse `#rgb` / `#rrggbb`; null for anything else. */
export function parseHex(hex: string): [number, number, number] | null {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  let body = match[1];
  if (body.length === 3) {
    body = body
      .split('')
      .map((c) => c + c)
      .join('');
  }
  return [
    parseInt(body.slice(0, 2), 16),
    parseInt(body.slice(2, 4), 16),
    parseInt(body.slice(4, 6), 16),
  ];
}

/** WCAG relative luminance; null when the value is not a hex color. */
export function relativeLuminance(hex: string): number | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  return (
    0.2126 * channelLuminance(rgb[0]) +
    0.7152 * channelLuminance(rgb[1]) +
    0.0722 * channelLuminance(rgb[2])
  );
}

/**
 * Ink for text on the dark board: dark stored colors (unreadable on the
 * board) fall back to chalk white; already-light colors are kept as-is.
 */
export function chalkInk(hex?: string | null): string {
  if (!hex) return CHALK_INK;
  const luminance = relativeLuminance(hex);
  if (luminance === null) return CHALK_INK;
  // Below ~0.18 a color sits at under 1.5:1 against the board and is
  // effectively invisible; lift it to chalk. Saturated hues (e.g. red at
  // 0.21) stay so old lessons keep their color coding.
  return luminance < 0.18 ? CHALK_INK : hex;
}

/** Mix two hex colors; t=0 → a, t=1 → b. Unparseable input yields b. */
export function mixHex(a: string, b: string, t: number): string {
  const ra = parseHex(a);
  const rb = parseHex(b);
  if (!rb) return b;
  if (!ra) return b;
  const mix = (x: number, y: number) => Math.round(x + (y - x) * t);
  const hex = (v: number) => v.toString(16).padStart(2, '0');
  return `#${hex(mix(ra[0], rb[0]))}${hex(mix(ra[1], rb[1]))}${hex(mix(ra[2], rb[2]))}`;
}

/** Shape fills: dark stored fills are lifted toward chalk so they read on the board. */
export function chalkFill(hex?: string | null): string {
  if (!hex) return CHALK_FILL;
  const luminance = relativeLuminance(hex);
  if (luminance === null) return CHALK_FILL;
  if (luminance < 0.25) return mixHex(hex, CHALK_INK, 0.55);
  return hex;
}

/** Readable ink on a given background (table header themes). */
export function contrastInk(bg?: string | null): string {
  if (!bg) return CHALK_INK;
  const luminance = relativeLuminance(bg);
  if (luminance === null) return CHALK_INK;
  return luminance > 0.45 ? CHALK_DARK_INK : CHALK_INK;
}

/** Entry animations stay within 0.4–1.4s. */
export function clampBoardTime(seconds: number): number {
  if (!Number.isFinite(seconds)) return MIN_BOARD_TIME;
  return Math.min(MAX_BOARD_TIME, Math.max(MIN_BOARD_TIME, seconds));
}

/**
 * Per-child timing for sequential reveals (text lines, table rows, code
 * lines): each child animates for `duration`, starting `step` after the
 * previous one; total = duration + (count-1)*step ∈ [0.4, 1.4]s.
 */
export function sequentialPlan(count: number): { duration: number; step: number } {
  const n = Number.isFinite(count) && count > 1 ? Math.floor(count) : 1;
  const duration = MIN_BOARD_TIME;
  const step = n > 1 ? Math.min(0.2, 0.9 / n) : 0;
  return { duration, step };
}

/** LaTeX reveal scales with the formula length. */
export function latexDuration(latex: string): number {
  const length = Number.isFinite(latex?.length) ? Math.min(latex.length, 400) : 0;
  return clampBoardTime(MIN_BOARD_TIME + (length / 400) * 0.8);
}

/** Line growth scales with its distance. */
export function lineGrowDuration(dx: number, dy: number): number {
  const distance = Math.hypot(dx, dy);
  if (!Number.isFinite(distance)) return MIN_BOARD_TIME;
  return clampBoardTime(MIN_BOARD_TIME + (Math.min(distance, 1000) / 1000) * 0.8);
}

/** Stagger step for replaying the whole board, Manim step-by-step style. */
export function replayStep(count: number): number {
  const n = Number.isFinite(count) && count > 1 ? Math.floor(count) : 1;
  return n > 1 ? Math.min(0.3, 1.5 / n) : 0;
}

/** Delay of element `index` when replaying a board of `count` elements. */
export function replayDelay(index: number, count: number): number {
  const i = Number.isFinite(index) && index > 0 ? Math.floor(index) : 0;
  return i * replayStep(count);
}

export type EnterKind = 'write' | 'fade' | 'grow' | 'arrow';

const EASE = 'cubic-bezier(0.22, 0.61, 0.36, 1)';

/**
 * Narrow style shape: only the two animation keys. Spreading full
 * `CSSProperties` into SVG elements trips React's SVG attribute types
 * (alignmentBaseline etc.), so keep the return type minimal.
 */
export type EnterAnimationStyle = { animation: string; animationDelay: string };

const KEYFRAME_BY_KIND: Record<EnterKind, string> = {
  write: 'bb-chalk-write',
  fade: 'bb-chalk-fade',
  grow: 'bb-line-grow',
  arrow: 'bb-chalk-fade',
};

/** Inline style that plays one entry keyframe with the given timing. */
export function enterStyle(kind: EnterKind, duration: number, delay = 0): EnterAnimationStyle {
  const seconds = clampBoardTime(duration);
  const offset = Number.isFinite(delay) && delay > 0 ? delay : 0;
  return {
    animation: `${KEYFRAME_BY_KIND[kind]} ${seconds}s ${EASE} both`,
    animationDelay: `${offset}s`,
  };
}

/**
 * Shape entry: stroke draws on first (dash), then the fill fades in.
 * The fill delay rides in `animation-delay` because the longhand overrides
 * the shorthand's own delay.
 */
export function shapeEnterStyle(drawDuration: number, delay = 0): EnterAnimationStyle {
  const seconds = clampBoardTime(drawDuration);
  const offset = Number.isFinite(delay) && delay > 0 ? delay : 0;
  const fillDuration = Math.min(0.5, Math.max(0.2, seconds * 0.5));
  return {
    animation: `bb-shape-draw ${seconds}s ${EASE} both, bb-shape-fill ${fillDuration}s ease-in both`,
    animationDelay: `${offset}s, ${offset + seconds}s`,
  };
}
