'use client';

/**
 * Classroom blackboard dialog: a per-scene modal board fed by the bb_*
 * store. The board is a fixed 1000 x 563 coordinate space scaled to the
 * dialog through an SVG viewBox, so element geometry matches the tool
 * contract exactly at any size.
 */

import { useEffect, useMemo } from 'react';
import { X } from 'lucide-react';
import katex from 'katex';
import type { PPTElement } from '@openmaic/dsl';
import { safeKatexOptions } from '@openmaic/dsl';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useBlackboardStore, fetchBlackboard, selectSceneElements } from '@/lib/store/blackboard';
import { useStageStore } from '@/lib/store/stage';
import { useI18n } from '@/lib/hooks/use-i18n';
import { BLACKBOARD_HEIGHT, BLACKBOARD_WIDTH } from '@/lib/blackboard/elements';

const EMPTY_ELEMENTS: PPTElement[] = [];

function LatexHtml({ latex }: { readonly latex: string }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(
        latex,
        safeKatexOptions({ throwOnError: false, displayMode: true, output: 'html' }),
      );
    } catch {
      return '';
    }
  }, [latex]);
  if (!html) return <span>{latex}</span>;
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
}

function LineSvg({ element }: { readonly element: Extract<PPTElement, { type: 'line' }> }) {
  const strokeWidth = typeof element.width === 'number' && element.width > 0 ? element.width : 2;
  const [sx, sy] = element.start;
  const [ex, ey] = element.end;
  const spanX = Math.max(Math.abs(ex - sx), 1);
  const spanY = Math.max(Math.abs(ey - sy), 1);
  const pad = strokeWidth;
  const minX = Math.min(sx, ex) - pad;
  const minY = Math.min(sy, ey) - pad;
  const markers = element.points ?? ['', ''];
  // Marker ids must be unique per line: duplicate DOM ids make url(#id) resolve to the first line's arrow.
  const startMarkerId = `bb-arrow-${element.id}-start`;
  const endMarkerId = `bb-arrow-${element.id}-end`;
  const arrow = (id: string) => (
    <marker
      id={id}
      viewBox="0 0 10 10"
      refX="9"
      refY="5"
      markerWidth="6"
      markerHeight="6"
      orient="auto-start-reverse"
    >
      <path d="M 0 0 L 10 5 L 0 10 z" fill={element.color || '#333333'} />
    </marker>
  );
  return (
    <svg
      className="absolute overflow-visible"
      style={{
        left: element.left + minX,
        top: element.top + minY,
        width: spanX + pad * 2,
        height: spanY + pad * 2,
      }}
      data-testid="blackboard-line"
    >
      <defs>
        {markers[0] === 'arrow' ? arrow(startMarkerId) : null}
        {markers[1] === 'arrow' ? arrow(endMarkerId) : null}
      </defs>
      <line
        x1={sx - minX}
        y1={sy - minY}
        x2={ex - minX}
        y2={ey - minY}
        stroke={element.color || '#333333'}
        strokeWidth={strokeWidth}
        strokeDasharray={element.style === 'dashed' ? '8 6' : undefined}
        markerStart={markers[0] === 'arrow' ? `url(#${startMarkerId})` : undefined}
        markerEnd={markers[1] === 'arrow' ? `url(#${endMarkerId})` : undefined}
      />
    </svg>
  );
}

