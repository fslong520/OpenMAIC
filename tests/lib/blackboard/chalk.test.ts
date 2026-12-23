import { describe, expect, it } from 'vitest';
import {
  CHALK_FILL,
  CHALK_INK,
  MAX_BOARD_TIME,
  MIN_BOARD_TIME,
  chalkFill,
  chalkInk,
  clampBoardTime,
  contrastInk,
  enterStyle,
  latexDuration,
  lineGrowDuration,
  mixHex,
  parseHex,
  relativeLuminance,
  replayDelay,
  replayStep,
  sequentialPlan,
  shapeEnterStyle,
} from '@/lib/blackboard/chalk';

describe('chalk palette fallbacks', () => {
  it('parses hex colors and rejects garbage', () => {
    expect(parseHex('#fff')).toEqual([255, 255, 255]);
    expect(parseHex('#333333')).toEqual([51, 51, 51]);
    expect(parseHex('red')).toBeNull();
    expect(parseHex('#12345')).toBeNull();
  });

  it('computes WCAG luminance', () => {
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 5);
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 5);
    expect(relativeLuminance('nope')).toBeNull();
  });

  it('lifts dark stored ink to chalk white, keeps light colors', () => {
    // Old lessons stored #333/#000 — unreadable on the dark board.
    expect(chalkInk('#333333')).toBe(CHALK_INK);
    expect(chalkInk('#000000')).toBe(CHALK_INK);
    expect(chalkInk(undefined)).toBe(CHALK_INK);
    expect(chalkInk('garbage')).toBe(CHALK_INK);
    expect(chalkInk('#00ff00')).toBe('#00ff00'); // bright colors survive
    expect(chalkInk('#ffff00')).toBe('#ffff00');
  });

  it('mixes hex colors', () => {
    expect(mixHex('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mixHex('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
  });

  it('lifts dark shape fills toward chalk, keeps vivid fills', () => {
    expect(chalkFill(undefined)).toBe(CHALK_FILL);
    expect(chalkFill('#0a0a0a')).not.toBe('#0a0a0a'); // lifted off pure black
    const lifted = relativeLuminance(chalkFill('#0a0a0a'));
    expect(lifted).not.toBeNull();
    expect(lifted as number).toBeGreaterThan(0.25);
    expect(chalkFill('#8fc7f5')).toBe('#8fc7f5');
  });

  it('picks readable ink for a table header background', () => {
    expect(contrastInk('#ffffff')).not.toBe(CHALK_INK); // light bg → dark ink
    expect(contrastInk('#000000')).toBe(CHALK_INK);
    expect(contrastInk(undefined)).toBe(CHALK_INK);
  });
});

describe('entry timing', () => {
  it('clamps every duration into 0.4–1.4s', () => {
    expect(clampBoardTime(0)).toBe(MIN_BOARD_TIME);
    expect(clampBoardTime(99)).toBe(MAX_BOARD_TIME);
    expect(clampBoardTime(Number.NaN)).toBe(MIN_BOARD_TIME);
    expect(latexDuration('')).toBeGreaterThanOrEqual(MIN_BOARD_TIME);
    expect(latexDuration('x'.repeat(10_000))).toBeLessThanOrEqual(MAX_BOARD_TIME);
    expect(lineGrowDuration(10_000, 10_000)).toBeLessThanOrEqual(MAX_BOARD_TIME);
    expect(lineGrowDuration(Number.NaN, 1)).toBe(MIN_BOARD_TIME);
  });

  it('sequential plans keep the whole reveal inside the budget', () => {
    for (const count of [1, 2, 5, 10, 50, 500]) {
      const { duration, step } = sequentialPlan(count);
      const total = duration + (Math.max(count, 1) - 1) * step;
      expect(duration).toBeGreaterThanOrEqual(MIN_BOARD_TIME);
      expect(total).toBeGreaterThanOrEqual(MIN_BOARD_TIME);
      expect(total).toBeLessThanOrEqual(MAX_BOARD_TIME);
      expect(step).toBeGreaterThanOrEqual(0);
    }
    expect(sequentialPlan(1).step).toBe(0);
    expect(sequentialPlan(5).step).toBeGreaterThan(sequentialPlan(20).step);
    expect(sequentialPlan(Number.NaN).step).toBe(0);
  });

  it('replay staggers elements in order with a bounded step', () => {
    const step = replayStep(4);
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThanOrEqual(0.3);
    const delays = [0, 1, 2, 3].map((i) => replayDelay(i, 4));
    expect(delays).toEqual([0, step, step * 2, step * 3]);
    // strictly increasing → visibly sequential
    for (let i = 1; i < delays.length; i += 1) expect(delays[i]).toBeGreaterThan(delays[i - 1]);
    expect(replayDelay(0, 1)).toBe(0);
    expect(replayDelay(-5, 4)).toBe(0);
    expect(replayStep(100)).toBeLessThanOrEqual(0.3);
  });

  it('builds inline animation styles per kind', () => {
    const write = enterStyle('write', 0.5, 0.25);
    expect(write.animation).toContain('bb-chalk-write');
    expect(write.animation).toContain('0.5s');
    expect(write.animation).toContain('both');
    expect(write.animationDelay).toBe('0.25s');

    const grow = enterStyle('grow', 1.9, 0); // out-of-range duration is clamped
    expect(grow.animation).toContain('1.4s');
    expect(grow.animationDelay).toBe('0s');

    const shape = shapeEnterStyle(0.8, 0.2);
    expect(shape.animation).toContain('bb-shape-draw');
    expect(shape.animation).toContain('bb-shape-fill');
    // fill fades in only after the stroke finished drawing
    expect(shape.animationDelay).toBe('0.2s, 1s');
  });
});
