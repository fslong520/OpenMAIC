/**
 * Recovery for Legacy Pi child turns where the model emits a tool call as
 * plain text instead of the JSON action array. The stream stays incremental:
 * only a complete outer tool-call block is parsed, and only the two blackboard
 * actions whose parameters are plain strings are recovered. Other function
 * names are stripped without execution; incomplete blocks are never guessed.
 *
 * Marker strings are built from character codes so this source file does not
 * itself look like a sequence of raw tool calls to the model/provider layers.
 */

export type RawToolCallWarningReason =
  | 'raw_tool_call_incomplete'
  | 'raw_tool_call_unsupported'
  | 'raw_tool_call_invalid';

export interface RawToolCallWarning {
  actionName?: string;
  reason: RawToolCallWarningReason;
  message: string;
}

export type RawToolCallSegment =
  | { type: 'text'; text: string }
  | { type: 'action'; actionName: string; params: Record<string, unknown> };

export interface RawToolCallExtraction {
  segments: RawToolCallSegment[];
  warnings: RawToolCallWarning[];
  sawToolCall: boolean;
}

export interface RawToolCallExtractor {
  push(delta: string): RawToolCallExtraction;
  flush(): RawToolCallExtraction;
}

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const TOOL_CALL_OPEN = `${LT}tool_call${GT}`;
const TOOL_CALL_CLOSE = `${LT}/tool_call${GT}`;
const FUNCTION_OPEN = `${LT}function=`;
const FUNCTION_CLOSE = `${LT}/function${GT}`;
const PARAMETER_OPEN = `${LT}parameter=`;
const PARAMETER_CLOSE = `${LT}/parameter${GT}`;

const ALLOWED_PARAM_NAMES = new Map<string, readonly string[]>([
  ['bb_clear', []],
  ['bb_write_svg', ['svg']],
]);
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

interface ParsedRawAction {
  actionName: string;
  params: Record<string, unknown>;
}

function longestPrefixSuffixLength(value: string, token: string): number {
  const max = Math.min(value.length, token.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (value.endsWith(token.slice(0, length))) return length;
  }
  return 0;
}

function parseParameters(
  body: string,
  allowedKeys: readonly string[],
): { ok: true; params: Record<string, unknown> } | { ok: false; incomplete: boolean } {
  const params = Object.create(null) as Record<string, unknown>;
  const firstOpen = body.indexOf(PARAMETER_OPEN);
  if (firstOpen === -1) {
    if (allowedKeys.length === 0 && body.trim().length === 0) {
      return { ok: true, params };
    }
    return { ok: false, incomplete: false };
  }
  if (body.slice(0, firstOpen).trim().length > 0) {
    return { ok: false, incomplete: false };
  }

  let cursor = 0;
  while (true) {
    const parameterOpen = body.indexOf(PARAMETER_OPEN, cursor);
    if (parameterOpen === -1) break;
    const keyStart = parameterOpen + PARAMETER_OPEN.length;
    const keyEnd = body.indexOf(GT, keyStart);
    if (keyEnd === -1) return { ok: false, incomplete: true };

    const key = body.slice(keyStart, keyEnd).trim();
    if (!IDENTIFIER_RE.test(key) || !allowedKeys.includes(key)) {
      return { ok: false, incomplete: false };
    }

    const nextOpen = body.indexOf(PARAMETER_OPEN, keyEnd + 1);
    const valueEnd = nextOpen === -1 ? body.length : nextOpen;
    let value = body.slice(keyEnd + 1, valueEnd);
    const trimmedTail = value.replace(/\s+$/, '');
    if (trimmedTail.endsWith(PARAMETER_CLOSE)) {
      value = trimmedTail.slice(0, -PARAMETER_CLOSE.length);
    }
    value = value.trim();
    if (value.length === 0) return { ok: false, incomplete: false };
    params[key] = value;
    cursor = valueEnd;
  }

  return { ok: true, params };
}

