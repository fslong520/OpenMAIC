import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BlackboardElementView } from '@/components/classroom/blackboard/BlackboardDialog';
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

    const markup = renderToStaticMarkup(
      createElement(BlackboardElementView, { element }),
    );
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
