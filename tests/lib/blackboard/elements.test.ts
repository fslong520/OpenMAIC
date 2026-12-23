import { describe, expect, it } from 'vitest';
import {
  buildBlackboardElement,
  validateBlackboardParams,
  BLACKBOARD_HEIGHT,
  BLACKBOARD_WIDTH,
} from '@/lib/blackboard/elements';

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
  it('escapes HTML in text content', () => {
    const built = buildBlackboardElement(
      'bb_write_text',
      { content: '<script>alert(1)</script>', x: 10, y: 20 },
      'bb-1',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.element.type).toBe('text');
    const content = (built.element as { content: string }).content;
    expect(content).not.toContain('<script>');
    expect(content).toContain('&lt;script&gt;');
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
