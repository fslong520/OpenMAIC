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
    // The configured text color is applied.
    expect(markup).toContain('#ff0000');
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