function parseToolCallBlock(content: string): {
  actions: ParsedRawAction[];
  warnings: RawToolCallWarning[];
} {
  const actions: ParsedRawAction[] = [];
  const warnings: RawToolCallWarning[] = [];
  let cursor = 0;
  let foundFunction = false;

  while (cursor < content.length) {
    const functionOpen = content.indexOf(FUNCTION_OPEN, cursor);
    if (functionOpen === -1) break;
    foundFunction = true;

    const nameStart = functionOpen + FUNCTION_OPEN.length;
    const nameEnd = content.indexOf(GT, nameStart);
    if (nameEnd === -1) {
      warnings.push({
        reason: 'raw_tool_call_incomplete',
        message: 'A raw tool call function header was incomplete and skipped.',
      });
      break;
    }

    const actionName = content.slice(nameStart, nameEnd).trim();
    const functionClose = content.indexOf(FUNCTION_CLOSE, nameEnd + 1);
    const safeName = IDENTIFIER_RE.test(actionName) ? actionName : undefined;
    if (functionClose === -1) {
      warnings.push({
        reason: 'raw_tool_call_incomplete',
        ...(safeName ? { actionName: safeName } : {}),
        message: 'A raw tool call function body was incomplete and skipped.',
      });
      break;
    }
    const nextCursor = functionClose + FUNCTION_CLOSE.length;

    if (!safeName) {
      warnings.push({
        reason: 'raw_tool_call_invalid',
        message: 'A raw tool call had an invalid function name and was skipped.',
      });
      cursor = nextCursor;
      continue;
    }

    const allowedKeys = ALLOWED_PARAM_NAMES.get(safeName);
    if (!allowedKeys) {
      warnings.push({
        actionName: safeName,
        reason: 'raw_tool_call_unsupported',
        message: `Raw tool call "${safeName}" is not recovered by the blackboard fallback and was skipped.`,
      });
      cursor = nextCursor;
      continue;
    }

    const body = content.slice(nameEnd + 1, functionClose);
    const parsed = parseParameters(body, allowedKeys);
    if (!parsed.ok) {
      warnings.push({
        actionName: safeName,
        reason: parsed.incomplete ? 'raw_tool_call_incomplete' : 'raw_tool_call_invalid',
        message: `Raw tool call "${safeName}" had incomplete or invalid parameters and was skipped.`,
      });
      cursor = nextCursor;
      continue;
    }

    actions.push({ actionName: safeName, params: parsed.params });
    cursor = nextCursor;
  }

  if (!foundFunction) {
    warnings.push({
      reason: 'raw_tool_call_invalid',
      message: 'A raw tool call block had no function call and was skipped.',
    });
  }

  return { actions, warnings };
}

/**
 * Stateful extractor for a single Legacy child turn. `push` may return text
 * before a complete block, actions parsed from completed blocks, and warnings;
 * `flush` decides the fate of any unfinished tail. It never invokes tools.
 */
export function createRawToolCallExtractor(): RawToolCallExtractor {
  let buffer = '';
  let sawToolCall = false;

  const drain = (delta: string, final: boolean): RawToolCallExtraction => {
    buffer += delta;
    const segments: RawToolCallSegment[] = [];
    const warnings: RawToolCallWarning[] = [];
    let text = '';
    const flushText = () => {
      if (!text) return;
      segments.push({ type: 'text', text });
      text = '';
    };

    for (;;) {
      const openAt = buffer.indexOf(TOOL_CALL_OPEN);
      if (openAt === -1) {
        if (final) {
          if (buffer.length >= 2 && TOOL_CALL_OPEN.startsWith(buffer)) {
            sawToolCall = true;
            warnings.push({
              reason: 'raw_tool_call_incomplete',
              message: 'An incomplete raw tool call marker was skipped.',
            });
          } else {
            text += buffer;
          }
          buffer = '';
        } else {
          const held = longestPrefixSuffixLength(buffer, TOOL_CALL_OPEN);
          if (held > 0) {
            text += buffer.slice(0, buffer.length - held);
            buffer = buffer.slice(buffer.length - held);
          } else {
            text += buffer;
            buffer = '';
          }
        }
        break;
      }

      if (openAt > 0) {
        text += buffer.slice(0, openAt);
        buffer = buffer.slice(openAt);
      }
      flushText();
      sawToolCall = true;

      const closeAt = buffer.indexOf(TOOL_CALL_CLOSE, TOOL_CALL_OPEN.length);
      if (closeAt === -1) {
        if (final) {
          warnings.push({
            reason: 'raw_tool_call_incomplete',
            message: 'An incomplete raw tool call block was skipped.',
          });
          buffer = '';
        }
        break;
      }

      const content = buffer.slice(TOOL_CALL_OPEN.length, closeAt);
      buffer = buffer.slice(closeAt + TOOL_CALL_CLOSE.length);
      const parsed = parseToolCallBlock(content);
      warnings.push(...parsed.warnings);
      for (const action of parsed.actions) {
        segments.push({
          type: 'action',
          actionName: action.actionName,
          params: action.params,
        });
      }
    }

    flushText();
    return { segments, warnings, sawToolCall };
  };

  return {
    push(delta: string) {
      return drain(delta, false);
    },
    flush() {
      return drain('', true);
    },
  };
}
