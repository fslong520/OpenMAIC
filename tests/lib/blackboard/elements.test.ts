import { describe, expect, it } from 'vitest';
import { normalizeElement } from '@openmaic/dsl';
import { svgDataUrl } from '@/lib/blackboard/svg';
import { classroomBlackboardPayload } from '@/lib/blackboard/server';
import { assertWhiteboardRuntimePayload } from '@/lib/whiteboard/runtime/validate';
import {
  buildBlackboardElement,
  validateBlackboardParams,
  validateStoredBlackboardElement,
  BLACKBOARD_HEIGHT,
  BLACKBOARD_WIDTH,
} from '@/lib/blackboard/elements';

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563">' +
  '<rect x="40" y="40" width="200" height="100" fill="#ffd166" opacity="0">' +
  '<animate attributeName="opacity" to="1" dur="0.4s" begin="0s" fill="freeze"/></rect>' +
  '<text x="60" y="100" font-size="36">1/4</text></svg>';
const scriptSvg = VALID_SVG.replace('</text>', '</text><script>x</script>');

describe('validateBlackboardParams', () => {
  it('rejects empty text content and non-finite coordinates', () => {
    expect(validateBlackboardParams('bb_write_text', { content: '   ', x: 0, y: 0 })).toMatch(
      /non-empty/,
    );
    expect(
      validateBlackboardParams('bb_write_text', { content: 'hi', x: Number.NaN, y: 0 }),
    ).toMatch(/finite/);
    expect(validateBlackboardParams('bb_write_text', { content: 'hi', x: Infinity, y: 0 })).toMatch(
      /finite/,
    );
  });

  it('rejects non-rectangular and empty table data', () => {
    expect(
      validateBlackboardParams('bb_write_table', {
        x: 0,
        y: 0,
        width: 100,
        height: 50,
        data: [],
      }),
    ).toMatch(/rectangular/);
    expect(
      validateBlackboardParams('bb_write_table', {
        x: 0,
        y: 0,
        width: 100,
        height: 50,
        data: [['a', 'b'], ['c']],
      }),
    ).toMatch(/rectangular/);
  });

  it('rejects degenerate lines and bad shapes', () => {
    expect(
      validateBlackboardParams('bb_write_line', { startX: 10, startY: 10, endX: 10, endY: 10 }),
    ).toMatch(/distinct/);
    expect(
      validateBlackboardParams('bb_write_shape', {
        shape: 'hexagon',
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      }),
    ).toMatch(/rectangle, circle, or triangle/);
  });

  it('accepts a valid clear without params', () => {
    expect(validateBlackboardParams('bb_clear', {})).toBeNull();
  });
});

