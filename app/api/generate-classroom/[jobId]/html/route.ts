/**
 *   GET /api/generate-classroom/:jobId/html
 *     Build (and briefly cache) the standalone-HTML download of a succeeded
 *     classroom job: the same page the editor's HTML export produces, built
 *     on the server for the owner that created the job. `?narration=0` builds
 *     the light page without embedded narration/media; the default URL carries
 *     no query and embeds them. Only the owner that created the job may
 *     download it — for anyone else it is the same 404 as an unknown id.
 */
import { type NextRequest, NextResponse } from 'next/server';

import { apiError } from '@/lib/server/api-response';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import {
  exportClassroomHtml,
  getCachedClassroomHtmlExport,
  type ClassroomHtmlExportOutcome,
} from '@/lib/server/classroom-html-export';
import { isRunId, readGenerationRunWithMedia } from '@/lib/server/generation/run/store';
import { ownerApiError, withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { createLogger } from '@/lib/logger';

const log = createLogger('Classroom HTML API');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Status each export failure answers with; `export_failed` stays a 500. */
const FAILURE_STATUS: Record<Exclude<ClassroomHtmlExportOutcome, { ok: true }>['reason'], number> =
  {
    course_not_found: 404,
    too_large: 413,
    unsupported: 422,
    export_failed: 500,
  };

function failureBody(reason: string): string {
  switch (reason) {
    case 'course_not_found':
      return 'Classroom course not found';
    case 'too_large':
      return 'Classroom HTML export exceeds the size limit';
    case 'unsupported':
      return 'Classroom HTML export is not supported for this course';
    default:
      return 'Failed to build the classroom HTML export';
  }
}

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params;
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) {
    return apiError('INVALID_REQUEST', 400, 'Invalid classroom generation job id');
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const read = isRunId(jobId) ? await readGenerationRunWithMedia(jobId, ownerId) : null;
      if (!read) {
        return ownerApiError(
          'INVALID_REQUEST',
          404,
          'Classroom generation job not found',
          responseHeaders,
        );
      }
      const stageId = read.run.stageId;
      if (read.run.state !== 'completed' || !stageId) {
        return ownerApiError(
          'INVALID_REQUEST',
          409,
          'Classroom generation job has not succeeded',
          responseHeaders,
        );
      }

      const includeNarration = req.nextUrl.searchParams.get('narration') !== '0';
      const origin = buildRequestOrigin(req);
      // Origin joins the key: the page embeds PBL/classroom links built from
      // it, so one origin's page must not be reused for another's.
      const cacheKey = `${ownerId}:${stageId}:${includeNarration ? 'full' : 'light'}:${origin}`;
      const outcome = await getCachedClassroomHtmlExport(cacheKey, () =>
        exportClassroomHtml({ ownerId, stageId, origin, includeNarration }),
      );

      if (!outcome.ok) {
        log.error(
          `Classroom HTML export failed [jobId=${jobId} reason=${outcome.reason}]: ${outcome.message}`,
        );
        return ownerApiError(
          outcome.reason === 'export_failed' ? 'INTERNAL_ERROR' : 'INVALID_REQUEST',
          FAILURE_STATUS[outcome.reason],
          failureBody(outcome.reason),
          responseHeaders,
        );
      }

      const response = new NextResponse(outcome.html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition': `attachment; filename="classroom-${stageId}.html"`,
          'content-length': String(outcome.byteSize),
          'cache-control': 'private, no-store',
        },
      });
      return withOwnerResponseHeaders(response, responseHeaders);
    } catch (error) {
      log.error(`Classroom HTML export request failed [jobId=${jobId}]:`, error);
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to build the classroom HTML export',
        responseHeaders,
      );
    }
  });
}
