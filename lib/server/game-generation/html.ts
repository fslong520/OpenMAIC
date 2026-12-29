/**
 * The download page behind `GET /api/generate-game/:id/html`.
 *
 * The stored document is the generator's own complete single-file HTML page
 * (the `game-content` prompt demands a self-contained document), so this
 * module only re-checks what the route serves: a document whose inline
 * JavaScript is missing, unbalanced or has no `</html>` was not produced by
 * that pipeline and must not be handed to a client as a download.
 */

/**
 * The document the generator produced and the store kept. Anything else — a
 * truncated row, a page with no scripts at all, a document that was cut off
 * before its closing tag — is not the playable game the job succeeded on.
 */
export function isServableGameHtml(html: string | null | undefined): boolean {
  if (!html) return false;
  const lower = html.toLowerCase();
  if (!lower.includes('<!doctype html')) return false;
  if (!lower.includes('</html>')) return false;
  // A game is driven by its own inline script; a page with none was not
  // produced by the widget generator.
  if (!lower.includes('<script')) return false;
  return balancedScriptTags(html);
}

/** Every `<script` opened is closed before the document ends. */
function balancedScriptTags(html: string): boolean {
  const scriptOpen = html.match(/<script\b/gi)?.length ?? 0;
  const scriptClose = html.match(/<\/script\s*>/gi)?.length ?? 0;
  return scriptOpen === scriptClose;
}

/** The headers of one served game download, built from the shared CSP. */
export function gameDownloadHeaders(jobId: string, csp: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Disposition': `attachment; filename="game-${jobId}.html"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': csp,
  };
}
