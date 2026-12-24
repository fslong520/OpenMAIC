import { describe, expect, it } from 'vitest';
import {
  createRawToolCallExtractor,
  type RawToolCallExtraction,
  type RawToolCallSegment,
} from '@/lib/chat/pi/tools/raw-tool-calls';

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const TOOL_CALL_OPEN = `${LT}tool_call${GT}`;
const TOOL_CALL_CLOSE = `${LT}/tool_call${GT}`;

const SVG = [
  `${LT}svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"${GT}`,
  `${LT}rect x="0" y="0" width="10" height="10"${GT}${LT}/rect${GT}`,
  `${LT}/svg${GT}`,
].join('');

function functionOpen(name: string): string {
  return `${LT}function=${name}${GT}`;
}

function functionClose(): string {
  return `${LT}/function${GT}`;
}

function parameterOpen(name: string): string {
  return `${LT}parameter=${name}${GT}`;
}

function parameterClose(): string {
  return `${LT}/parameter${GT}`;
}

function clearBlock(): string {
  return `${TOOL_CALL_OPEN}${functionOpen('bb_clear')}${functionClose()}${TOOL_CALL_CLOSE}`;
}

function svgBlock(svg = SVG, closeParameter = false): string {
  const parameter = `${parameterOpen('svg')}${svg}${closeParameter ? parameterClose() : ''}`;
  return `${TOOL_CALL_OPEN}${functionOpen('bb_write_svg')}${parameter}${functionClose()}${TOOL_CALL_CLOSE}`;
}

function functionCall(name: string, body = ''): string {
  return `${functionOpen(name)}${body}${functionClose()}`;
}

function pushAll(chunks: string[]): RawToolCallExtraction {
  const extractor = createRawToolCallExtractor();
  const segments: RawToolCallSegment[] = [];
  const warnings: RawToolCallExtraction['warnings'] = [];
  let sawToolCall = false;
  for (const chunk of chunks) {
    const result = extractor.push(chunk);
    segments.push(...result.segments);
    warnings.push(...result.warnings);
    sawToolCall ||= result.sawToolCall;
  }
  const flushed = extractor.flush();
  segments.push(...flushed.segments);
  warnings.push(...flushed.warnings);
  sawToolCall ||= flushed.sawToolCall;
  return { segments, warnings, sawToolCall };
}

function textOf(segments: RawToolCallSegment[]): string {
  return segments
    .filter(
      (segment): segment is Extract<RawToolCallSegment, { type: 'text' }> =>
        segment.type === 'text',
    )
    .map((segment) => segment.text)
    .join('');
}

function actionsOf(segments: RawToolCallSegment[]) {
  return segments.filter(
    (segment): segment is Extract<RawToolCallSegment, { type: 'action' }> =>
      segment.type === 'action',
  );
}

