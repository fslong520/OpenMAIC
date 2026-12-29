/**
 * Pull the single board document out of a model reply.
 *
 * The model is asked for bare SVG, but it routinely wraps the document in a
 * Markdown fence or adds a sentence of narration. Anything that is not the
 * document is dropped here; the extraction never repairs or rewrites the
 * markup, so `validateSvgDocument` still sees exactly what the model wrote.
 */

/** First `<svg …>` to the last `</svg>`, or null when the reply has none. */
export function extractSvgDocument(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const start = raw.indexOf('<svg');
  if (start < 0) return null;
  const end = raw.lastIndexOf('</svg>');
  if (end < 0 || end < start) return null;
  const document = raw.slice(start, end + '</svg>'.length).trim();
  return document.length > 0 ? document : null;
}
