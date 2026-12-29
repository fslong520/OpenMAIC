/**
 * Shared reads for the poll and the download: the job must be the requester's
 * own. A foreign id and an unknown id answer the same 404, so the endpoint
 * cannot be used to probe which jobs exist; a jobId that is not a job id at
 * all (too long, wrong characters) answers 400 before any storage read.
 */
import type { NextRequest } from 'next/server';

import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { findGameJobForOwner, type GameJob } from '@/lib/server/game-jobs/store';

export const GAME_JOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * Run an owner-scoped read of one job. `handle` receives the job only when it
 * exists and belongs to the requester; every other case is answered here.
 */
export async function withOwnedGameJob(
  req: NextRequest,
  jobId: string,
  options: { succeededOnly: boolean },
  handle: (job: GameJob, responseHeaders: Headers) => Promise<Response>,
): Promise<Response> {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    if (!GAME_JOB_ID_RE.test(jobId)) {
      return ownerApiError(
        'INVALID_REQUEST',
        400,
        'Invalid game generation job id',
        responseHeaders,
      );
    }

    let job: GameJob | null;
    try {
      job = await findGameJobForOwner(jobId, ownerId);
    } catch {
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to retrieve game generation job',
        responseHeaders,
      );
    }
    if (!job) {
      return ownerApiError(
        'INVALID_REQUEST',
        404,
        'Game generation job not found',
        responseHeaders,
      );
    }
    if (options.succeededOnly && job.status !== 'succeeded') {
      return ownerApiError(
        'INVALID_REQUEST',
        409,
        'Game generation job has not succeeded yet',
        responseHeaders,
      );
    }
    return handle(job, responseHeaders);
  });
}
