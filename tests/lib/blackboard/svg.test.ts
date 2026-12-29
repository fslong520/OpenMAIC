import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SVG_MAX_LENGTH, svgDataUrl, validateSvgDocument } from '@/lib/blackboard/svg';

const VALID =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563">' +
  '<style>.beat{animation:in .4s forwards}</style>' +
  '<rect x="40" y="40" width="200" height="100" fill="#ffd166" opacity="0">' +
  '<animate attributeName="opacity" to="1" dur="0.4s" begin="0s" fill="freeze"/></rect>' +
  '<path d="M40 300 H400" stroke="#f5f2e8" stroke-dasharray="400" stroke-dashoffset="400">' +
  '<animate attributeName="stroke-dashoffset" to="0" dur="1s" begin="2s" fill="freeze"/></path>' +
  '<text x="60" y="100" font-size="36">1/4</text></svg>';

function withRoot(rootAttrs: string, body = '<rect x="0" y="0" width="10" height="10"/>') {
  return `<svg ${rootAttrs}>${body}</svg>`;
}

describe('validateSvgDocument', () => {
  it('accepts a board-sized document with SMIL, keyframes and internal refs', () => {
    expect(validateSvgDocument(VALID)).toBeNull();
    // internal url(#id) and href="#id" stay allowed
    const withRefs = VALID.replace(
      '</svg>',
      '<defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><use href="#g"/></svg>',
    );
    expect(validateSvgDocument(withRefs)).toBeNull();
  });

  it('rejects non-strings, empty and over-long documents', () => {
    expect(validateSvgDocument(undefined)).toMatch(/must be a string/);
    expect(validateSvgDocument('')).toMatch(/must not be empty/);
    const huge = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(SVG_MAX_LENGTH)}</svg>`;
    expect(huge.length).toBeGreaterThan(SVG_MAX_LENGTH);
    expect(validateSvgDocument(huge)).toMatch(/at most/);
  });

  it('requires the root contract: <svg …> start, </svg> end, viewBox/width/height/xmlns', () => {
    expect(validateSvgDocument('<div>x</div>')).toMatch(/start with the root/);
    expect(validateSvgDocument('<svg xmlns="http://www.w3.org/2000/svg">x')).toMatch(/end with/);
    expect(validateSvgDocument(withRoot('xmlns="http://www.w3.org/2000/svg"'))).toMatch(/viewBox/);
    expect(
      validateSvgDocument(withRoot('xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"')),
    ).toMatch(/viewBox="0 0 1000 563"/);
    expect(
      validateSvgDocument(withRoot('xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563"')),
    ).toMatch(/width="1000"/);
    expect(
      validateSvgDocument(
        withRoot('xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000"'),
      ),
    ).toMatch(/height="563"/);
    expect(
      validateSvgDocument(withRoot('viewBox="0 0 1000 563" width="1000" height="563"')),
    ).toMatch(/xmlns/);
  });

  it('rejects scripts, event handlers and javascript: URLs', () => {
    const root =
      'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"';
    expect(validateSvgDocument(withRoot(root, '<script>alert(1)</script>'))).toMatch(/script/);
    expect(validateSvgDocument(withRoot(`${root} onload="alert(1)"`))).toMatch(/event handler/);
    expect(validateSvgDocument(withRoot(root, '<a href="javascript:alert(1)">x</a>'))).toMatch(
      /javascript:/,
    );
  });

  it('rejects embeddable foreign elements', () => {
    const root =
      'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"';
    for (const tag of ['foreignObject', 'iframe', 'image', 'object', 'embed']) {
      expect(validateSvgDocument(withRoot(root, `<${tag}/>`))).toMatch(new RegExp(tag, 'i'));
    }
  });

  it('rejects external URLs and imports but keeps the SVG namespace', () => {
    const root =
      'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"';
    expect(
      validateSvgDocument(withRoot(root, '<use href="https://evil.example/x.svg#a"/>')),
    ).toMatch(/external URL/);
    // remote url(...) trips the URL scan first
    expect(validateSvgDocument(withRoot(root, '<rect fill="url(http://evil/x)"/>'))).toMatch(
      /external URL/,
    );
    // non-fragment url(...) is rejected even without a scheme
    expect(validateSvgDocument(withRoot(root, '<rect fill="url(../x.css)"/>'))).toMatch(
      /url\(#id\)/,
    );
    expect(validateSvgDocument(withRoot(root, '<style>@import "x.css";</style>'))).toMatch(
      /@import/,
    );
    // the namespace itself is the one allowed http URL
    expect(validateSvgDocument(VALID)).toBeNull();
  });
});

describe('svgDataUrl', () => {
  it('produces a percent-encoded data URL that decodes back to the document', () => {
    const url = svgDataUrl(VALID);
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(url.slice(url.indexOf(',') + 1))).toBe(VALID);
  });
});

describe('well-formedness (real XML parser)', () => {
  const root =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563">';
  const wrap = (inner: string) => `${root}${inner}</svg>`;
  const demo3 = readFileSync(
    new URL('./fixtures/demo3-mismatched-tags.svg', import.meta.url),
    'utf8',
  );

  it('rejects the real-device fixture whose text/tspan tags mismatch', () => {
    const error = validateSvgDocument(demo3);
    expect(error).toContain('not well-formed XML');
    expect(error).toContain(':');
    // never echoes the document body
    expect(error).not.toContain('披萨');
    expect(error).not.toContain('平均分成');
    expect(error!.length).toBeLessThanOrEqual(210);
  });

  it('rejects a bare ampersand', () => {
    expect(validateSvgDocument(wrap('<text>a & b</text>'))).toContain('not well-formed XML');
  });

  it('rejects an unclosed element', () => {
    expect(validateSvgDocument(wrap('<g><rect width="10" height="10"/>'))).toContain(
      'not well-formed XML',
    );
  });

  it('still accepts a well-formed SMIL document', () => {
    const ok = wrap(
      '<g id="b"><rect width="10" height="10" fill="#ffd166"/>' +
        '<animate attributeName="opacity" values="0;1" dur="1s" begin="0s" fill="freeze"/>' +
        '<text x="40" y="80">1/4</text></g>',
    );
    expect(validateSvgDocument(ok)).toBeNull();
  });
});

describe('validateSvgDocument against smuggling probes', () => {
  const root =
    'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"';

  it('rejects a prefixed script bound to the SVG namespace', () => {
    const doc = withRoot(
      root,
      '<s:script xmlns:s="http://www.w3.org/2000/svg">alert(1)</s:script>',
    );
    expect(validateSvgDocument(doc)).toMatch(/script/);
  });

  it('rejects an entity-encoded javascript: URL the raw string check cannot see', () => {
    const doc = withRoot(root, '<a href="&#106;avascript:alert(1)">x</a>');
    expect(validateSvgDocument(doc)).toMatch(/javascript:/);
  });

  it('rejects a protocol-relative external reference on <use>', () => {
    const doc = withRoot(root, '<use href="//evil.example/x.svg#a"/>');
    expect(validateSvgDocument(doc)).toMatch(/#fragment/);
  });

  it('rejects a foreign-namespace element and an external url() hidden behind entities', () => {
    expect(
      validateSvgDocument(withRoot(root, '<x:box xmlns:x="urn:smuggle"><p/></x:box>')),
    ).toMatch(/outside the SVG namespace/);
    expect(
      validateSvgDocument(
        withRoot(root, '<rect style="background:url&#40;//evil.example/x&#41;"/>'),
      ),
    ).toMatch(/url\(#id\)/);
  });

  it('still accepts SMIL beats, internal url(#id) and <use href="#id">', () => {
    const doc = withRoot(
      root,
      '<defs><linearGradient id="g"/></defs>' +
        '<rect fill="url(#g)" style="fill:url(#g)">' +
        '<animate attributeName="opacity" from="0" to="1" dur="1s" begin="0s" fill="freeze"/></rect>' +
        '<use href="#g"/>',
    );
    expect(validateSvgDocument(doc)).toBeNull();
  });
});

describe('validateSvgDocument against the second-round probes', () => {
  const root =
    'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"';

  it('rejects a prefixed foreignObject (localName matching, not raw text)', () => {
    const doc = withRoot(
      root,
      '<s:foreignObject xmlns:s="http://www.w3.org/2000/svg"><div/></s:foreignObject>',
    );
    expect(validateSvgDocument(doc)).toMatch(/foreignobject/);
  });

  it('rejects @import hidden behind a CSS escape inside a <style> element', () => {
    const doc = withRoot(root, '<style>@\\69mport "//evil.example/x.css";</style>');
    expect(validateSvgDocument(doc)).toMatch(/@import/);
  });

  it('rejects an xml:base that would re-base the #fragment references', () => {
    const doc = `<svg ${root} xml:base="//evil.example/"><rect x="0" y="0" width="10" height="10"/></svg>`;
    expect(validateSvgDocument(doc)).toMatch(/xml:base/);
  });

  it('still accepts a style element with internal references and keyframes', () => {
    const doc = withRoot(root, '<style>.beat{fill:url(#g);animation:in .4s forwards}</style>');
    expect(validateSvgDocument(doc)).toBeNull();
  });
});

describe('validateSvgDocument against escaped style attributes', () => {
  const root =
    'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563"';

  it('rejects an external url() hidden behind a CSS escape in a style attribute', () => {
    const doc = withRoot(
      root,
      '<rect x="0" y="0" width="10" height="10" style="fill:u\\72l(//evil.example/x)"/>',
    );
    expect(validateSvgDocument(doc)).toMatch(/url\(#id\)/);
  });

  it('accepts a style attribute with an internal url(#id)', () => {
    const doc = withRoot(root, '<rect x="0" y="0" width="10" height="10" style="fill:url(#g)"/>');
    expect(validateSvgDocument(doc)).toBeNull();
  });
});
