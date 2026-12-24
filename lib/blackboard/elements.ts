/**
 * Classroom blackboard (bb_*) element vocabulary.
 *
 * Pure builders shared by the QA tools (server, validation only) and the
 * blackboard store (client, element construction). Elements follow the DSL
 * PPTElement contract validated by the whiteboard runtime (`additionalProperties:
 * false`), and the same 1000 x 563 coordinate system as the classroom
 * whiteboard. This module never touches stage.whiteboard.
 */

import type { CodeLine, PPTElement } from '@openmaic/dsl';
import { SVG_DATA_URL_PREFIX, svgDataUrl, validateSvgDocument } from '@/lib/blackboard/svg';

export const BLACKBOARD_ACTIONS = [
  'bb_write_text',
  'bb_write_latex',
  'bb_write_shape',
  'bb_write_line',
  'bb_write_table',
  'bb_write_code',
  'bb_write_svg',
  'bb_clear',
] as const;

export type BlackboardActionName = (typeof BLACKBOARD_ACTIONS)[number];

export function isBlackboardAction(name: string): name is BlackboardActionName {
  return (BLACKBOARD_ACTIONS as readonly string[]).includes(name);
}

/** Same canvas geometry as the classroom whiteboard (see prompts guidance). */
export const BLACKBOARD_WIDTH = 1000;
export const BLACKBOARD_HEIGHT = 563;

const SHAPE_PATHS: Record<'rectangle' | 'circle' | 'triangle', string> = {
  rectangle: 'M 0 0 L 1000 0 L 1000 1000 L 0 1000 Z',
  circle: 'M 500 0 A 500 500 0 1 1 499 0 Z',
  triangle: 'M 500 0 L 1000 1000 L 0 1000 Z',
};

export type BlackboardBuildResult =
  | { ok: true; element: PPTElement }
  | { ok: false; reason: string };

type UnknownRecord = Record<string, unknown>;

function asRecord(params: unknown): UnknownRecord | null {
  return params && typeof params === 'object' && !Array.isArray(params)
    ? (params as UnknownRecord)
    : null;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Position clamps into the board; sizes must be finite and positive. */
function box(params: UnknownRecord, defaults: { width: number; height: number }) {
  if (!finite(params.x) || !finite(params.y)) return null;
  const width = params.width === undefined ? defaults.width : params.width;
  const height = params.height === undefined ? defaults.height : params.height;
  if (!finite(width) || !finite(height) || width <= 0 || height <= 0) return null;
  const left = Math.min(Math.max(params.x, 0), BLACKBOARD_WIDTH);
  const top = Math.min(Math.max(params.y, 0), BLACKBOARD_HEIGHT);
  return {
    left,
    top,
    width: Math.min(width, BLACKBOARD_WIDTH),
    height: Math.min(height, BLACKBOARD_HEIGHT),
  };
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/**
 * Only hex colors reach storage or rendering; anything else falls back to the
 * element default. The board never carries arbitrary CSS.
 */
function normalizeColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value) ? value : fallback;
}

const TEXT_LIMIT = 10_000;
const LATEX_LIMIT = 10_000;
const CODE_LIMIT = 30_000;

function isRectangularStringMatrix(value: unknown): value is string[][] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const columns = Array.isArray(value[0]) ? value[0].length : 0;
  return (
    columns > 0 &&
    value.every(
      (row) =>
        Array.isArray(row) &&
        row.length === columns &&
        row.every((cell) => typeof cell === 'string'),
    )
  );
}

/**
 * Validate raw tool params for one bb_* action. Returns an error string the
 * model can act on, or null when the params can build an element. Shared by
 * the server tools (reject before dispatch) and the client store (defensive).
 */