describe('buildBlackboardElement', () => {
  it('stores text as plain text and accepts comparison operators as teaching text', () => {
    // No markup filter: the renderer draws text nodes, so inequalities like
    // "x<y" must not be rejected; execution safety comes from rendering.
    for (const content of ['x<y', 'A<B', '5<10 and 10>5', 'a < b & c > d']) {
      expect(
        validateBlackboardParams('bb_write_text', { content, x: 0, y: 0 }),
        content,
      ).toBeNull();
    }

    const built = buildBlackboardElement('bb_write_text', { content: 'x<y', x: 10, y: 20 }, 'bb-1');
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.element.type).toBe('text');
    const content = (built.element as { content: string }).content;
    // Stored value is the literal text; the renderer draws it as text nodes.
    expect(content).toBe('x<y');
    expect(content).not.toContain('<p');
  });

  it('rejects code beyond the server limits at params level', () => {
    expect(
      validateBlackboardParams('bb_write_code', { language: 'py thon', code: 'x', x: 0, y: 0 }),
    ).toMatch(/language must match/);
    expect(
      validateBlackboardParams('bb_write_code', {
        language: 'python',
        code: Array.from({ length: 501 }, (_, i) => `l${i}`).join('\n'),
        x: 0,
        y: 0,
      }),
    ).toMatch(/500 lines/);
    expect(
      validateBlackboardParams('bb_write_code', {
        language: 'python',
        code: 'x'.repeat(1001),
        x: 0,
        y: 0,
      }),
    ).toMatch(/1000 characters/);
    expect(
      validateBlackboardParams('bb_write_code', {
        language: 'python',
        code: 'ok',
        x: 0,
        y: 0,
        fileName: 'x'.repeat(129),
      }),
    ).toMatch(/fileName must be/);
    expect(
      validateBlackboardParams('bb_write_code', { language: 'python', code: 'ok', x: 0, y: 0 }),
    ).toBeNull();
  });

  it('clamps positions into the 1000x563 board', () => {
    const built = buildBlackboardElement(
      'bb_write_text',
      { content: 'edge', x: -50, y: 9999 },
      'bb-2',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const el = built.element as { left: number; top: number };
    expect(el.left).toBe(0);
    expect(el.top).toBe(BLACKBOARD_HEIGHT);
    expect(BLACKBOARD_WIDTH).toBe(1000);
  });

  it('builds shapes with the preset path per kind', () => {
    const built = buildBlackboardElement(
      'bb_write_shape',
      { shape: 'triangle', x: 10, y: 10, width: 80, height: 60 },
      'bb-3',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const el = built.element as { path: string; viewBox: number[] };
    expect(el.path).toBe('M 500 0 L 1000 1000 L 0 1000 Z');
    expect(el.viewBox).toEqual([1000, 1000]);
  });

  it('splits code into DSL lines and keeps a rectangular table', () => {
    const code = buildBlackboardElement(
      'bb_write_code',
      { language: 'python', code: 'print(1)\nprint(2)', x: 5, y: 5 },
      'bb-4',
    );
    expect(code.ok).toBe(true);
    if (code.ok) {
      const lines = (code.element as { lines: { id: string; content: string }[] }).lines;
      expect(lines).toHaveLength(2);
      expect(lines[0]).toEqual({ id: 'L1', content: 'print(1)' });
    }

    const table = buildBlackboardElement(
      'bb_write_table',
      {
        x: 5,
        y: 5,
        width: 300,
        height: 120,
        data: [
          ['h1', 'h2'],
          ['a', 'b'],
        ],
      },
      'bb-5',
    );
    expect(table.ok).toBe(true);
    if (table.ok) {
      const el = table.element as { colWidths: number[]; data: unknown[][] };
      expect(el.colWidths).toHaveLength(2);
      expect(el.data).toHaveLength(2);
      expect(el.data[0]).toHaveLength(2);
    }
  });

  it('refuses to build an element for bb_clear', () => {
    const built = buildBlackboardElement('bb_clear', {}, 'bb-6');
    expect(built.ok).toBe(false);
  });
});

describe('validateStoredBlackboardElement (API gate)', () => {
  const base = { id: 'bb-1', left: 10, top: 10, width: 200, height: 80, rotate: 0 };

  it('accepts markup as inert plain text but rejects field smuggling', () => {
    // Content is drawn as text nodes, so angle brackets are inert; the
    // execution risk is field smuggling, which the exact field-set whitelist
    // blocks.
    expect(
      validateStoredBlackboardElement({
        ...base,
        type: 'text',
        content: '<img src=x onerror=alert(1)>',
        defaultFontName: 'Arial',
        defaultColor: '#333333',
      }),
    ).toBeNull();
    // Smuggled HTML via an unknown field is rejected by the whitelist.
    expect(
      validateStoredBlackboardElement({
        ...base,
        type: 'text',
        content: 'ok',
        html: '<b>x</b>',
        defaultFontName: 'Arial',
        defaultColor: '#333333',
      }),
    ).toMatch(/unexpected field "html"/);
  });

  it('rejects unknown types, preset-breaking shape paths and bad colors', () => {
    expect(validateStoredBlackboardElement({ ...base, type: 'video', src: 'x' })).toMatch(
      /unknown element type/,
    );
    expect(
      validateStoredBlackboardElement({
        ...base,
        type: 'shape',
        viewBox: [1000, 1000],
        path: 'M0 0 L1 1 Z',
        fill: '#ffffff',
        fixedRatio: false,
      }),
    ).toMatch(/preset bb shapes/);
    expect(
      validateStoredBlackboardElement({
        id: 'bb-1',
        type: 'line',
        left: 10,
        top: 10,
        width: 2,
        start: [0, 0],
        end: [50, 50],
        style: 'solid',
        color: 'red; behavior:url(x)',
        points: ['', ''],
      }),
    ).toMatch(/invalid color/);
    expect(
      validateStoredBlackboardElement({
        ...base,
        type: 'text',
        content: 'x',
        defaultFontName: 'Arial',
        defaultColor: '#333333',
        left: Number.NaN,
      }),
    ).toMatch(/invalid geometry/);
  });

  it('accepts every element the client builder can produce (round trip)', () => {
    const cases: [Parameters<typeof buildBlackboardElement>[0], Record<string, unknown>][] = [
      ['bb_write_text', { content: '步骤一：提出问题', x: 60, y: 60, color: '#ff0000' }],
      ['bb_write_latex', { latex: 'E=mc^2', x: 60, y: 160 }],
      ['bb_write_shape', { shape: 'triangle', x: 40, y: 200, width: 120, height: 90 }],
      ['bb_write_line', { startX: 50, startY: 100, endX: 300, endY: 100, arrowEnd: true }],
      ['bb_write_table', { x: 60, y: 300, width: 400, height: 120, data: [['h'], ['v']] }],
      ['bb_write_code', { language: 'python', code: 'print(1)', x: 500, y: 60 }],
      ['bb_write_svg', { svg: VALID_SVG }],
    ];
    for (const [action, params] of cases) {
      const built = buildBlackboardElement(action, params, 'bb-rt');
      expect(built.ok, `${action} should build`).toBe(true);
      if (!built.ok) continue;
      // The DSL runtime normalizes everything the builder produces — the
      // regression gate that caught type:'svg' being rejected by the
      // whiteboard runtime payload check.
      expect(() => normalizeElement(built.element), `${action} must normalize`).not.toThrow();
      expect(
        validateStoredBlackboardElement(built.element),
        `${action} should pass the API gate`,
      ).toBeNull();
    }
  });
});

describe('bb_write_svg (whole-board animation)', () => {
  it('validates params and builds the fixed full-board element', () => {
    expect(validateBlackboardParams('bb_write_svg', { svg: VALID_SVG })).toBeNull();
    expect(validateBlackboardParams('bb_write_svg', {})).toMatch(/must be a string/);
    expect(validateBlackboardParams('bb_write_svg', { svg: scriptSvg })).toMatch(/script/);

    const built = buildBlackboardElement('bb_write_svg', { svg: VALID_SVG }, 'bb-svg-1');
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    // carried by a standard DSL image element with the SVG data URL src
    expect(built.element).toMatchObject({
      type: 'image',
      left: 0,
      top: 0,
      width: 1000,
      height: 563,
      rotate: 0,
      fixedRatio: true,
    });
    const src = (built.element as { src?: string }).src ?? '';
    expect(src.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(() => normalizeElement(built.element)).not.toThrow();
    expect(validateStoredBlackboardElement(built.element)).toBeNull();
  });

  it('rejects stored image elements with scripts, foreign src or wrong geometry', () => {
    const base = {
      id: 'bb-s',
      type: 'image',
      src: svgDataUrl(VALID_SVG),
      left: 0,
      top: 0,
      width: 1000,
      height: 563,
      rotate: 0,
      fixedRatio: true,
    };
    // script smuggled inside the decoded document
    expect(validateStoredBlackboardElement({ ...base, src: svgDataUrl(scriptSvg) })).toMatch(
      /script/,
    );
    // foreign src: http and other data MIME fail the prefix check
    expect(validateStoredBlackboardElement({ ...base, src: 'https://evil.example/x.svg' })).toMatch(
      /data URL/,
    );
    expect(validateStoredBlackboardElement({ ...base, src: 'data:image/png;base64,AAAA' })).toMatch(
      /data URL/,
    );
    // exact field set + pinned geometry
    expect(validateStoredBlackboardElement({ ...base, onclick: 'x' })).not.toBeNull();
    expect(validateStoredBlackboardElement({ ...base, left: 10 })).not.toBeNull();
    expect(validateStoredBlackboardElement({ ...base, width: 500 })).not.toBeNull();
    // rotate/fixedRatio are part of the exact key set the runtime needs
    expect(validateStoredBlackboardElement({ ...base, rotate: 90 })).toBeNull();
    expect(validateStoredBlackboardElement({ ...base, rotate: 'x' })).not.toBeNull();
    expect(validateStoredBlackboardElement({ ...base, fixedRatio: 'x' })).not.toBeNull();
    // mismatched tags: the string checks pass but the XML parser must not
    const broken = svgDataUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"><text>x</tspan></text></svg>',
    );
    expect(validateStoredBlackboardElement({ ...base, src: broken })).not.toBeNull();
  });

  it('produces an element_added payload the whiteboard runtime accepts', () => {
    const built = buildBlackboardElement('bb_write_svg', { svg: VALID_SVG }, 'bb-rt-svg');
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const payload = classroomBlackboardPayload({
      kind: 'element_added',
      element: built.element as never,
    });
    expect(() => assertWhiteboardRuntimePayload(payload)).not.toThrow();

    // regression: without rotate the runtime payload schema rejects it —
    // this is the exact 400 the real device hit.
    const { rotate: _dropped, ...withoutRotate } = built.element as unknown as Record<
      string,
      unknown
    >;
    const bad = classroomBlackboardPayload({
      kind: 'element_added',
      element: withoutRotate as never,
    });
    expect(() => assertWhiteboardRuntimePayload(bad)).toThrow(/rotate/);
  });
});
