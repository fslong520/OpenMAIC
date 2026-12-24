'use client';

/**
 * Classroom blackboard dialog: a per-scene modal board fed by the bb_*
 * store. The board is a fixed 1000 x 563 coordinate space scaled to the
 * dialog through an SVG viewBox, so element geometry matches the tool
 * contract exactly at any size.
 *
 * Look & motion: a dark chalk surface (wood frame, chalk-dust grain) with
 * chalk-white ink; stored dark colors are lifted at render time by
 * `chalkInk`/`chalkFill`. New elements play a Manim-style entry animation
 * as they arrive; the title-bar replay button re-runs every element's
 * entrance in sequence. All timing comes from the pure helpers in
 * `lib/blackboard/chalk`; `prefers-reduced-motion` disables the motion.
 */

import { useEffect, useMemo, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import katex from 'katex';
import type { PPTElement } from '@openmaic/dsl';
import { SVG_DATA_URL_PREFIX } from '@/lib/blackboard/svg';
import { safeKatexOptions } from '@openmaic/dsl';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useBlackboardStore, fetchBlackboard, selectSceneElements } from '@/lib/store/blackboard';
import { useStageStore } from '@/lib/store/stage';
import { useI18n } from '@/lib/hooks/use-i18n';
import { BLACKBOARD_HEIGHT, BLACKBOARD_WIDTH } from '@/lib/blackboard/elements';
import {
  CHALK_INK,
  chalkFill,
  chalkInk,
  contrastInk,
  enterStyle,
  initialReplayState,
  latexDuration,
  lineGrowDuration,
  replayDelay,
  sequentialPlan,
  shapeEnterStyle,
  type ReplayState,
} from '@/lib/blackboard/chalk';
import './blackboard.css';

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

function LineSvg({
  element,
  animDelay,
}: {
  readonly element: Extract<PPTElement, { type: 'line' }>;
  readonly animDelay?: number;
}) {
  const strokeWidth = typeof element.width === 'number' && element.width > 0 ? element.width : 2;
  const [sx, sy] = element.start;
  const [ex, ey] = element.end;
  const spanX = Math.max(Math.abs(ex - sx), 1);
  const spanY = Math.max(Math.abs(ey - sy), 1);
  const pad = strokeWidth + 6; // room for the chalk arrowheads
  const minX = Math.min(sx, ex) - pad;
  const minY = Math.min(sy, ey) - pad;
  const markers = element.points ?? ['', ''];
  const ink = chalkInk(element.color);
  const animating = animDelay !== undefined;
  const growDuration = lineGrowDuration(ex - sx, ey - sy);
  const solid = element.style !== 'dashed';
  // Arrowheads are explicit polygons (not SVG markers) so they can fade in
  // exactly when the growing line reaches their end.
  const headSize = 6 + Math.max(3, strokeWidth * 2);
  const arrowHead = (x: number, y: number, degrees: number, delay: number) => (
    <path
      d={`M 0 0 L ${-headSize} ${headSize * 0.45} L ${-headSize} ${-headSize * 0.45} Z`}
      transform={`translate(${x} ${y}) rotate(${degrees})`}
      fill={ink}
      data-testid="blackboard-arrowhead"
      {...(animating ? enterStyle('arrow', 0.22, delay) : {})}
    />
  );
  const angle = (Math.atan2(ey - sy, ex - sx) * 180) / Math.PI;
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
      <line
        x1={sx - minX}
        y1={sy - minY}
        x2={ex - minX}
        y2={ey - minY}
        stroke={ink}
        strokeWidth={strokeWidth}
        strokeDasharray={animating && solid ? 1 : element.style === 'dashed' ? '8 6' : undefined}
        pathLength={animating && solid ? 1 : undefined}
        {...(animating
          ? solid
            ? enterStyle('grow', growDuration, animDelay)
            : enterStyle('fade', growDuration, animDelay)
          : {})}
      />
      {markers[0] === 'arrow' ? arrowHead(sx - minX, sy - minY, angle + 180, animDelay ?? 0) : null}
      {markers[1] === 'arrow'
        ? arrowHead(ex - minX, ey - minY, angle, (animDelay ?? 0) + growDuration)
        : null}
    </svg>
  );
}

