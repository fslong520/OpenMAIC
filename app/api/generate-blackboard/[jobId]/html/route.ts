/**
 *   GET /api/generate-blackboard/:jobId/html
 *     The self-contained download page for a succeeded job: wooden frame,
 *     dark green chalkboard, replay button, responsive — the model's SVG
 *     carried as an `<img>` data URL, never spliced into the markup. Owner
 *     scoped like the poll: a foreign or unknown id is the same 404, and a
 *     job that has not succeeded answers 409.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import { validateSvgDocument } from '@/lib/blackboard/svg';
import { renderBlackboardHtml } from '@/lib/server/blackboard-generation/html';
import { withOwnedBlackboardJob } from '../owned';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params;
  return withOwnedBlackboardJob(req, jobId, { succeededOnly: true }, (job, responseHeaders) => {
    if (!job.svg || validateSvgDocument(job.svg)) {
      // The row was written by the same validator; a row that fails it now
      // is corrupt, and serving it would hand the client a broken board.
      return Promise.resolve(
        ownerApiError(
          'GENERATION_FAILED',
          500,
          'The stored blackboard document is not servable',
          responseHeaders,
        ),
      );
    }
    const html = renderBlackboardHtml({
      jobId: job.id,
      requirement: job.requirement,
      svg: job.svg,
    });
    const response = new NextResponse(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="blackboard-${job.id}.html"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy':
          "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      },
    });
    for (const [key, value] of responseHeaders) response.headers.append(key, value);
    return Promise.resolve(response);
  });
}
