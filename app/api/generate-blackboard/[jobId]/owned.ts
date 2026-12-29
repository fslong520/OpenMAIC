/**
 * Shared reads for the two downloads: the job must be the requester's own
 * and already succeeded. A foreign id and an unknown id answer the same 404,
 * so the endpoint cannot be used to probe which jobs exist.
 */
import type { NextRequest } from 'next/server';

import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { readBlackboardJob, type BlackboardJob } from '@/lib/server/blackboard-jobs/store';

export const BLACKBOARD_JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Run an owner-scoped read of one job. `handle` receives the job only when
 * it exists, belongs to the requester and (when `succeededOnly`) is ready to
 * download; every other case is answered here.
 */
export async function withOwnedBlackboardJob(
  req: NextRequest,
  jobId: string,
  options: { succeededOnly: boolean },
  handle: (job: BlackboardJob, responseHeaders: Headers) => Promise<Response>,
): Promise<Response> {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    const notFound = () =>
      ownerApiError('INVALID_REQUEST', 404, 'Blackboard generation job not found', responseHeaders);
    if (!BLACKBOARD_JOB_ID_RE.test(jobId)) return notFound();

    let job: BlackboardJob | null;
    try {
      job = await readBlackboardJob(jobId, ownerId);
    } catch {
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to retrieve blackboard generation job',
        responseHeaders,
      );
    }
    if (!job) return notFound();
    if (options.succeededOnly && job.status !== 'succeeded') {
      return ownerApiError(
        'INVALID_REQUEST',
        409,
        'Blackboard generation job has not succeeded yet',
        responseHeaders,
      );
    }
    return handle(job, responseHeaders);
  });
}