export function BlackboardElementView({
  element,
  animDelay,
}: {
  readonly element: PPTElement;
  /** Seconds to wait before this element's entry animation; undefined = static. */
  readonly animDelay?: number;
}) {
  const box = {
    position: 'absolute' as const,
    left: element.left,
    top: element.top,
    width: 'width' in element ? element.width : undefined,
    height: 'height' in element ? element.height : undefined,
    transform: 'rotate' in element && element.rotate ? `rotate(${element.rotate}deg)` : undefined,
  };

  if (element.type === 'image') {
    // Only the validated animated-SVG data URL renders; any other src
    // (the gate should already have blocked it) draws nothing here.
    // Rendered through <img> only — there is no innerHTML path, so
    // stored markup can never execute. The replay button remounts by
    // key, which restarts the SMIL/CSS animation; the entrance delay
    // does not apply to <img>.
    if (!element.src.startsWith(SVG_DATA_URL_PREFIX)) return null;
    return (
      <img
        src={element.src}
        alt=""
        aria-hidden
        draggable={false}
        data-testid="blackboard-svg"
        style={{
          ...box,
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          pointerEvents: 'none',
        }}
      />
    );
  }

  if (element.type === 'text') {
    // Plain-text rendering: the content is drawn as text nodes, never HTML,
    // so no stored payload can execute in the dialog.
    const lines = element.content.split(/\r\n|\r|\n/);
    const plan = animDelay !== undefined ? sequentialPlan(lines.length) : null;
    return (
      <div
        style={{
          ...box,
          color: chalkInk(element.defaultColor),
          whiteSpace: 'pre-wrap',
          // Board space is 1000x563; the browser default 16px renders at
          // ~11px after dialog scaling — too small to read.
          fontSize: 26,
          lineHeight: 1.45,
        }}
        data-testid="blackboard-text"
      >
        {lines.map((line, index) => (
          <div
            key={index}
            style={
              plan
                ? enterStyle('write', plan.duration, (animDelay ?? 0) + index * plan.step)
                : undefined
            }
          >
            {line}
          </div>
        ))}
      </div>
    );
  }
  if (element.type === 'latex') {
    return (
      <div
        style={{
          ...box,
          color: chalkInk(element.color),
          fontSize: 24,
          ...(animDelay !== undefined
            ? enterStyle('fade', latexDuration(element.latex), animDelay)
            : {}),
        }}
        data-testid="blackboard-latex"
      >
        <LatexHtml latex={element.latex} />
      </div>
    );
  }
  if (element.type === 'shape') {
    const drawDuration = lineGrowDuration(element.width ?? 160, element.height ?? 120);
    return (
      <svg
        style={box}
        viewBox={element.viewBox.join(' ')}
        preserveAspectRatio="none"
        data-testid="blackboard-shape"
      >
        <path
          d={element.path}
          fill={chalkFill(element.fill)}
          stroke={CHALK_INK}
          strokeOpacity={0.65}
          strokeWidth={2}
          pathLength={animDelay !== undefined ? 1 : undefined}
          strokeDasharray={animDelay !== undefined ? 1 : undefined}
          {...(animDelay !== undefined ? shapeEnterStyle(drawDuration, animDelay) : {})}
        />
      </svg>
    );
  }
  if (element.type === 'line') {
    return <LineSvg element={element} animDelay={animDelay} />;
  }
  if (element.type === 'table') {
    const rows = element.data;
    const plan = animDelay !== undefined ? sequentialPlan(rows.length) : null;
    return (
      <table
        style={{
          ...box,
          borderCollapse: 'collapse',
          tableLayout: 'fixed',
          background: 'rgba(16, 30, 25, 0.5)',
          color: CHALK_INK,
          fontSize: 18,
        }}
        data-testid="blackboard-table"
      >
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr
              key={rowIndex}
              style={
                plan
                  ? enterStyle('fade', plan.duration, (animDelay ?? 0) + rowIndex * plan.step)
                  : undefined
              }
            >
              {row.map((cell, cellIndex) => {
                const headerBg = element.theme && rowIndex === 0 ? element.theme.color : undefined;
                return (
                  <td
                    key={cellIndex}
                    style={{
                      border: element.outline
                        ? `${element.outline.width}px ${element.outline.style} ${chalkInk(element.outline.color)}`
                        : '1px solid rgba(245, 242, 232, 0.35)',
                      padding: '4px 8px',
                      minHeight: element.cellMinHeight ?? 36,
                      textAlign: 'left',
                      verticalAlign: 'top',
                      background: headerBg,
                      color: headerBg ? contrastInk(headerBg) : CHALK_INK,
                      fontWeight: element.theme && rowIndex === 0 ? 600 : 400,
                    }}
                  >
                    {cell.text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (element.type === 'code') {
    const plan = animDelay !== undefined ? sequentialPlan(element.lines.length) : null;
    return (
      <pre
        style={{
          ...box,
          margin: 0,
          padding: '8px 10px',
          background: '#1c2e26',
          color: '#e9e5d9',
          fontSize: element.fontSize ?? 16,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          overflow: 'hidden',
          whiteSpace: 'pre',
          lineHeight: 1.45,
        }}
        data-testid="blackboard-code"
      >
        {element.lines.map((line, index) => (
          <div
            key={line.id}
            style={
              plan
                ? enterStyle('write', plan.duration, (animDelay ?? 0) + index * plan.step)
                : undefined
            }
          >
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

/** Title-bar replay control; exported for direct rendering tests. */
export function BlackboardReplayButton({
  label,
  onReplay,
  disabled,
}: {
  readonly label: string;
  readonly onReplay: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-testid="blackboard-replay"
      disabled={disabled}
      onClick={onReplay}
      className="w-8 h-8 rounded-lg flex items-center justify-center text-[#cfd8d1] hover:bg-white/10 disabled:opacity-40 active:scale-90 transition-all"
    >
      <RotateCcw size={16} aria-hidden />
    </button>
  );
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
  // Every mount animates in lightly (a fresh open shows the loaded board
  // with one soft entrance; an element arriving while the dialog is open
  // plays immediately). A replay captures the ids visible at click time so
  // ONLY those are re-mounted with a staggered delay — new arrivals after
  // the replay still enter at once. Closing resets the replay, so the next
  // open starts from a plain entrance again.
  const [replay, setReplay] = useState<ReplayState>(initialReplayState);

  useEffect(() => {
    if (open && currentSceneId) void fetchBlackboard(currentSceneId);
  }, [open, currentSceneId]);

  // Every close path funnels through here, so the replay state always
  // resets to `initialReplayState()` — the X button included.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) setReplay(initialReplayState());
    setOpen(nextOpen);
  };

  const handleReplay = () => {
    setReplay({
      replayKey: replay.replayKey + 1,
      replayIds: new Set(elements.map((element) => element.id)),
    });
  };

  const count = elements.length;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="max-w-5xl w-[95vw] p-0 gap-0 overflow-hidden bg-[#1b2f27]"
        aria-describedby={undefined}
      >
        <div className="bb-bar flex items-center justify-between px-4 py-3">
          <DialogTitle className="text-base font-semibold" style={{ color: CHALK_INK }}>
            {t('blackboard.title')}
          </DialogTitle>
          <div className="flex items-center gap-1">
            <BlackboardReplayButton
              label={t('blackboard.replay')}
              onReplay={handleReplay}
              disabled={count === 0}
            />
            <button
              type="button"
              aria-label={t('common.close')}
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[#cfd8d1] hover:bg-white/10 active:scale-90 transition-all"
              onClick={() => handleOpenChange(false)}
            >
              <X size={18} aria-hidden />
            </button>
          </div>
        </div>
        <div className="p-4 bb-backdrop">
          <div className="bb-frame">
            <div
              className="bb-surface relative w-full overflow-hidden"
              style={{ aspectRatio: `${BLACKBOARD_WIDTH} / ${BLACKBOARD_HEIGHT}` }}
              data-testid="blackboard-board"
            >
              {count === 0 ? (
                <div
                  className="absolute inset-0 flex items-center justify-center text-sm bb-empty"
                  data-testid="blackboard-empty"
                >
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
                        color: CHALK_INK,
                      }}
                    >
                      {elements.map((element, index) => {
                        const animDelay =
                          replay.replayIds !== null && replay.replayIds.has(element.id)
                            ? replayDelay(index, count)
                            : 0;
                        return (
                          <BlackboardElementView
                            key={`${element.id}#${replay.replayKey}`}
                            element={element}
                            animDelay={animDelay}
                          />
                        );
                      })}
                    </div>
                  </foreignObject>
                </svg>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