export function validateBlackboardParams(
  action: BlackboardActionName,
  params: unknown,
): string | null {
  const p = asRecord(params);
  if (!p) return `${action}: params must be an object.`;
  if (action === 'bb_clear') return null;

  switch (action) {
    case 'bb_write_svg': {
      const svgError = validateSvgDocument(p.svg);
      if (svgError) return `bb_write_svg: ${svgError}`;
      break;
    }
    case 'bb_write_text': {
      if (typeof p.content !== 'string' || p.content.trim().length === 0)
        return 'bb_write_text: content must be a non-empty string.';
      if (p.content.length > TEXT_LIMIT)
        return `bb_write_text: content must be at most ${TEXT_LIMIT} characters.`;
      // No markup filter here on purpose: the renderer draws content as text
      // nodes, so "x<y" is legitimate teaching text and nothing can execute.
      break;
    }
    case 'bb_write_latex': {
      if (typeof p.latex !== 'string' || p.latex.trim().length === 0)
        return 'bb_write_latex: latex must be a non-empty string.';
      if (p.latex.length > LATEX_LIMIT)
        return `bb_write_latex: latex must be at most ${LATEX_LIMIT} characters.`;
      break;
    }
    case 'bb_write_shape': {
      if (p.shape !== 'rectangle' && p.shape !== 'circle' && p.shape !== 'triangle')
        return 'bb_write_shape: shape must be rectangle, circle, or triangle.';
      if (p.fillColor !== undefined && typeof p.fillColor !== 'string')
        return 'bb_write_shape: fillColor must be a string.';
      break;
    }
    case 'bb_write_line': {
      if (
        !finite(p.startX) ||
        !finite(p.startY) ||
        !finite(p.endX) ||
        !finite(p.endY) ||
        (p.startX === p.endX && p.startY === p.endY)
      )
        return 'bb_write_line: startX/startY/endX/endY must be finite and the endpoints distinct.';
      if (p.width !== undefined && (!finite(p.width) || p.width <= 0))
        return 'bb_write_line: width must be a positive number.';
      if (p.style !== undefined && p.style !== 'solid' && p.style !== 'dashed')
        return 'bb_write_line: style must be solid or dashed.';
      break;
    }
    case 'bb_write_table': {
      if (!isRectangularStringMatrix(p.data))
        return 'bb_write_table: data must be a non-empty rectangular string matrix (first row is the header).';
      const rows = (p.data as string[][]).length;
      const cols = (p.data as string[][])[0].length;
      if (rows > 100 || cols > 20)
        return 'bb_write_table: data must be at most 100 rows by 20 columns.';
      if ((p.data as string[][]).some((row) => row.some((cell) => cell.length > 500)))
        return 'bb_write_table: each cell must be at most 500 characters.';
      if (!finite(p.x) || !finite(p.y) || !finite(p.width) || !finite(p.height))
        return 'bb_write_table: x, y, width and height must be finite numbers.';
      if (p.width <= 0 || p.height <= 0)
        return 'bb_write_table: width and height must be positive.';
      break;
    }
    case 'bb_write_code': {
      if (typeof p.code !== 'string' || p.code.length === 0)
        return 'bb_write_code: code must be a non-empty string.';
      if (p.code.length > CODE_LIMIT)
        return `bb_write_code: code must be at most ${CODE_LIMIT} characters.`;
      if (typeof p.language !== 'string' || !/^[A-Za-z0-9_+#.-]{1,32}$/.test(p.language))
        return 'bb_write_code: language must match [A-Za-z0-9_+#.-] (1-32 chars).';
      const codeLines = p.code.split('\n');
      if (codeLines.length > 500) return 'bb_write_code: code must be at most 500 lines.';
      if (codeLines.some((line) => line.length > 1000))
        return 'bb_write_code: each line must be at most 1000 characters.';
      if (p.fileName !== undefined && (typeof p.fileName !== 'string' || p.fileName.length > 128))
        return 'bb_write_code: fileName must be a string of at most 128 characters.';
      if (!finite(p.x) || !finite(p.y)) return 'bb_write_code: x and y must be finite numbers.';
      if (p.width !== undefined && (!finite(p.width) || p.width <= 0))
        return 'bb_write_code: width must be a positive number.';
      if (p.height !== undefined && (!finite(p.height) || p.height <= 0))
        return 'bb_write_code: height must be a positive number.';
      break;
    }
  }

  if ('x' in p && action !== 'bb_write_line' && (!finite(p.x) || !finite(p.y)))
    return `${action}: x and y must be finite numbers.`;
  if ('width' in p && action !== 'bb_write_line' && p.width !== undefined && !finite(p.width))
    return `${action}: width must be a finite number.`;
  if ('height' in p && action !== 'bb_write_line' && p.height !== undefined && !finite(p.height))
    return `${action}: height must be a finite number.`;
  return null;
}

/**
 * Build the DSL element for one validated bb_* dispatch. `elementId` is the
 * id minted by the tool (or a caller-supplied id in tests).
 */
export function buildBlackboardElement(
  action: BlackboardActionName,
  params: unknown,
  elementId: string,
): BlackboardBuildResult {
  const invalid = validateBlackboardParams(action, params);
  if (invalid) return { ok: false, reason: invalid };
  if (action === 'bb_clear') return { ok: false, reason: 'bb_clear builds no element.' };

  const p = asRecord(params)!;

  if (action === 'bb_write_svg') {
    const svgError = validateSvgDocument(p.svg);
    if (svgError) return { ok: false, reason: `bb_write_svg: ${svgError}` };
    // The DSL runtime normalizes only its own element types, so the demo is
    // carried by a standard `image` element whose src is the validated
    // SVG data URL (the renderer recognizes exactly this prefix).
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'image',
        src: svgDataUrl((p.svg as string).trim()),
        left: 0,
        top: 0,
        width: BLACKBOARD_WIDTH,
        height: BLACKBOARD_HEIGHT,
        // The whiteboard runtime payload schema requires rotate on every
        // element, and its canonical form carries fixedRatio — both must
        // round-trip through the stored whitelist unchanged.
        rotate: 0,
        fixedRatio: true,
      } as unknown as PPTElement,
    };
  }

  if (action === 'bb_write_text') {
    const geometry = box(p, { width: 400, height: 100 });
    if (!geometry) return { ok: false, reason: 'bb_write_text: invalid geometry.' };
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'text',
        // Plain text only: the renderer draws it as text nodes, never HTML.
        content: p.content as string,
        left: geometry.left,
        top: geometry.top,
        width: geometry.width,
        height: geometry.height,
        rotate: 0,
        defaultFontName: 'Microsoft YaHei',
        defaultColor: normalizeColor(p.color, '#f5f2e8'),
      },
    };
  }

  if (action === 'bb_write_latex') {
    const geometry = box(p, { width: 400, height: 80 });
    if (!geometry) return { ok: false, reason: 'bb_write_latex: invalid geometry.' };
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'latex',
        left: geometry.left,
        top: geometry.top,
        width: geometry.width,
        height: geometry.height,
        rotate: 0,
        latex: p.latex as string,
        color: normalizeColor(p.color, '#f5f2e8'),
        fixedRatio: true,
      },
    };
  }

  if (action === 'bb_write_shape') {
    const geometry = box(p, { width: 160, height: 120 });
    if (!geometry) return { ok: false, reason: 'bb_write_shape: invalid geometry.' };
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'shape',
        viewBox: [1000, 1000],
        path: SHAPE_PATHS[p.shape as 'rectangle' | 'circle' | 'triangle'],
        left: geometry.left,
        top: geometry.top,
        width: geometry.width,
        height: geometry.height,
        rotate: 0,
        fill: normalizeColor(p.fillColor, '#8fc7f5'),
        fixedRatio: false,
      },
    };
  }

  if (action === 'bb_write_line') {
    const startX = p.startX as number;
    const startY = p.startY as number;
    const endX = p.endX as number;
    const endY = p.endY as number;
    const left = Math.min(Math.max(Math.min(startX, endX), 0), BLACKBOARD_WIDTH);
    const top = Math.min(Math.max(Math.min(startY, endY), 0), BLACKBOARD_HEIGHT);
    const thickness = finite(p.width) && p.width > 0 ? p.width : 2;
    const rawMarkers: [unknown, unknown] =
      Array.isArray(p.points) && p.points.length === 2 ? [p.points[0], p.points[1]] : ['', ''];
    const markers: ['' | 'arrow', '' | 'arrow'] = [
      rawMarkers[0] === 'arrow' ? 'arrow' : '',
      rawMarkers[1] === 'arrow' ? 'arrow' : '',
    ];
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'line',
        left,
        top,
        width: thickness,
        start: [startX - left, startY - top],
        end: [endX - left, endY - top],
        style: p.style === 'dashed' ? 'dashed' : 'solid',
        color: normalizeColor(p.color, '#f5f2e8'),
        points: markers,
      },
    };
  }

  if (action === 'bb_write_table') {
    const data = p.data as string[][];
    const geometry = box(p, { width: 480, height: 160 });
    if (!geometry) return { ok: false, reason: 'bb_write_table: invalid geometry.' };
    let cellId = 0;
    const cells = data.map((row) =>
      row.map((text) => ({
        id: `bbcell_${cellId++}`,
        colspan: 1,
        rowspan: 1,
        text,
      })),
    );
    const columns = data[0].length;
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'table',
        left: geometry.left,
        top: geometry.top,
        width: geometry.width,
        height: geometry.height,
        rotate: 0,
        colWidths: Array.from({ length: columns }, () => 1 / columns),
        cellMinHeight: 36,
        data: cells,
        outline: { width: 2, style: 'solid', color: '#f5f2e8' },
      },
    };
  }

  // bb_write_code
  const geometry = box(p, { width: 500, height: 300 });
  if (!geometry) return { ok: false, reason: 'bb_write_code: invalid geometry.' };
  const lines: CodeLine[] = (p.code as string).split('\n').map((content, index) => ({
    id: `L${index + 1}`,
    content,
  }));
  const element: Record<string, unknown> = {
    id: elementId,
    type: 'code',
    language: p.language,
    lines,
    showLineNumbers: true,
    fontSize: 16,
    left: geometry.left,
    top: geometry.top,
    width: geometry.width,
    height: geometry.height,
    rotate: 0,
  };
  if (typeof p.fileName === 'string' && p.fileName.length > 0) element.fileName = p.fileName;
  return { ok: true, element: element as unknown as PPTElement };
}

