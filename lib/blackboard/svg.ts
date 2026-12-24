/**
 * Whole-board animated SVG support for `bb_write_svg`.
 *
 * Security model: the SVG is NEVER injected into the DOM (no innerHTML,
 * no dangerouslySetInnerHTML). The dialog renders it through an `<img>`
 * data URL, and this validator runs twice — in the client builder before
 * dispatch and in the API gate before persistence — so only a scriptless,
 * event-free, self-contained document ever reaches storage. SMIL
 * animation and inline `<style>` keyframes are allowed on purpose: they
 * are the animation channel and carry no execution power inside `<img>`.
 */

import { SaxesParser } from 'saxes';

/** Hard cap on the raw SVG text (also stated in the tool description). */
export const SVG_MAX_LENGTH = 30000;

/** The only image src format the blackboard accepts for animated demos. */
export const SVG_DATA_URL_PREFIX = 'data:image/svg+xml;charset=utf-8,';

const SVG_NS = 'http://www.w3.org/2000/svg';

const FORBIDDEN_TAGS = ['script', 'foreignObject', 'iframe', 'image', 'object', 'embed'];

/**
 * Validate a whole-board SVG document. Returns an actionable error string
 * (the model can retry with it) or null when the document may be stored
 * and rendered.
 */
export function validateSvgDocument(svg: unknown): string | null {
  if (typeof svg !== 'string') return 'svg must be a string.';
  const doc = svg.trim();
  if (doc.length === 0) return 'svg must not be empty.';
  if (doc.length > SVG_MAX_LENGTH)
    return `svg must be at most ${SVG_MAX_LENGTH} characters (got ${doc.length}).`;
  if (!doc.startsWith('<svg')) return 'svg must start with the root <svg ...> element.';
  if (!doc.endsWith('</svg>')) return 'svg must end with </svg>.';

  const rootEnd = doc.indexOf('>');
  if (rootEnd < 0) return 'svg root element is not closed.';
  const rootTag = doc.slice(0, rootEnd + 1);

  if (!new RegExp(`viewBox\\s*=\\s*["']0 0 1000 563["']`).test(rootTag))
    return 'root <svg> must have viewBox="0 0 1000 563".';
  if (!new RegExp(`\\bwidth\\s*=\\s*["']1000["']`).test(rootTag))
    return 'root <svg> must have width="1000".';
  if (!new RegExp(`\\bheight\\s*=\\s*["']563["']`).test(rootTag))
    return 'root <svg> must have height="563".';
  // <img> rendering requires the namespace to be present on the root.
  if (!rootTag.includes(`xmlns="${SVG_NS}"`) && !rootTag.includes(`xmlns='${SVG_NS}'`))
    return `root <svg> must declare xmlns="${SVG_NS}".`;

  const lower = doc.toLowerCase();
  for (const tag of FORBIDDEN_TAGS) {
    if (lower.includes(`<${tag.toLowerCase()}`)) return `<${tag}> is not allowed in board SVG.`;
  }
  // Any inline event handler attribute (onload=, onclick=, …).
  if (/\son[a-z]+\s*=/i.test(doc)) return 'event handler attributes (on*=) are not allowed.';
  if (/javascript:/i.test(doc) || /vbscript:/i.test(doc))
    return 'javascript:/vbscript: URLs are not allowed.';
  if (/@import/i.test(doc)) return '@import is not allowed.';
  // External references: every http(s) URL must be the SVG namespace itself
  // (declared on xmlns); any other remote URL is rejected.
  const urls = doc.match(/https?:\/\/[^\s"'<>)]+/gi) ?? [];
  for (const url of urls) {
    if (url !== SVG_NS && url !== `${SVG_NS}/`)
      return `external URL not allowed: ${url.slice(0, 80)}`;
  }
  // url(...) references must stay internal (#fragment); href="#id" is fine.
  if (/url\(\s*['"]?(?!#)/i.test(doc)) return 'only internal url(#id) references are allowed.';

  // Well-formedness: the string checks above cannot see a mismatched or
  // unclosed tag, and browsers render such a document as a broken <img>
  // after storage. Parse with a real XML parser; the first error is
  // reported as line:col + reason and never echoes the document body.
  try {
    const parser = new SaxesParser({ xmlns: true });
    let firstError: string | null = null;
    parser.on('error', (error: unknown) => {
      if (firstError === null) {
        const message = error instanceof Error ? error.message : String(error);
        firstError = `svg is not well-formed XML: ${message}`;
      }
    });
    parser.write(doc);
    parser.close();
    if (firstError !== null) return truncateXmlError(firstError);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return truncateXmlError(`svg is not well-formed XML: ${message}`);
  }

  return null;
}

/** Keep the model-facing error short; it must never echo the SVG body. */
function truncateXmlError(message: string): string {
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

/**
 * Data URL for `<img src>` rendering. `encodeURIComponent` keeps every
 * markup character out of the attribute-parse path, so the raw document
 * never needs an HTML escape.
 */
export function svgDataUrl(svg: string): string {
  return SVG_DATA_URL_PREFIX + encodeURIComponent(svg);
}
