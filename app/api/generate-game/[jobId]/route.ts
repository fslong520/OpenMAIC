/**
 *   GET /api/generate-game/:jobId
 *     The queued/running/succeeded/failed job, in the contract
 *     `lib/server/game-jobs/view.ts` builds: `status`, `done`, the tokens the
 *     job spent in every state, and — once succeeded — `result.htmlUrl`
 *     (absolute). Only the owner that submitted the job may poll it; a foreign
 *     id answers the same 404 as an unknown one. `error { code, message }`
 *     appears on a failed job and never carries model output.
 */
import { type NextRequest } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import { withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import { gameJobView } from '@/lib/server/game-jobs/view';
import { withOwnedGameJob } from './owned';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params;
  return withOwnedGameJob(req, jobId, { succeededOnly: false }, (job, responseHeaders) =>
    Promise.resolve(
      withOwnerResponseHeaders(
        apiSuccess(gameJobView(job, buildRequestOrigin(req))),
        responseHeaders,
      ),
    ),
  );
}
