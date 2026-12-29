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
/** saxes reports `local` lower-cased, so match on lower-cased names too. */
const FORBIDDEN_TAG_NAMES = new Set(FORBIDDEN_TAGS.map((tag) => tag.toLowerCase()));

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

  // Well-formedness AND the semantic gates the raw string checks cannot
  // reach. A prefixed element (`<s:script …>`), an entity-encoded URL
  // (`&#106;avascript:`) or a namespace-foreign tag all pass the substring
  // tests above, and this document is served back as a file the client may
  // open locally. So the parse below re-checks by namespace/local name and
  // by DECODED attribute value; the first error is a bounded reason that
  // never echoes the document body.
  try {
    const parser = new SaxesParser({ xmlns: true });
    let firstError: string | null = null;
    let styleDepth = 0;
    let styleText = '';
    const fail = (message: string) => {
      if (firstError === null) firstError = message;
    };
    parser.on('error', (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      fail(`svg is not well-formed XML: ${message}`);
    });
    parser.on('opentag', (tag) => {
      if (firstError !== null) return;
      const local = (tag.local ?? tag.name.split(':').pop() ?? tag.name).toLowerCase();
      // Any prefix, any namespace: `<s:script>` and `<s:foreignObject>` are
      // still the tag they name.
      if (FORBIDDEN_TAG_NAMES.has(local)) {
        fail(`<${local}> is not allowed in board SVG (any prefix or namespace).`);
        return;
      }
      // Only the SVG namespace (or an unqualified name) may appear; foreign
      // namespaces are where HTML smuggling lives.
      if (tag.uri && tag.uri !== SVG_NS) {
        fail(`element <${tag.name}> is outside the SVG namespace.`);
        return;
      }
      const attributes = tag.attributes as unknown as Record<
        string,
        { local?: string; prefix?: string; value: string }
      >;
      for (const attribute of Object.values(attributes)) {
        const name = (attribute.local ?? '').toLowerCase();
        const value = attribute.value;
        if (/^on[a-z]+$/.test(name)) {
          fail('event handler attributes (on*=) are not allowed.');
          return;
        }
        // Decoded: `&#106;avascript:` arrives here as `javascript:`.
        if (/javascript:|vbscript:/i.test(value)) {
          fail('javascript:/vbscript: URLs are not allowed.');
          return;
        }
        if ((name === 'href' || name === 'src') && !value.trim().startsWith('#')) {
          fail(`${name} must be a local #fragment reference; external URLs are not allowed.`);
          return;
        }
        // `xml:base` re-bases every relative reference in the subtree, which
        // would turn a `#fragment` into an absolute URL after validation.
        if (
          name === 'base' &&
          attribute.prefix === 'xml' &&
          value.trim() !== '' &&
          !value.trim().startsWith('#')
        ) {
          fail('xml:base must be empty or a local #fragment reference.');
          return;
        }
        if (name === 'style') {
          // Same policy as a style element: CSS escapes are decoded first, so
          // `u\72l(//evil…)` is the `url(//evil…)` the raw check cannot see.
          const styleError = styleReferenceError(decodeCssEscapes(value));
          if (styleError) {
            fail(styleError);
            return;
          }
        }
      }
      // A `<style>` ELEMENT is text, not an attribute: its CSS reaches the
      // renderer verbatim, so it gets the same policy as a style attribute,
      // after CSS escapes are decoded (`@\69mport` is `@import`).
      if (local === 'style') {
        styleDepth += 1;
        styleText = '';
      }
    });
    parser.on('closetag', (tag) => {
      if (firstError !== null) return;
      const local = (tag.local ?? tag.name.split(':').pop() ?? tag.name).toLowerCase();
      if (local !== 'style' || styleDepth === 0) return;
      styleDepth = 0;
      const styleError = styleReferenceError(decodeCssEscapes(styleText));
      styleText = '';
      if (styleError) fail(`style element: ${styleError}`);
    });
    parser.on('text', (text) => {
      if (firstError === null && styleDepth > 0) styleText += text;
    });
    parser.on('cdata', (text) => {
      if (firstError === null && styleDepth > 0) styleText += text;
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

/** Decode CSS escapes (`\69mport` → `import`, `\x` → `x`) before checking. */
function decodeCssEscapes(value: string): string {
  return value.replace(/\\([0-9a-fA-F]{1,6})[ \t\n]?|\\([^\r\n\f])/g, (_match, hex, char) => {
    if (hex === undefined) return char;
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : _match;
  });
}

/**
 * Every `url(...)` inside a `style` attribute must be `url(#id)`, and the
 * attribute may not smuggle `@import`/`expression()` — the raw-string check
 * above only sees the entity-encoded form the model wrote.
 */
function styleReferenceError(value: string): string | null {
  if (/@import|expression\s*\(/i.test(value))
    return '@import/expression() are not allowed in style.';
  const urlPattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  for (const match of value.matchAll(urlPattern)) {
    if (!match[2].trim().startsWith('#')) return 'only internal url(#id) references are allowed.';
  }
  // A `url(` the pattern did not match is unbalanced or empty: not local.
  if (value.replace(urlPattern, '').toLowerCase().includes('url('))
    return 'only internal url(#id) references are allowed.';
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