// ==================== Stored-element whitelist (API gate) ====================

const ELEMENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPlainString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function checkShape(
  el: JsonObject,
  required: readonly string[],
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of required) {
    if (!(key in el)) return `missing field "${key}"`;
  }
  for (const key of Object.keys(el)) {
    if (!allowed.has(key)) return `unexpected field "${key}"`;
  }
  return null;
}

function checkBox(el: JsonObject): string | null {
  if (
    !isFiniteNumber(el.left) ||
    !isFiniteNumber(el.top) ||
    !isFiniteNumber(el.width) ||
    !isFiniteNumber(el.height) ||
    (el.width as number) <= 0 ||
    (el.height as number) <= 0
  ) {
    return 'invalid geometry';
  }
  return null;
}

const ALLOWED_TEXT_KEYS = new Set([
  'id',
  'type',
  'content',
  'left',
  'top',
  'width',
  'height',
  'rotate',
  'defaultFontName',
  'defaultColor',
]);
const ALLOWED_LATEX_KEYS = new Set([
  'id',
  'type',
  'latex',
  'left',
  'top',
  'width',
  'height',
  'rotate',
  'color',
  'fixedRatio',
]);
const ALLOWED_SHAPE_KEYS = new Set([
  'id',
  'type',
  'viewBox',
  'path',
  'left',
  'top',
  'width',
  'height',
  'rotate',
  'fill',
  'fixedRatio',
]);
const ALLOWED_LINE_KEYS = new Set([
  'id',
  'type',
  'left',
  'top',
  'width',
  'start',
  'end',
  'style',
  'color',
  'points',
]);
const ALLOWED_TABLE_KEYS = new Set([
  'id',
  'type',
  'left',
  'top',
  'width',
  'height',
  'rotate',
  'colWidths',
  'cellMinHeight',
  'data',
  'outline',
]);
const ALLOWED_IMAGE_KEYS = new Set([
  'id',
  'type',
  'src',
  'left',
  'top',
  'width',
  'height',
  'rotate',
  'fixedRatio',
]);
const ALLOWED_CODE_KEYS = new Set([
  'id',
  'type',
  'language',
  'lines',
  'left',
  'top',
  'width',
  'height',
  'rotate',
  'showLineNumbers',
  'fontSize',
  'fileName',
]);
const PRESET_SHAPE_PATHS = new Set(Object.values(SHAPE_PATHS));