export function BlackboardElementView({ element }: { readonly element: PPTElement }) {
  const box = {
    position: 'absolute' as const,
    left: element.left,
    top: element.top,
    width: 'width' in element ? element.width : undefined,
    height: 'height' in element ? element.height : undefined,
    transform: 'rotate' in element && element.rotate ? `rotate(${element.rotate}deg)` : undefined,
  };

  if (element.type === 'text') {
    // Plain-text rendering: the content is drawn as text nodes, never HTML,
    // so no stored payload can execute in the dialog.
    const lines = element.content.split(/\r\n|\r|\n/);
    return (
      <div
        style={{ ...box, color: element.defaultColor || '#333333', whiteSpace: 'pre-wrap' }}
        data-testid="blackboard-text"
      >
        {lines.map((line, index) => (
          <div key={index}>{line}</div>
        ))}
      </div>
    );
  }
  if (element.type === 'latex') {
    return (
      <div style={{ ...box, color: element.color || '#000000' }}>
        <LatexHtml latex={element.latex} />
      </div>
    );
  }
  if (element.type === 'shape') {
    return (
      <svg
        style={box}
        viewBox={element.viewBox.join(' ')}
        preserveAspectRatio="none"
        data-testid="blackboard-shape"
      >
        <path d={element.path} fill={element.fill || '#5b9bd5'} />
      </svg>
    );
  }
  if (element.type === 'line') {
    return <LineSvg element={element} />;
  }
  if (element.type === 'table') {
    const rows = element.data;
    return (
      <table
        style={{
          ...box,
          borderCollapse: 'collapse',
          tableLayout: 'fixed',
          background: '#ffffff',
          fontSize: 16,
        }}
        data-testid="blackboard-table"
      >
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td
                  key={cellIndex}
                  style={{
                    border: element.outline
                      ? `${element.outline.width}px ${element.outline.style} ${element.outline.color}`
                      : '1px solid #eeece1',
                    padding: '4px 8px',
                    minHeight: element.cellMinHeight ?? 36,
                    textAlign: 'left',
                    verticalAlign: 'top',
                    background: element.theme && rowIndex === 0 ? element.theme.color : undefined,
                    fontWeight: element.theme && rowIndex === 0 ? 600 : 400,
                  }}
                >
                  {cell.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (element.type === 'code') {
    return (
      <pre
        style={{
          ...box,
          margin: 0,
          padding: '8px 10px',
          background: '#1e1e1e',
          color: '#d4d4d4',
          fontSize: element.fontSize ?? 14,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          overflow: 'hidden',
          whiteSpace: 'pre',
          lineHeight: 1.45,
        }}
        data-testid="blackboard-code"
      >
        {element.lines.map((line, index) => (
          <div key={line.id}>
            {element.showLineNumbers ? `${index + 1}\u00a0\u00a0` : ''}
            {line.content || '\u00a0'}
          </div>
        ))}
      </pre>
    );
  }
  // Unsupported element types (image/video/…) are not part of the bb_* vocabulary.
  return null;
}

export function BlackboardDialog() {
  const { t } = useI18n();
  const open = useBlackboardStore((s) => s.open);
  const setOpen = useBlackboardStore((s) => s.setOpen);
  const currentSceneId = useStageStore((s) => s.currentSceneId);
  // The selector only ever returns a stored reference or undefined; the
  // fallback array is applied outside it so the snapshot stays stable.
  const elements =
    useBlackboardStore((s) => selectSceneElements(s, currentSceneId)) ?? EMPTY_ELEMENTS;

  useEffect(() => {
    if (open && currentSceneId) void fetchBlackboard(currentSceneId);
  }, [open, currentSceneId]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="max-w-5xl w-[95vw] p-0 gap-0 overflow-hidden"
        aria-describedby={undefined}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 dark:border-gray-700">
          <DialogTitle className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {t('blackboard.title')}
          </DialogTitle>
          <button
            type="button"
            aria-label={t('common.close')}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 active:scale-90 transition-all"
            onClick={() => setOpen(false)}
          >
            <X size={18} aria-hidden />
          </button>
        </div>
        <div className="p-4 bg-gray-50 dark:bg-gray-900">
          <div
            className="relative w-full rounded-lg overflow-hidden bg-white dark:bg-gray-950 ring-1 ring-black/5 dark:ring-white/10"
            style={{ aspectRatio: `${BLACKBOARD_WIDTH} / ${BLACKBOARD_HEIGHT}` }}
            data-testid="blackboard-board"
          >
            {elements.length === 0 ? (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-gray-400 dark:text-gray-500">
                {t('blackboard.empty')}
              </div>
            ) : (
              <svg
                className="absolute inset-0 w-full h-full"
                viewBox={`0 0 ${BLACKBOARD_WIDTH} ${BLACKBOARD_HEIGHT}`}
                data-testid="blackboard-canvas"
              >
                <foreignObject x="0" y="0" width={BLACKBOARD_WIDTH} height={BLACKBOARD_HEIGHT}>
                  <div
                    style={{
                      position: 'relative',
                      width: BLACKBOARD_WIDTH,
                      height: BLACKBOARD_HEIGHT,
                      color: '#333333',
                    }}
                  >
                    {elements.map((element) => (
                      <BlackboardElementView key={element.id} element={element} />
                    ))}
                  </div>
                </foreignObject>
              </svg>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
