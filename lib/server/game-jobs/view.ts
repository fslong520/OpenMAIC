/**
 * The poll contract of `GET /api/generate-game/:jobId`, in the shape the
 * classroom and blackboard job APIs already answer with: a status the client
 * switches on, `done` for terminal states, the tokens the job spent (in every
 * state) and — once succeeded — the absolute download URL of the page.
 */
import { usageSummary } from '@/lib/usage/collector';
import type { GameJob } from './store';

/** Minimum gap between polls; a client may wait longer. */
export const GAME_JOB_POLL_INTERVAL_MS = 2000;

export function gameJobView(job: GameJob, origin: string) {
  const done = job.status === 'succeeded' || job.status === 'failed';
  const base = `${origin}/api/generate-game/${job.id}`;
  return {
    jobId: job.id,
    status: job.status,
    done,
    pollUrl: base,
    pollIntervalMs: GAME_JOB_POLL_INTERVAL_MS,
    // Reported in every state: a failed job's attempts still cost tokens and
    // `failGameJob` stores them, so hiding usage until success would make the
    // one answer a client cannot re-ask for the one it never sees.
    usage: usageSummary(job.usage),
    ...(job.status === 'succeeded'
      ? {
          result: {
            htmlUrl: `${base}/html`,
          },
        }
      : {}),
    ...(job.errorCode
      ? {
          error: {
            code: job.errorCode,
            message: job.errorMessage ?? 'Game generation failed',
          },
        }
      : {}),
    createdAt: job.createdAt.toISOString(),
    ...(job.startedAt ? { startedAt: job.startedAt.toISOString() } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt.toISOString() } : {}),
  };
}