describe('createRawToolCallExtractor', () => {
  it('parses a clear call and returns no visible text', () => {
    const result = pushAll([clearBlock()]);
    expect(result.sawToolCall).toBe(true);
    expect(textOf(result.segments)).toBe('');
    expect(actionsOf(result.segments)).toEqual([
      { type: 'action', actionName: 'bb_clear', params: expect.any(Object) },
    ]);
    expect(Object.keys(actionsOf(result.segments)[0].params)).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('parses an SVG call without a parameter close and preserves the SVG body', () => {
    const result = pushAll([svgBlock()]);
    expect(textOf(result.segments)).toBe('');
    expect(actionsOf(result.segments)).toEqual([
      { type: 'action', actionName: 'bb_write_svg', params: { svg: SVG } },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it('accepts an optional parameter close', () => {
    const result = pushAll([svgBlock(SVG, true)]);
    expect(actionsOf(result.segments)[0].params).toEqual({ svg: SVG });
  });

  it('preserves the order of text and actions across multiple blocks', () => {
    const input = `先看${clearBlock()}中间${svgBlock()}结束`;
    const result = pushAll([input]);
    expect(textOf(result.segments)).toBe('先看中间结束');
    expect(actionsOf(result.segments).map((action) => action.actionName)).toEqual([
      'bb_clear',
      'bb_write_svg',
    ]);
    expect(result.segments.map((segment) => segment.type)).toEqual([
      'text',
      'action',
      'text',
      'action',
      'text',
    ]);
  });

  it('handles a call split at every character boundary', () => {
    const input = clearBlock();
    for (let index = 1; index < input.length; index += 1) {
      const result = pushAll([input.slice(0, index), input.slice(index)]);
      expect(result.warnings).toEqual([]);
      expect(textOf(result.segments)).toBe('');
      expect(actionsOf(result.segments).map((action) => action.actionName)).toEqual(['bb_clear']);
    }
  });

  it('handles SVG payloads split across chunks', () => {
    const input = svgBlock();
    const splitPoints = [
      TOOL_CALL_OPEN.length - 1,
      TOOL_CALL_OPEN.length,
      input.indexOf(`${LT}function=`) + 5,
      input.indexOf(SVG) + 2,
      input.indexOf(SVG) + 10,
      input.lastIndexOf(functionClose()),
      input.length - TOOL_CALL_CLOSE.length,
    ];
    for (const point of splitPoints) {
      const result = pushAll([input.slice(0, point), input.slice(point)]);
      expect(result.warnings).toEqual([]);
      expect(actionsOf(result.segments)[0]?.params).toEqual({ svg: SVG });
    }
  });

  it('leaves ordinary text with less-than signs and SVG tags alone', () => {
    const plain = `1 ${LT} 2; ${LT}svg${GT}text${LT}/svg${GT} ok`;
    const result = pushAll([plain]);
    expect(textOf(result.segments)).toBe(plain);
    expect(actionsOf(result.segments)).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.sawToolCall).toBe(false);
  });

  it('emits a lone trailing less-than sign instead of holding it forever', () => {
    const result = pushAll([`value ${LT}`]);
    expect(textOf(result.segments)).toBe(`value ${LT}`);
    expect(result.warnings).toEqual([]);
  });

  it('drops an incomplete outer block at flush and never executes it', () => {
    const result = pushAll([`${TOOL_CALL_OPEN}${functionOpen('bb_clear')}${functionClose()}`]);
    expect(actionsOf(result.segments)).toEqual([]);
    expect(textOf(result.segments)).toBe('');
    expect(result.warnings.map((warning) => warning.reason)).toEqual(['raw_tool_call_incomplete']);
    expect(result.sawToolCall).toBe(true);
  });

  it('drops a truncated marker prefix at flush without turning it into speech', () => {
    const result = pushAll([`hello ${LT}tool_`]);
    expect(textOf(result.segments)).toBe('hello ');
    expect(result.warnings.map((warning) => warning.reason)).toEqual(['raw_tool_call_incomplete']);
  });

  it('rejects a complete block with no function call', () => {
    const result = pushAll([`${TOOL_CALL_OPEN}just text${TOOL_CALL_CLOSE}`]);
    expect(actionsOf(result.segments)).toEqual([]);
    expect(textOf(result.segments)).toBe('');
    expect(result.warnings.map((warning) => warning.reason)).toEqual(['raw_tool_call_invalid']);
  });

  it('rejects an empty complete block', () => {
    const result = pushAll([`${TOOL_CALL_OPEN}${TOOL_CALL_CLOSE}`]);
    expect(actionsOf(result.segments)).toEqual([]);
    expect(textOf(result.segments)).toBe('');
    expect(result.warnings.map((warning) => warning.reason)).toEqual(['raw_tool_call_invalid']);
  });

  it('rejects a function without a closing function marker', () => {
    const result = pushAll([`${TOOL_CALL_OPEN}${functionOpen('bb_clear')}${TOOL_CALL_CLOSE}`]);
    expect(actionsOf(result.segments)).toEqual([]);
    expect(result.warnings.map((warning) => warning.reason)).toEqual(['raw_tool_call_incomplete']);
  });

  it('skips unsupported functions and strips their text', () => {
    const result = pushAll([
      `${TOOL_CALL_OPEN}${functionCall('play_video', parameterOpen('elementId') + 'v1')}${TOOL_CALL_CLOSE}`,
    ]);
    expect(actionsOf(result.segments)).toEqual([]);
    expect(textOf(result.segments)).toBe('');
    expect(result.warnings).toEqual([
      expect.objectContaining({ actionName: 'play_video', reason: 'raw_tool_call_unsupported' }),
    ]);
  });

  it('parses multiple functions inside one block in order', () => {
    const result = pushAll([
      `${TOOL_CALL_OPEN}${functionCall('bb_clear')}${functionCall(
        'bb_write_svg',
        `${parameterOpen('svg')}${SVG}`,
      )}${TOOL_CALL_CLOSE}`,
    ]);
    expect(actionsOf(result.segments).map((action) => action.actionName)).toEqual([
      'bb_clear',
      'bb_write_svg',
    ]);
    expect(actionsOf(result.segments)[1].params).toEqual({ svg: SVG });
    expect(result.warnings).toEqual([]);
  });

  it('rejects unsafe or misplaced parameters without polluting prototypes', () => {
    const cases = [
      `${TOOL_CALL_OPEN}${functionCall('bb_write_svg')}${TOOL_CALL_CLOSE}`,
      `${TOOL_CALL_OPEN}${functionCall(
        'bb_write_svg',
        `${parameterOpen('svg')}${SVG}${parameterOpen('x')}1`,
      )}${TOOL_CALL_CLOSE}`,
      `${TOOL_CALL_OPEN}${functionCall('bb_clear', `${parameterOpen('svg')}${SVG}`)}${TOOL_CALL_CLOSE}`,
      `${TOOL_CALL_OPEN}${functionCall(
        'bb_write_svg',
        `${parameterOpen('__proto__')}${SVG}`,
      )}${TOOL_CALL_CLOSE}`,
    ];
    for (const input of cases) {
      const result = pushAll([input]);
      expect(actionsOf(result.segments)).toEqual([]);
      expect(textOf(result.segments)).toBe('');
      expect(result.warnings.length).toBeGreaterThan(0);
    }
    expect(Object.prototype).not.toHaveProperty('svg');
  });

  it('is safe across arbitrary chunking of text and multiple blocks', () => {
    const input = `A${LT}${clearBlock()}B${svgBlock()}C`;
    const result = pushAll(input.split(''));
    expect(textOf(result.segments)).toBe(`A${LT}BC`);
    expect(actionsOf(result.segments).map((action) => action.actionName)).toEqual([
      'bb_clear',
      'bb_write_svg',
    ]);
  });
});
