import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BlackboardElementView,
  BlackboardReplayButton,
} from '@/components/classroom/blackboard/BlackboardDialog';
import { CHALK_INK } from '@/lib/blackboard/chalk';
import { buildBlackboardElement } from '@/lib/blackboard/elements';

describe('blackboard dialog text rendering', () => {
  it('renders text content as text nodes — markup never becomes HTML', () => {
    // Belt and braces: even if a payload with angle brackets reached the
    // renderer (the API gate rejects it), it must be drawn literally.
    const element = {
      id: 'bb-xss',
      type: 'text',
      content: '<script>alert(1)</script>',
      left: 0,
      top: 0,
      width: 400,
      height: 80,
      rotate: 0,
      defaultFontName: 'Arial',
      defaultColor: '#ff0000',
    } as never;

    const markup = renderToStaticMarkup(createElement(BlackboardElementView, { element }));
    expect(markup).not.toContain('<script>');
    expect(markup).not.toContain('onerror=');
    expect(markup).toContain('&lt;script&gt;');
    // The configured text color is applied — pure red only reaches 2.4:1 on
    // the dark board, so the renderer lifts it to #fb615d (≥3:1, hue kept).
    expect(markup).toContain('#fb615d');
    expect(markup).not.toContain('#ff0000;');
  });

  it('renders newlines as separate lines with the stored color', () => {
    const built = buildBlackboardElement(
      'bb_write_text',
      { content: 'line one\nline two', x: 10, y: 10, color: '#00ff00' },
      'bb-nl',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const markup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: built.element }),
    );
    expect(markup).toContain('line one');
    expect(markup).toContain('line two');
    expect(markup).toContain('#00ff00');
  });
});

describe('chalkboard look and motion', () => {
  it('lifts dark stored text ink to chalk white on the dark board', () => {
    const element = {
      id: 'bb-dark',
      type: 'text',
      content: 'old ink',
      left: 0,
      top: 0,
      width: 200,
      height: 40,
      rotate: 0,
      defaultFontName: 'Arial',
      defaultColor: '#333333',
    } as never;
    const markup = renderToStaticMarkup(createElement(BlackboardElementView, { element }));
    expect(markup).toContain(CHALK_INK);
    expect(markup).not.toContain('#333333');
  });

  it('renders the table on a dark surface with chalk borders, never white', () => {
    const built = buildBlackboardElement(
      'bb_write_table',
      {
        x: 10,
        y: 10,
        width: 400,
        height: 160,
        data: [
          ['h1', 'h2'],
          ['a', 'b'],
        ],
      },
      'bb-tbl',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const markup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: built.element }),
    );
    expect(markup).not.toContain('#ffffff');
    expect(markup).toContain('rgba(16, 30, 25, 0.5)');
    // default outline stays a light chalk border on the dark surface
    expect(markup).toContain('2px solid #f5f2e8'); // chalk default outline
  });

  it('lifts dark shape fills and outlines shapes in chalk', () => {
    const built = buildBlackboardElement(
      'bb_write_shape',
      { shape: 'rectangle', x: 10, y: 10, width: 100, height: 80, fillColor: '#111111' },
      'bb-shp',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const markup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: built.element }),
    );
    expect(markup).not.toContain('#111111');
    expect(markup).toContain('stroke="#f5f2e8"');
  });

  it('plays staggered entry animations when animDelay is set', () => {
    const element = {
      id: 'bb-anim',
      type: 'text',
      content: 'one\ntwo\nthree',
      left: 0,
      top: 0,
      width: 300,
      height: 60,
      rotate: 0,
      defaultFontName: 'Arial',
      defaultColor: '#ffffff',
    } as never;
    const markup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element, animDelay: 0.3 }),
    );
    expect(markup).toContain('bb-chalk-write');
    expect(markup).toContain('animation-delay:0.3s');
    expect(markup).toContain('animation-delay:0.5s'); // second line staggered by step
    // static renders carry no animation at all
    const staticMarkup = renderToStaticMarkup(createElement(BlackboardElementView, { element }));
    expect(staticMarkup).not.toContain('bb-chalk-write');
  });

  it('uses readable board font sizes (text 26, latex 24, table 18)', () => {
    const text = {
      id: 'bb-fs',
      type: 'text',
      content: 'size',
      left: 0,
      top: 0,
      width: 200,
      height: 40,
      rotate: 0,
      defaultFontName: 'Arial',
      defaultColor: '#ffffff',
    } as never;
    const textMarkup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: text }),
    );
    expect(textMarkup).toContain('font-size:26px');
    expect(textMarkup).toContain('line-height:1.45');

    const latex = {
      id: 'bb-lat',
      type: 'latex',
      latex: 'e=mc^2',
      left: 0,
      top: 0,
      width: 300,
      height: 80,
      rotate: 0,
      color: '#ffffff',
      fixedRatio: true,
    } as never;
    const latexMarkup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: latex }),
    );
    expect(latexMarkup).toContain('font-size:24px');

    const built = buildBlackboardElement(
      'bb_write_table',
      {
        x: 10,
        y: 10,
        width: 400,
        height: 160,
        data: [
          ['h1', 'h2'],
          ['a', 'b'],
        ],
      },
      'bb-fs-tbl',
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const tableMarkup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: built.element }),
    );
    expect(tableMarkup).toContain('font-size:18px');
    expect(tableMarkup).not.toContain('font-size:16px');

    const code = buildBlackboardElement(
      'bb_write_code',
      { language: 'python', code: 'x = 1', x: 10, y: 10 },
      'bb-fs-code',
    );
    expect(code.ok).toBe(true);
    if (!code.ok) return;
    const codeMarkup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: code.element }),
    );
    expect(codeMarkup).toContain('font-size:16px');
    expect(codeMarkup).not.toContain('font-size:14px');
  });

  it('renders a whole-board svg element as an <img> data URL, never inline markup', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563">' +
      '<rect x="40" y="40" width="200" height="100" fill="#ffd166"><animate attributeName="opacity" to="1" dur="0.4s" begin="0s" fill="freeze"/></rect>' +
      '</svg>';
    const built = buildBlackboardElement('bb_write_svg', { svg }, 'bb-svg-r');
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.element.type).toBe('image');
    const markup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element: built.element }),
    );
    expect(markup).toContain('data-testid="blackboard-svg"');
    expect(markup).toContain('<img');
    expect(markup).toContain('data:image/svg+xml;charset=utf-8,');
    // the raw document never becomes DOM markup — only a URL-encoded src
    expect(markup).not.toContain('<rect');
    expect(markup).not.toContain('dangerouslySetInnerHTML');
  });

  it('draws nothing for an image element whose src is not the board data URL', () => {
    const foreign = {
      id: 'bb-img-x',
      type: 'image' as const,
      src: 'https://evil.example/x.png',
      fixedRatio: false,
      left: 0,
      top: 0,
      width: 1000,
      height: 563,
      rotate: 0,
    };
    const markup = renderToStaticMarkup(createElement(BlackboardElementView, { element: foreign }));
    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('blackboard-svg');
  });

  it('renders the replay button with its accessible label', () => {
    const markup = renderToStaticMarkup(
      createElement(BlackboardReplayButton, {
        label: 'Replay board animations',
        onReplay: () => {},
      }),
    );
    expect(markup).toContain('data-testid="blackboard-replay"');
    expect(markup).toContain('aria-label="Replay board animations"');
    const disabled = renderToStaticMarkup(
      createElement(BlackboardReplayButton, {
        label: 'Replay',
        onReplay: () => {},
        disabled: true,
      }),
    );
    expect(disabled).toContain('disabled');
  });
});
