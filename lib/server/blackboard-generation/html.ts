/**
 * The downloadable page behind `GET /api/generate-blackboard/:id/html`.
 *
 * The model's SVG is never spliced into the markup: it travels as an
 * `<img src="data:image/svg+xml;charset=utf-8,…">` data URL, so nothing in
 * the document can execute (the same rule the in-app dialog follows, see
 * `lib/blackboard/svg.ts`). The page is self-contained — wooden frame, dark
 * green chalkboard, a replay button that restarts the animation, bilingual
 * labels — and needs no server and no network to open.
 */
import { svgDataUrl } from '@/lib/blackboard/svg';
import { BLACKBOARD_HEIGHT, BLACKBOARD_WIDTH } from './prompt';

export interface BlackboardHtmlInput {
  jobId: string;
  requirement: string;
  svg: string;
}

/** Escape text for an HTML text node or attribute value. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderBlackboardHtml(input: BlackboardHtmlInput): string {
  const title = escapeHtml(input.requirement.trim() || 'Interactive blackboard');
  const alt = escapeHtml(`Animated blackboard demo: ${input.requirement.trim()}`);
  const src = svgDataUrl(input.svg);
  const jobId = escapeHtml(input.jobId);

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: clamp(8px, 2vw, 24px);
    background: #1b1b1d;
    font-family: "Microsoft YaHei", "PingFang SC", system-ui, -apple-system, sans-serif;
  }
  main { width: min(100%, 1100px); }
  .frame {
    padding: clamp(10px, 2vw, 22px);
    border-radius: 14px;
    background: linear-gradient(145deg, #8b5a2b, #5c3a1a 45%, #7a4b23);
    box-shadow: 0 18px 40px rgba(0, 0, 0, .45), inset 0 0 0 2px rgba(255, 255, 255, .12);
  }
  .board {
    background: #2f4f3f;
    border-radius: 6px;
    padding: clamp(6px, 1.2vw, 14px);
    box-shadow: inset 0 0 40px rgba(0, 0, 0, .45);
  }
  .board img {
    display: block;
    width: 100%;
    height: auto;
    aspect-ratio: ${BLACKBOARD_WIDTH} / ${BLACKBOARD_HEIGHT};
    background: transparent;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 12px;
    color: #f3ede2;
    font-size: 14px;
  }
  .bar .meta { opacity: .75; margin-left: auto; }
  button {
    appearance: none;
    border: 0;
    border-radius: 999px;
    padding: 8px 18px;
    font: inherit;
    font-weight: 600;
    color: #1b1b1d;
    background: #f3ede2;
    cursor: pointer;
  }
  button:hover { background: #ffffff; }
  button:focus-visible { outline: 3px solid #9fd3ff; outline-offset: 2px; }
  .requirement {
    margin: 12px 2px 0;
    color: #d9d2c5;
    font-size: 13px;
    line-height: 1.6;
    word-break: break-word;
  }
</style>
</head>
<body>
<main>
  <div class="frame">
    <div class="board">
      <img id="blackboard-svg" src="${src}" alt="${alt}" width="${BLACKBOARD_WIDTH}" height="${BLACKBOARD_HEIGHT}">
    </div>
    <div class="bar">
      <button id="replay" type="button" aria-label="重播动画 Replay animation">▶ 重播 Replay</button>
      <span class="meta">${BLACKBOARD_WIDTH}×${BLACKBOARD_HEIGHT} · ${jobId}</span>
    </div>
  </div>
  <p class="requirement">${title}</p>
</main>
<script>
(function () {
  var button = document.getElementById('replay');
  var img = document.getElementById('blackboard-svg');
  if (!button || !img) return;
  var src = img.getAttribute('src');
  button.addEventListener('click', function () {
    // Replacing the element restarts both SMIL and CSS animations.
    var fresh = document.createElement('img');
    fresh.id = img.id;
    fresh.setAttribute('src', src);
    fresh.setAttribute('alt', img.getAttribute('alt') || '');
    fresh.setAttribute('width', img.getAttribute('width') || '');
    fresh.setAttribute('height', img.getAttribute('height') || '');
    img.parentNode.replaceChild(fresh, img);
    img = fresh;
  });
})();
</script>
</body>
</html>
`;
}
