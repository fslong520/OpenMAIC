/**
 *   GET /api/generate-blackboard/:jobId/svg
 *     The generated document itself, for a client that wants to render or
 *     archive it: `image/svg+xml; charset=utf-8`, attachment disposition,
 *     `nosniff` and a restrictive CSP. The stored document is re-validated
 *     on the way out with the same `validateSvgDocument` that admitted it,
 *     so a row tampered with in the database is never served. Owner scoped:
 *     a foreign or unknown id is the same 404, an unfinished job a 409.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import { validateSvgDocument } from '@/lib/blackboard/svg';
import { withOwnedBlackboardJob } from '../owned';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params;
  return withOwnedBlackboardJob(req, jobId, { succeededOnly: true }, (job, responseHeaders) => {
    const svg = job.svg ?? '';
    const invalid = validateSvgDocument(svg);
    if (invalid) {
      return Promise.resolve(
        ownerApiError(
          'GENERATION_FAILED',
          500,
          'The stored blackboard document is not servable',
          responseHeaders,
        ),
      );
    }
    const response = new NextResponse(svg, {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="blackboard-${job.id}.svg"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    });
    for (const [key, value] of responseHeaders) response.headers.append(key, value);
    return Promise.resolve(response);
  });
}