/**
 * The API gate for stored blackboard elements: only the six bb_* element
 * shapes, only their exact field sets (no smuggled `html`/`content` markup),
 * plain-text content, preset shape paths and hex colors. Returns an error
 * string to reject with (400), or null when the element may be persisted.
 */
export function validateStoredBlackboardElement(value: unknown): string | null {
  if (!isJsonObject(value)) return 'element must be an object.';
  const el = value;
  const type = el.type;
  if (
    typeof type !== 'string' ||
    !['text', 'latex', 'shape', 'line', 'table', 'code', 'image'].includes(type)
  ) {
    return 'unknown element type';
  }
  if ('autoHeight' in el || 'textOverflow' in el) return 'element sizing is out of contract';
  if (typeof el.id !== 'string' || !ELEMENT_ID_RE.test(el.id)) return 'invalid element id';
  if (el.rotate !== undefined && !isFiniteNumber(el.rotate)) return 'invalid rotate';

  if (type === 'image') return checkStoredImageElement(el);

  if (type === 'text') {
    const shapeError = checkShape(
      el,
      [
        'id',
        'type',
        'content',
        'left',
        'top',
        'width',
        'height',
        'rotate',
        'defaultFontName',
        'defaultColor',
      ],
      ALLOWED_TEXT_KEYS,
    );
    if (shapeError) return shapeError;
    if (typeof el.content !== 'string' || el.content.length === 0 || el.content.length > TEXT_LIMIT)
      return 'invalid text content';
    if (!isPlainString(el.defaultFontName, 64)) return 'invalid font';
    if (typeof el.defaultColor !== 'string' || !HEX_COLOR_RE.test(el.defaultColor))
      return 'invalid color';
    return checkBox(el);
  }

  if (type === 'latex') {
    const shapeError = checkShape(
      el,
      ['id', 'type', 'latex', 'left', 'top', 'width', 'height', 'rotate'],
      ALLOWED_LATEX_KEYS,
    );
    if (shapeError) return shapeError;
    if (!isPlainString(el.latex, LATEX_LIMIT)) return 'invalid latex';
    if ('color' in el && (typeof el.color !== 'string' || !HEX_COLOR_RE.test(el.color)))
      return 'invalid color';
    if ('fixedRatio' in el && typeof el.fixedRatio !== 'boolean') return 'invalid fixedRatio';
    return checkBox(el);
  }

  if (type === 'shape') {
    const shapeError = checkShape(
      el,
      [
        'id',
        'type',
        'viewBox',
        'path',
        'left',
        'top',
        'width',
        'height',
        'rotate',
        'fill',
        'fixedRatio',
      ],
      ALLOWED_SHAPE_KEYS,
    );
    if (shapeError) return shapeError;
    if (
      !Array.isArray(el.viewBox) ||
      el.viewBox.length !== 2 ||
      !el.viewBox.every(isFiniteNumber) ||
      (el.viewBox as number[]).some((n) => n <= 0)
    )
      return 'invalid viewBox';
    if (typeof el.path !== 'string' || !PRESET_SHAPE_PATHS.has(el.path))
      return 'path must be one of the preset bb shapes';
    if (typeof el.fill !== 'string' || !HEX_COLOR_RE.test(el.fill)) return 'invalid fill';
    if (typeof el.fixedRatio !== 'boolean') return 'invalid fixedRatio';
    return checkBox(el);
  }

  if (type === 'line') {
    const shapeError = checkShape(
      el,
      ['id', 'type', 'left', 'top', 'width', 'start', 'end', 'style', 'color', 'points'],
      ALLOWED_LINE_KEYS,
    );
    if (shapeError) return shapeError;
    if (
      !isFiniteNumber(el.left) ||
      !isFiniteNumber(el.top) ||
      !isFiniteNumber(el.width) ||
      (el.width as number) <= 0
    )
      return 'invalid geometry';
    const pair = (v: unknown): boolean =>
      Array.isArray(v) && v.length === 2 && v.every(isFiniteNumber);
    if (!pair(el.start) || !pair(el.end)) return 'invalid endpoints';
    if (el.style !== 'solid' && el.style !== 'dashed') return 'invalid style';
    if (typeof el.color !== 'string' || !HEX_COLOR_RE.test(el.color)) return 'invalid color';
    if (
      !Array.isArray(el.points) ||
      el.points.length !== 2 ||
      !el.points.every((m) => m === '' || m === 'arrow')
    )
      return 'invalid points';
    return null;
  }

  if (type === 'table') {
    const shapeError = checkShape(
      el,
      [
        'id',
        'type',
        'left',
        'top',
        'width',
        'height',
        'rotate',
        'colWidths',
        'cellMinHeight',
        'data',
        'outline',
      ],
      ALLOWED_TABLE_KEYS,
    );
    if (shapeError) return shapeError;
    const boxError = checkBox(el);
    if (boxError) return boxError;
    if (!isFiniteNumber(el.cellMinHeight) || (el.cellMinHeight as number) <= 0)
      return 'invalid cellMinHeight';
    // data is a rectangular matrix of cell objects (PPTTableElement shape).
    const data = el.data;
    if (!Array.isArray(data) || data.length === 0 || data.length > 100) return 'invalid table data';
    const columns = Array.isArray(data[0]) ? data[0].length : 0;
    if (columns === 0 || columns > 20) return 'invalid table data';
    for (const row of data) {
      if (!Array.isArray(row) || row.length !== columns) return 'invalid table data';
      for (const cell of row) {
        if (!isJsonObject(cell)) return 'invalid table cell';
        for (const key of Object.keys(cell)) {
          if (!['id', 'colspan', 'rowspan', 'text'].includes(key))
            return `unexpected table cell field "${key}"`;
        }
        if (typeof cell.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cell.id))
          return 'invalid table cell id';
        if (
          typeof cell.colspan !== 'number' ||
          !Number.isInteger(cell.colspan) ||
          cell.colspan < 1 ||
          typeof cell.rowspan !== 'number' ||
          !Number.isInteger(cell.rowspan) ||
          cell.rowspan < 1
        )
          return 'invalid table cell span';
        if (typeof cell.text !== 'string' || cell.text.length > 500)
          return 'invalid table cell text';
      }
    }
    if (
      !Array.isArray(el.colWidths) ||
      el.colWidths.length !== columns ||
      !el.colWidths.every(isFiniteNumber)
    )
      return 'invalid colWidths';
    const outline = el.outline;
    if (
      !isJsonObject(outline) ||
      !isFiniteNumber(outline.width) ||
      (outline.style !== 'solid' && outline.style !== 'dashed') ||
      typeof outline.color !== 'string' ||
      !HEX_COLOR_RE.test(outline.color)
    )
      return 'invalid outline';
    return null;
  }

  // code
  const shapeError = checkShape(
    el,
    [
      'id',
      'type',
      'language',
      'lines',
      'left',
      'top',
      'width',
      'height',
      'rotate',
      'showLineNumbers',
      'fontSize',
    ],
    ALLOWED_CODE_KEYS,
  );
  if (shapeError) return shapeError;
  const boxError = checkBox(el);
  if (boxError) return boxError;
  if (typeof el.language !== 'string' || !/^[A-Za-z0-9_+#.-]{1,32}$/.test(el.language))
    return 'invalid language';
  if (typeof el.showLineNumbers !== 'boolean') return 'invalid showLineNumbers';
  if (!isFiniteNumber(el.fontSize) || (el.fontSize as number) < 8 || (el.fontSize as number) > 72)
    return 'invalid fontSize';
  if ('fileName' in el && (typeof el.fileName !== 'string' || el.fileName.length > 128))
    return 'invalid fileName';
  if (!Array.isArray(el.lines) || el.lines.length === 0 || el.lines.length > 500)
    return 'invalid code lines';
  for (const line of el.lines) {
    if (
      !isJsonObject(line) ||
      typeof line.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(line.id) ||
      typeof line.content !== 'string' ||
      line.content.length > 1000
    ) {
      return 'invalid code line';
    }
  }
  return null;
}

/**
 * `image` elements on the blackboard: exact field set, src restricted to
 * the animated-SVG data URL (which re-runs the full document validation
 * after decoding), geometry pinned to the full board. http(s) and other
 * data MIME types fail the prefix check before any decoding happens.
 */
function checkStoredImageElement(el: JsonObject): string | null {
  const shapeError = checkShape(
    el,
    ['id', 'type', 'src', 'left', 'top', 'width', 'height', 'rotate', 'fixedRatio'],
    ALLOWED_IMAGE_KEYS,
  );
  if (shapeError) return shapeError;
  if (typeof el.fixedRatio !== 'boolean') return 'invalid fixedRatio';
  if (typeof el.src !== 'string' || !el.src.startsWith(SVG_DATA_URL_PREFIX))
    return 'image src must be an animated SVG data URL';
  let decoded: string;
  try {
    decoded = decodeURIComponent(el.src.slice(SVG_DATA_URL_PREFIX.length));
  } catch {
    return 'image src is not a valid percent-encoded data URL';
  }
  const svgError = validateSvgDocument(decoded);
  if (svgError) return svgError;
  const boxError = checkBox(el);
  if (boxError) return boxError;
  // Pinned to the full board at the origin so the <img> box matches the
  // SVG viewBox exactly.
  if (el.left !== 0 || el.top !== 0) return 'image element must sit at 0,0';
  if (el.width !== BLACKBOARD_WIDTH || el.height !== BLACKBOARD_HEIGHT)
    return `image element must be ${BLACKBOARD_WIDTH}x${BLACKBOARD_HEIGHT}`;
  return null;
}
