/**
 * The token usage shape a blackboard job reports.
 *
 * Collection itself is the shared collector's (`lib/usage/collector.ts`):
 * `callLLM` feeds the meter active on the job's async context, the job wraps
 * its attempts in `withUsageMeter`, and the summary read back is this type.
 * This module only names that shape for the store and the poll view — it
 * collects nothing of its own, so no usage is counted twice.
 */
import { usageSummary } from '@/lib/usage/collector';

export type TokenUsageSummary = ReturnType<typeof usageSummary>;

/** What a job that consumed nothing (or failed before its first call) reports. */
export const EMPTY_TOKEN_USAGE: TokenUsageSummary = usageSummary(null);
