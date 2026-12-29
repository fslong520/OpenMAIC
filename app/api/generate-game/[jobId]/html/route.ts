/**
 *   GET /api/generate-game/:jobId/html
 *     The self-contained download for a succeeded job: the game document the
 *     generator produced, served as one file with `attachment` disposition.
 *     The page carries inline JavaScript and the `eval` some of its libraries
 *     rely on, so the CSP is the standalone-export one
 *     (`STANDALONE_HTML_CSP`): script allowances wide enough to run it,
 *     `connect-src 'none'` so nothing it does can reach the network. Owner
 *     scoped like the poll: a foreign or unknown id is the same 404, an
 *     unfinished job a 409, a stored row that is no longer a document a 409.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import { STANDALONE_HTML_CSP } from '@/lib/export/standalone-html/assemble';
import { gameDownloadHeaders, isServableGameHtml } from '@/lib/server/game-generation/html';
import { withOwnedGameJob } from '../owned';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await context.params;
  return withOwnedGameJob(req, jobId, { succeededOnly: true }, (job, responseHeaders) => {
    if (!isServableGameHtml(job.html)) {
      // The row was written by the same generator that produced the page; a
      // row that is no longer a document is corrupt, and serving it would
      // hand the client a broken download.
      return Promise.resolve(
        ownerApiError(
          'GENERATION_FAILED',
          409,
          'The stored game document is not servable',
          responseHeaders,
        ),
      );
    }
    const response = new NextResponse(job.html, {
      status: 200,
      headers: gameDownloadHeaders(job.id, STANDALONE_HTML_CSP),
    });
    for (const [key, value] of responseHeaders) response.headers.append(key, value);
    return Promise.resolve(response);
  });
}
