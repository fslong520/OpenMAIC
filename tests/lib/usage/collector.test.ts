import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';

const usageMock = vi.hoisted(() => ({ recordUsage: vi.fn(async () => undefined) }));
vi.mock('@/lib/server/usage-storage', () => usageMock);

import {
  addUsage,
  emptyUsage,
  feedActiveMeter,
  usageSummary,
  withUsageMeter,
} from '@/lib/usage/collector';
import { streamLLM } from '@/lib/ai/llm';
import type { NormalizedUsage } from '@/lib/usage/normalize';

// The mock model hands the SDK its INTERNAL usage shape (per-class totals);
// `asLanguageModelUsage` turns it into the LanguageModelUsage normalizeUsage reads.
const rawUsage = {
  inputTokens: { total: 12, noCache: 7, cacheRead: 3, cacheWrite: 2 },
  outputTokens: { total: 7, text: 7, reasoning: 4 },
};

function textModel(text: string) {
  return new MockLanguageModelV3({
    provider: 'mock',
    modelId: 'mock-model',
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: text },
          { type: 'text-end', id: '1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: rawUsage },
        ],
      }),
    }),
  });
}

async function drain(model: unknown): Promise<string> {
  const result = streamLLM({ model, prompt: 'hi', maxRetries: 0 } as never, 'test-collector');
  let text = '';
  for await (const part of result.fullStream) {
    if (part.type === 'text-delta') text += part.text;
    if (part.type === 'error') throw part.error;
  }
  return text;
}

describe('usage collector', () => {
  beforeEach(() => {
    usageMock.recordUsage.mockClear();
  });

  it('accumulates across async boundaries and hands out a copy from snapshot', async () => {
    const seen = await withUsageMeter(async (meter) => {
      meter.add({
        inputTokens: 3,
        outputTokens: 2,
        cacheReadTokens: 1,
        cacheCreationTokens: 4,
        reasoningTokens: 5,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Fed from a continuation: AsyncLocalStorage must still see the meter.
      feedActiveMeter({
        inputTokens: 7,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
      });
      const copy = meter.snapshot();
      copy.inputTokens = 999;
      copy.outputTokens = 999;
      return meter.snapshot();
    });

    expect(seen).toEqual({
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 1,
      cacheCreationTokens: 4,
      reasoningTokens: 5,
    });
  });

  it('is a no-op outside a meter and for an absent usage record', async () => {
    expect(() =>
      feedActiveMeter({
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
      }),
    ).not.toThrow();
    const snapshot = await withUsageMeter(async (meter) => {
      feedActiveMeter(null);
      feedActiveMeter(undefined);
      return meter.snapshot();
    });
    expect(snapshot).toEqual(emptyUsage());
  });

  it('reports totalTokens as input + output only, and zeros for no usage', () => {
    expect(usageSummary(null)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    });
    const summary = usageSummary({
      inputTokens: 12,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
      reasoningTokens: 4,
    });
    expect(summary.totalTokens).toBe(19);
    expect(summary.cacheReadTokens).toBe(3);
    expect(summary.reasoningTokens).toBe(4);
    // NaN/Infinity never reaches a summary.
    expect(
      usageSummary({
        inputTokens: Number.NaN,
        outputTokens: Number.POSITIVE_INFINITY,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
      }).totalTokens,
    ).toBe(0);
  });

  it('adds a resumed run’s carried total to what the new execution collects', () => {
    // A run executed again starts from what its row already holds: the
    // engine stores `addUsage(carried, meter.snapshot())`, never the delta.
    const carried = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheCreationTokens: 5,
      reasoningTokens: 8,
    };
    const fresh = {
      inputTokens: 12,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
      reasoningTokens: 4,
    };
    expect(addUsage(carried, fresh)).toEqual({
      inputTokens: 112,
      outputTokens: 57,
      cacheReadTokens: 13,
      cacheCreationTokens: 7,
      reasoningTokens: 12,
    });
    expect(addUsage(null, null)).toEqual(emptyUsage());
  });

  it('feeds the active meter before the call returns, not after the storage write', async () => {
    // The ordering that matters: the generation run engine commits and
    // releases its lease right after a step's LLM call, so the meter must
    // hold that call's usage by the time recordUsageSafe returns. streamLLM
    // invokes the caller's onFinish immediately after recordUsageSafe in the
    // same tick — a snapshot taken there is zero if the feed were deferred
    // behind an await (the bug this test pins).
    const model = textModel('hi');
    let snapshotInOnFinish: NormalizedUsage | undefined;
    await withUsageMeter(async (meter) => {
      const result = streamLLM(
        {
          model,
          prompt: 'hi',
          maxRetries: 0,
          onFinish: () => {
            snapshotInOnFinish = meter.snapshot();
          },
        } as never,
        'test-collector',
      );
      for await (const part of result.fullStream) {
        if (part.type === 'error') throw part.error;
      }
      // The AI SDK fires onFinish after the stream's last chunk reaches the
      // consumer, so the feed lands one tick later — never behind the
      // fs-backed storage write, which is what the snapshot above pins.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(meter.snapshot()).toEqual({
        inputTokens: 12,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
        reasoningTokens: 4,
      });
    });
    await vi.waitFor(() => expect(snapshotInOnFinish).toBeDefined());
    expect(snapshotInOnFinish).toEqual({
      inputTokens: 12,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
      reasoningTokens: 4,
    });
    // The global usage log still records the same single call: feeding the
    // meter did not add or drop an accounting entry.
    await vi.waitFor(() => expect(usageMock.recordUsage).toHaveBeenCalledTimes(1));
  });

  it('leaves the meter untouched when the same stream runs outside a scope', async () => {
    usageMock.recordUsage.mockClear();
    expect(await drain(textModel('hi'))).toBe('hi');
    await vi.waitFor(() => expect(usageMock.recordUsage).toHaveBeenCalledTimes(1));
    // Nothing to assert about a meter that does not exist: feeding outside a
    // scope must not throw, which is the whole point of the guard above.
    expect(() => feedActiveMeter(null)).not.toThrow();
  });
});
