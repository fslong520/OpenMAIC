/**
 * The poll contract of `GET /api/generate-blackboard/:jobId`, in the shape
 * the classroom job API already answers with (`classroomJobView`): a status
 * the client switches on, `done` for terminal states, the tokens the job
 * spent (in every state) and — once succeeded — the two download URLs plus
 * the board size.
 */
import { usageSummary } from '@/lib/usage/collector';
import { BLACKBOARD_HEIGHT, BLACKBOARD_WIDTH } from '@/lib/server/blackboard-generation/prompt';
import type { BlackboardJob } from './store';

/** Minimum gap between polls; a client may wait longer. */
export const BLACKBOARD_JOB_POLL_INTERVAL_MS = 2000;

export function blackboardJobView(job: BlackboardJob, origin: string) {
  const done = job.status === 'succeeded' || job.status === 'failed';
  const base = `${origin}/api/generate-blackboard/${job.id}`;
  return {
    jobId: job.id,
    status: job.status,
    done,
    pollUrl: base,
    pollIntervalMs: BLACKBOARD_JOB_POLL_INTERVAL_MS,
    // Reported in every state: a failed job's attempts still cost tokens and
    // `failBlackboardJob` stores them, so hiding usage until success would
    // make the one answer a client cannot re-ask for the one it never sees.
    usage: usageSummary(job.usage),
    ...(job.status === 'succeeded'
      ? {
          result: {
            htmlUrl: `${base}/html`,
            svgUrl: `${base}/svg`,
            width: BLACKBOARD_WIDTH,
            height: BLACKBOARD_HEIGHT,
          },
        }
      : {}),
    ...(job.errorCode
      ? {
          error: {
            code: job.errorCode,
            message: job.errorMessage ?? 'Blackboard generation failed',
          },
        }
      : {}),
    createdAt: job.createdAt.toISOString(),
    ...(job.startedAt ? { startedAt: job.startedAt.toISOString() } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt.toISOString() } : {}),
  };
}
