/**
 * Shared LLM token usage collection.
 *
 * Every server-side LLM call funnels through `callLLM` / `streamLLM`, which
 * feed the meter active on their async context (see `feedActiveMeter`). A run
 * wraps its execution in `withUsageMeter` and stores what the meter collected
 * as an ABSOLUTE cumulative total — never a delta — so a run that is executed
 * again (a paused run resumed, a takeover after a lost lease) keeps adding to
 * what its row already holds.
 *
 * The meter is deliberately not a global: outside a `withUsageMeter` scope
 * `feedActiveMeter` is a no-op, so the ordinary usage log
 * (`lib/server/usage-storage`) is unaffected and nothing is counted twice.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NormalizedUsage } from '@/lib/usage/normalize';

export interface UsageMeter {
  /** Add one call's normalized usage to the running total. */
  add(usage: NormalizedUsage | null | undefined): void;
  /** The total collected so far. A fresh object per call: mutating it cannot touch the meter. */
  snapshot(): NormalizedUsage;
}

function num(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** An all-zero usage record. */
export function emptyUsage(): NormalizedUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
  };
}

/** Component-wise sum; a missing side counts as zero. Never NaN. */
export function addUsage(
  left: NormalizedUsage | null | undefined,
  right: NormalizedUsage | null | undefined,
): NormalizedUsage {
  return {
    inputTokens: num(left?.inputTokens) + num(right?.inputTokens),
    outputTokens: num(left?.outputTokens) + num(right?.outputTokens),
    cacheReadTokens: num(left?.cacheReadTokens) + num(right?.cacheReadTokens),
    cacheCreationTokens: num(left?.cacheCreationTokens) + num(right?.cacheCreationTokens),
    reasoningTokens: num(left?.reasoningTokens) + num(right?.reasoningTokens),
  };
}

const activeMeter = new AsyncLocalStorage<UsageMeter>();

/**
 * What one run's usage is reported as: the four billable classes plus
 * reasoning, and the headline total the two usage APIs return.
 * `totalTokens` counts input + output only — cache and reasoning tokens are
 * already inside those two classes, adding them again would double-count.
 */
export function usageSummary(usage: NormalizedUsage | null | undefined): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
} {
  const u = usage ?? emptyUsage();
  return {
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    cacheReadTokens: num(u.cacheReadTokens),
    cacheCreationTokens: num(u.cacheCreationTokens),
    reasoningTokens: num(u.reasoningTokens),
    totalTokens: num(u.inputTokens) + num(u.outputTokens),
  };
}

/**
 * Run `work` with a fresh meter active on its async context (and every
 * promise it awaits or spawns). Nested scopes collect into the innermost
 * meter only, so an inner run never double-counts into an outer one.
 */
export async function withUsageMeter<T>(work: (meter: UsageMeter) => Promise<T>): Promise<T> {
  const total = emptyUsage();
  const meter: UsageMeter = {
    add(usage) {
      if (!usage) return;
      total.inputTokens += num(usage.inputTokens);
      total.outputTokens += num(usage.outputTokens);
      total.cacheReadTokens += num(usage.cacheReadTokens);
      total.cacheCreationTokens += num(usage.cacheCreationTokens);
      total.reasoningTokens += num(usage.reasoningTokens);
    },
    snapshot: () => ({ ...total }),
  };
  return activeMeter.run(meter, () => work(meter));
}

/**
 * Feed the meter active on this async context. No-op outside a meter and for
 * an absent usage record: usage without a meter is already handled by the
 * global usage log alone.
 */
export function feedActiveMeter(usage: NormalizedUsage | null | undefined): void {
  if (!usage) return;
  activeMeter.getStore()?.add(usage);
}
