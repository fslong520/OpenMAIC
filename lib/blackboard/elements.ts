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

export const BLACKBOARD_ACTIONS = [
  'bb_write_text',
  'bb_write_latex',
  'bb_write_shape',
  'bb_write_line',
  'bb_write_table',
  'bb_write_code',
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

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function paragraphHtml(content: string, fontSize: number): string {
  const safe = escapeHtml(content).replace(/\r\n|\r|\n/g, '<br>');
  return `<p style="font-size: ${fontSize}px;">${safe}</p>`;
}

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
    case 'bb_write_text': {
      if (typeof p.content !== 'string' || p.content.trim().length === 0)
        return 'bb_write_text: content must be a non-empty string.';
      if (p.fontSize !== undefined && (!finite(p.fontSize) || p.fontSize <= 0))
        return 'bb_write_text: fontSize must be a positive number.';
      break;
    }
    case 'bb_write_latex': {
      if (typeof p.latex !== 'string' || p.latex.trim().length === 0)
        return 'bb_write_latex: latex must be a non-empty string.';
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
      if (!finite(p.x) || !finite(p.y) || !finite(p.width) || !finite(p.height))
        return 'bb_write_table: x, y, width and height must be finite numbers.';
      if (p.width <= 0 || p.height <= 0)
        return 'bb_write_table: width and height must be positive.';
      break;
    }
    case 'bb_write_code': {
      if (typeof p.code !== 'string' || p.code.length === 0)
        return 'bb_write_code: code must be a non-empty string.';
      if (typeof p.language !== 'string' || p.language.trim().length === 0)
        return 'bb_write_code: language must be a non-empty string.';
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

  if (action === 'bb_write_text') {
    const fontSize = finite(p.fontSize) && p.fontSize > 0 ? p.fontSize : 18;
    const geometry = box(p, { width: 400, height: 100 });
    if (!geometry) return { ok: false, reason: 'bb_write_text: invalid geometry.' };
    return {
      ok: true,
      element: {
        id: elementId,
        type: 'text',
        content: paragraphHtml(p.content as string, fontSize),
        left: geometry.left,
        top: geometry.top,
        width: geometry.width,
        height: geometry.height,
        rotate: 0,
        defaultFontName: 'Microsoft YaHei',
        defaultColor: typeof p.color === 'string' ? p.color : '#333333',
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
        color: typeof p.color === 'string' ? p.color : '#000000',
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
        fill: typeof p.fillColor === 'string' ? p.fillColor : '#5b9bd5',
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
        color: typeof p.color === 'string' ? p.color : '#333333',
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
        outline: { width: 2, style: 'solid', color: '#eeece1' },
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
    fontSize: 14,
    left: geometry.left,
    top: geometry.top,
    width: geometry.width,
    height: geometry.height,
    rotate: 0,
  };
  if (typeof p.fileName === 'string' && p.fileName.length > 0) element.fileName = p.fileName;
  return { ok: true, element: element as unknown as PPTElement };
}
