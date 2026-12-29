import { describe, expect, it } from 'vitest';

import { validateSvgDocument } from '@/lib/blackboard/svg';
import { escapeHtml, renderBlackboardHtml } from '@/lib/server/blackboard-generation/html';
import {
  BLACKBOARD_HEIGHT,
  BLACKBOARD_WIDTH,
  BLACKBOARD_MAX_ATTEMPTS,
  blackboardSystemPrompt,
  blackboardUserPrompt,
} from '@/lib/server/blackboard-generation/prompt';
import { extractSvgDocument } from '@/lib/server/blackboard-generation/svg-extract';
import {
  EMPTY_TOKEN_USAGE,
  type TokenUsageSummary,
} from '@/lib/server/blackboard-generation/usage';

const VALID_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="563" viewBox="0 0 1000 563"><text x="40" y="80">Photosynthesis</text></svg>`;

describe('extractSvgDocument', () => {
  it('takes the document out of a fenced reply with narration around it', () => {
    const raw = `Sure! Here is the board:\n\`\`\`svg\n${VALID_SVG}\n\`\`\`\nLet me know if you want a change.`;
    expect(extractSvgDocument(raw)).toBe(VALID_SVG);
  });

  it('returns null when the reply has no document', () => {
    expect(extractSvgDocument('just prose, no board here')).toBeNull();
    expect(extractSvgDocument('')).toBeNull();
    expect(extractSvgDocument(null)).toBeNull();
    expect(extractSvgDocument('<svg')).toBeNull();
  });

  it('keeps markup inside the document, including nested angle brackets', () => {
    const svg = VALID_SVG.replace(
      '</svg>',
      '<path d="M0 0 L10 10" stroke="#fff"/><text x="10" y="20">a &lt; b</text></svg>',
    );
    expect(extractSvgDocument(`prefix ${svg} suffix`)).toBe(svg);
  });
});

describe('blackboard prompts', () => {
  it('states the board contract the validator enforces', () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain(`width="${BLACKBOARD_WIDTH}"`);
    expect(system).toContain(`height="${BLACKBOARD_HEIGHT}"`);
    expect(system).toContain('3-5 beats');
    expect(system).toContain('6-12 seconds');
    expect(system).toContain('transparent');
    expect(system).toContain('no event handler attributes');
    expect(system).toContain('ONE knowledge point');
    expect(system).toContain('ONE SVG document and nothing else');
  });

  it('fixes zone layout and a text budget so labels never crowd the board', () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain('Layout and text budget (hard rules');
    expect(system).toContain('Title zone y=30..80');
    expect(system).toContain('NO fraction or formula in the title');
    expect(system).toContain('Main graphic zone x=40..560, y=100..430');
    expect(system).toContain('Explanation zone x=600..960, y=120..430');
    expect(system).toContain(
      'at most ONE stacked fraction <g> on the whole board, in this zone, with up to TWO short labels around it',
    );
    expect(system).toContain('e.g. 写作 above and 读作：四分之一 below');
    expect(system).toContain('each separated by >=30px');
    expect(system).toContain('Bottom strip y=480..520');
    expect(system).toContain('at most 6 semantic lines outside the main diagram');
    expect(system).toContain(
      'a stacked fraction (numerator, bar, denominator) is ONE semantic line',
    );
    expect(system).toContain(
      'short part marks inside the main diagram do not count toward this budget',
    );
    expect(system).toContain('omit it instead of crowding the board');
    // one line, one main diagram, caption slot, gap stays empty
    expect(system).toContain('at most ONE line of <=16 Chinese characters');
    expect(system).toContain('ONLY one main diagram');
    expect(system).toContain('one sector highlighted');
    expect(system).toContain('at most ONE short line at y=445..470');
    expect(system).toContain('Put no numbers, labels or arrows in the gap between the two zones');
    // geometry + dedup + clean surface
    expect(system).toContain('text baseline y<=520 and inside x=40..960');
    expect(system).toContain('each fact stated once');
    expect(system).toContain('Every <text> sits on the clean board surface');
    expect(system).toContain('including short part marks inside the main diagram');
    expect(system).toContain(
      'Short part marks inside the diagram are allowed ONLY on unfilled sectors (no fill attribute or fill="none"), never on any filled sector',
    );
    expect(system).toContain('only 3.18:1 against #f5f2e8');
    expect(system).toContain('no text at all may sit inside the highlighted fill');
    expect(system).toContain('its start MUST touch the highlighted shape edge');
    expect(system).toContain('arrowhead MUST touch the destination label or fraction bar edge');
    // the template is offered for any fraction, not demanded for every one
    expect(system).toContain('Use this complete <g> template for any fraction you draw');
    expect(system).not.toContain('Copy this complete <g> template for EVERY fraction');
  });

  it('requires finished visual composition: grouping, hierarchy, arrows, one highlight, no repeats', () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain('Visual composition (hard rules');
    expect(system).toContain('related labels form ONE aligned group');
    expect(system).toContain('Never scatter single words or loose lines');
    expect(system).toContain('Title 36-42px, main term/formula 38-44px, ordinary labels 24-30px');
    expect(system).toContain('every arrow has BOTH a clear origin and a labelled destination');
    expect(system).toContain(
      'both endpoints touching their source shape and destination label or fraction bar edges',
    );
    expect(system).toContain('No decorative dashes, dots or stray strokes');
    expect(system).toContain('shade exactly ONE unlabelled shape');
    expect(system).toContain('never by filling a box that contains text');
    expect(system).toContain('mutually exclusive — choose exactly ONE for the whole board');
    expect(system).toContain('never solid #f5f2e8 discs');
    expect(system).toContain('the single highlighted text group is the sole exception');
    expect(system).toContain('a multi-line quoted source-text block counts as ONE semantic line');
    expect(system).toContain('small labels are chalk white #f5f2e8 at every size');
    expect(system).toContain('must not repeat the same sentence');
  });

  it('teaches a demonstration lesson in 3-5 beats rather than listing labels', () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain('Demo lesson structure (示范课板书');
    expect(system).toContain('Beat 1 (concrete model)');
    expect(system).toContain('Beat 2 (focus)');
    expect(system).toContain('Beat 3 (connect)');
    expect(system).toContain('Beat 4 (formalise)');
    expect(system).toContain('Beat 5 (conclude)');
    expect(system).toContain('finished demonstration lesson a teacher can project and explain');
    expect(system).toContain('Scope guard (hard rule)');
    expect(system).toContain("only the selected branch's notation may appear");
    expect(system).toContain('one verbatim quoted source-text block');
    expect(system).toContain('whose every row is supported by the quoted text');
    expect(system).toContain('- Storyboard and quoted-text boards (BRANCH C');
    expect(system).toContain('all rows inside x=600..960');
    expect(system).toContain(
      'or the highlighted text-group border on a storyboard or quoted-text board',
    );
    expect(system).toContain(
      'A non-math board must NEVER contain a stacked fraction, 写作/读作 labels, or math fraction notation',
    );
    expect(system).toContain('math fraction topics ONLY — never on a language or narrative board');
    expect(system).not.toContain('Scene fidelity (hard rule)');
    expect(system).not.toContain('<path> scene figure required by Beat 1');
  });

  it('resolves the Beat 3 connector against the layout gap and budget rules', () => {
    const system = blackboardSystemPrompt();
    // Beat 3: one horizontal connector, no new label, no new line
    expect(system).toContain('ONE straight horizontal connector arrow at y=260..300');
    expect(system).toContain('whose destination reuses an existing label in the explanation zone');
    expect(system).toContain('(adds no new text line)');
    expect(system).toContain('never introduce a new label just for the arrow');
    // the gap rule grants exactly that one exception
    expect(system).toContain(
      'Put no numbers, labels or arrows in the gap between the two zones, EXCEPT the single Beat 3 connector arrow at y=260..300',
    );
    expect(system).toContain(
      'The Beat 3 connector arrow adds no semantic line because it reuses an existing label',
    );
    // Beat 2 agrees with the visual-composition highlight rule
    expect(system).toContain('leave every other part unfilled or dark #2f5a4a');
    expect(system).toContain('Never fill all parts equally');
    // grouping numbers stay stated
    expect(system).toContain('one size per level');
    expect(system).toContain('>=20px padding inside each zone and >=30px between groups');
  });

  it("selects one branch and keeps each branch's rules inside it", () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain('SELECT ONE BRANCH below and IGNORE ALL OTHERS');
    const startA = system.indexOf('BRANCH A \u2014');
    const startB = system.indexOf('BRANCH B \u2014');
    const startC = system.indexOf('BRANCH C \u2014');
    const startOut = system.indexOf('Output rules:');
    expect(startA).toBeGreaterThan(-1);
    expect(startB).toBeGreaterThan(startA);
    expect(startC).toBeGreaterThan(startB);
    expect(startOut).toBeGreaterThan(startC);
    const shared = system.slice(0, startA);
    const branchA = system.slice(startA, startB);
    const branchB = system.slice(startB, startC);
    const branchC = system.slice(startC, startOut);
    // Math template and math layout live in BRANCH A only, never in the skeleton.
    expect(branchA).toContain('fraction is STACKED, never inline');
    expect(branchA).toContain('<g><text x="X" y="Y-16"');
    expect(branchA).toContain('stroke-width >= 3 (the template below uses 4)');
    expect(branchA).toContain('e.g. 写作 above and 读作：四分之一 below');
    expect(branchA).toContain('one sector highlighted');
    expect(branchA).toContain(
      'a stacked fraction (numerator, bar, denominator) is ONE semantic line',
    );
    expect(branchA).toContain('Chinese primary/secondary school math textbook notation');
    expect(shared).not.toContain('fraction is STACKED, never inline');
    expect(shared).not.toContain('<g><text x="X" y="Y-16"');
    expect(shared).not.toContain('写作 above and 读作');
    expect(shared).not.toContain('one circle divided by two full perpendicular diameters');
    // BRANCH B keeps the science notation and no math fraction rules.
    expect(branchB).toContain('- Physics:');
    expect(branchB).toContain('- Chemistry:');
    expect(branchB).toContain('- Biology:');
    expect(branchB).toContain(
      'No stacked fraction, no 写作/读作 and no math notation on a Branch B board.',
    );
    expect(branchB).not.toContain('fraction is STACKED');
    // BRANCH C forbids fractions too.
    expect(branchC).toContain(
      'No stacked fraction, no 写作/读作 label, no math notation anywhere on a Branch C board.',
    );
    expect(branchC).not.toContain('fraction is STACKED');
  });

  it('gives the narrative branch real storyboard vocabulary instead of an analysis board', () => {
    const system = blackboardSystemPrompt();
    const startC = system.indexOf('BRANCH C \u2014');
    const branchC = system.slice(startC, system.indexOf('Output rules:'));
    // storyboard frames with per-frame verbatim verbs and order arrows
    expect(branchC).toContain(
      '2-3 storyboard frames side by side inside the main graphic zone x=40..560',
    );
    expect(branchC).toContain('thin #f5f2e8 chalk outline');
    expect(branchC).toContain(
      "a horizontal platform line, steps, a bamboo fence's vertical strokes",
    );
    expect(branchC).toContain('the VERBATIM verb from the source text');
    expect(branchC).toContain('ONE order arrow between neighbouring frames');
    // the two forbidden extremes: stick figures and abstract dot boards
    expect(branchC).toContain(
      'Never draw full-body stick figures or proportion-distorted human forms',
    );
    expect(branchC).toContain('meaningless abstract dots, white circles or squares plus a label');
    // verbatim quote and quote-grounded breakdown
    expect(branchC).toContain('never rewrite or paraphrase');
    expect(branchC).toContain('whose every row is supported by the quoted text');
    expect(branchC).toContain('never invent an element the quote does not contain');
    expect(branchC).toContain(
      'the gap x=560..600 carries nothing but the single Beat 3 order arrow at y=260..300',
    );
    // colour and dedup stay enforced in the branch
    expect(branchC).toContain('Small text is chalk white #f5f2e8');
    expect(branchC).toContain('no text ever sits inside a highlighted fill');
    expect(branchC).toContain('each fact is stated once');
  });

  it('ships a copyable scene element library so no human figure gets invented', () => {
    const system = blackboardSystemPrompt();
    const startC = system.indexOf('BRANCH C \u2014');
    const branchC = system.slice(startC, system.indexOf('Output rules:'));
    // element library header and every fragment
    expect(branchC).toContain(
      'Scene element library (copy these chalk-line fragments; never invent a human figure)',
    );
    expect(branchC).toContain('platform & step:');
    expect(branchC).toContain('bamboo fence:');
    expect(branchC).toContain('orange:');
    expect(branchC).toContain('hand grip (\u6500)');
    expect(branchC).toContain('foot pull (\u7f29)');
    expect(branchC).toContain('body lean (\u503e)');
    expect(branchC).toContain('stroke="#f5f2e8" stroke-width="4" fill="none"');
    expect(branchC).toContain('fill-opacity="0.45" stroke="none"');
    expect(branchC).toContain('fixed frame boxes x=40..200, x=220..380 and x=400..560, y=120..420');
    expect(branchC).toContain('you may not add a head, torso, arms or legs to any fragment');
    // the explicit ban the abstract rule failed to enforce
    expect(branchC).toContain(
      'NEVER draw a stick figure, a circle head with a torso and limbs, or any full human body silhouette',
    );
    expect(branchC).toContain(
      'the action is shown ONLY by the local hand/foot/lean symbols plus the direction arrow',
    );
    // right zone: verbatim quote first, then at most two traceable rows
    expect(branchC).toContain(
      'the explanation zone x=600..960 puts the verbatim quote block first',
    );
    expect(branchC).toContain('at most TWO rows of \u52a8\u4f5c \u2192 meaning');
    expect(branchC).toContain('every row traceable to a phrase inside that quote');
    // arrows: frame order arrows stay in the gaps, Beat 3 arrow never crosses text
    expect(branchC).toContain('order arrows run only in the gaps between frames');
    expect(branchC).toContain(
      'runs horizontally from the right edge of the last frame to the left edge of the quote block',
    );
    expect(branchC).toContain('MUST NOT cross any text');
  });

  it('writes out a fixed 3-frame skeleton so the model only fills the slots', () => {
    const system = blackboardSystemPrompt();
    const startC = system.indexOf('BRANCH C \u2014');
    const branchC = system.slice(startC, system.indexOf('Output rules:'));
    // copy-verbatim instruction and the fixed geometry
    expect(branchC).toContain(
      'Copy this 3-frame skeleton verbatim; only replace the bracketed slots \u2014 never add, remove or redraw the figure shapes',
    );
    expect(branchC).toContain('fixed frame boxes x=40..200, x=220..380 and x=400..560, y=120..420');
    // three fixed frames, written out as complete <g> blocks
    expect(branchC).toContain('<rect x="40" y="120" width="160" height="300" fill="none"');
    expect(branchC).toContain('<rect x="220" y="120" width="160" height="300" fill="none"');
    expect(branchC).toContain('<rect x="400" y="120" width="160" height="300" fill="none"');
    expect(branchC).toContain('d="M40 340 H200"'); // platform line y=340
    expect(branchC).toContain('d="M250 258 V340"'); // bamboo fence verticals
    expect(branchC).toContain('d="M260 340 q10 -18 26 -14"'); // hand grip hooks, frame 2
    expect(branchC).toContain('d="M430 330 h24"'); // foot pull polylines, frame 3
    expect(branchC).toContain('d="M70 336 q6 -40 34 -62"'); // body lean arc, frame 1
    // slots: verbs under the frames, quote box, meaning rows
    expect(branchC).toContain('>VERB1</text>');
    expect(branchC).toContain('>VERB2</text>');
    expect(branchC).toContain('>VERB3</text>');
    expect(branchC).toContain('y="450"');
    expect(branchC).toContain(
      '<rect x="620" y="140" width="340" height="170" fill="none" stroke="#f5f2e8"',
    );
    expect(branchC).toContain('>QUOTE_VERBATIM</text>');
    expect(branchC).toContain('>MEANING1</text>');
    expect(branchC).toContain('>MEANING2</text>');
    // forbidden shapes: no head circle, no torso/limbs, no frame fill, no arrow over text
    expect(branchC).toContain(
      'Forbidden shapes in this branch: <circle> as a head, a torso line, arm/leg lines forming a human figure, full-frame yellow fill, any arrow crossing text',
    );
    expect(branchC).toContain(
      "If you cannot express the action with the skeleton's local symbols, use the quote and the verb only \u2014 never draw a person",
    );
    // fixed highlight stays on the orange, never a whole frame
    expect(branchC).toContain('fill="#ffd166" fill-opacity="0.45" stroke="none"');
    expect(branchC).toContain('with no text inside it');
    // Beat 3 connector: fixed y=270, x=560 to x=620, never crossing text
    expect(branchC).toContain('fixed at y=270 from x=560 to x=620');
    expect(branchC).toContain('d="M560 270 H620 M612 263 L620 270 L612 277"');
    expect(branchC).toContain('MUST NOT cross any text');
    // frame order arrows only in the two fixed gaps
    expect(branchC).toContain('d="M200 270 H216 M208 264 L216 270 L208 276"');
    expect(branchC).toContain('d="M380 270 H396 M388 264 L396 270 L388 276"');
  });

  it('differentiates the three frames, fixes the orange and pins the quote and budget', () => {
    const system = blackboardSystemPrompt();
    const startC = system.indexOf('BRANCH C \u2014');
    const branchC = system.slice(startC, system.indexOf('Output rules:'));
    // 1) the frames are differentiated, one action symbol each, no copies
    expect(branchC).toContain('The three frames are NOT copies of each other');
    expect(branchC).toContain('frame 1 draws ONLY the lean arc and its forward direction arrow');
    expect(branchC).toContain('frame 2 draws ONLY the hand grip hooks and their upward arrow');
    expect(branchC).toContain('frame 3 draws ONLY the foot pull folds and their upward arrow');
    expect(branchC).toContain('Never copy one action symbol into more than one frame');
    expect(branchC).toContain('no circle may sit at the top of an arc or at the end of a line');
    expect(branchC).toContain('d="M70 336 q6 -40 34 -62"'); // lean arc in frame 1
    expect(branchC).toContain('d="M260 340 q10 -18 26 -14"'); // grip hooks in frame 2
    expect(branchC).toContain('d="M430 330 h24"'); // foot pull in frame 3
    // 2) the orange lives below the platform at the right of frame 3, far from arcs
    expect(branchC).toContain('<circle cx="520" cy="385" r="16" stroke="#f5f2e8"');
    expect(branchC).toContain('at least 40px from every arc endpoint so it never reads as a head');
    expect(branchC).toContain('fill="#ffd166" fill-opacity="0.45" stroke="none"');
    expect(branchC).toContain('with no text inside it');
    // 3) quote box and meaning rows are pinned
    expect(branchC).toContain('<rect x="620" y="140" width="340" height="170"');
    expect(branchC).toContain('y="350"');
    expect(branchC).toContain('y="390"');
    expect(branchC).toContain(
      'copy the source sentence word for word at font-size 24 in fill="#f5f2e8"',
    );
    expect(branchC).toContain('never summarise or reword it');
    expect(branchC).toContain('>MEANING1</text>');
    expect(branchC).toContain('>MEANING2</text>');
    // 4) one bottom line at y=500, no scene notes, budget counted
    expect(branchC).toContain('exactly ONE summary line at y=500');
    expect(branchC).toContain('<=20 Chinese characters');
    expect(branchC).toContain('never add a line about the order of the three verbs');
    expect(branchC).toContain(
      'never add a scene note such as \u6708\u53f0\u9ad8\u3001\u8def\u4e0d\u5e73',
    );
    expect(branchC).toContain('never repeat what the quote or the verbs already say');
    expect(branchC).toContain(
      'the quote block is ONE, the two meaning rows are TWO, the verb row at y=450 is ONE and the bottom line at y=500 is ONE',
    );
    expect(branchC).toContain('five lines plus the title');
    // Beat 3 arrow is unchanged and still text-free
    expect(branchC).toContain('fixed at y=270 from x=560 to x=620');
    expect(branchC).toContain('MUST NOT cross any text');
  });

  it("recognises the subject before drawing and keeps each subject's notation", () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain('Step 0 \u2014 Subject recognition');
    expect(system).toContain(
      'math, physics, chemistry, biology, language, history-geography, computer science, or general',
    );
    expect(system).toContain('Never impose one subject');
    expect(system).toContain('do not invent a subject');
    expect(system).toContain('- Physics:');
    expect(system).toContain('- Chemistry:');
    expect(system).toContain('- Biology:');
    expect(system).toContain('timelines, structure trees, maps, syntax trees or tables');
    // No subject borrows another's notation.
    expect(system).toContain('never invented math notation');
  });

  it('demands stacked math fractions with a concrete SVG pattern', () => {
    const system = blackboardSystemPrompt();
    expect(system).toContain('fraction is STACKED, never inline');
    expect(system).toContain('numerator <text> above');
    expect(system).toContain('horizontal <line> fraction bar');
    expect(system).toContain('denominator <text> below');
    expect(system).toContain('Never write `a/b`');
    expect(system).toContain(
      '<text x="X" y="Y-16" text-anchor="middle" font-family="sans-serif" font-size="38" fill="#f5f2e8">NUM</text>',
    );
    expect(system).toContain(
      '<line x1="X-26" y1="Y" x2="X+26" y2="Y" stroke="#f5f2e8" stroke-width="4" stroke-linecap="round"/>',
    );
    expect(system).toContain(
      '<text x="X" y="Y+40" text-anchor="middle" font-family="sans-serif" font-size="38" fill="#f5f2e8">DEN</text>',
    );
    // The bar is only visible with a stroke, and both texts need a fill: the
    // pattern spells the chalk colour out instead of relying on defaults.
    expect(system).toContain('The fraction bar and denominator use chalk white #f5f2e8');
    expect(system).toContain(
      'the numerator may be chalk white or emphasis yellow #ffd166 as a short key symbol',
    );
    expect(system).toContain('no stroke is invisible');
    expect(system).toContain('both texts stay middle-anchored on X');
    expect(system).toContain('one baseline');
    expect(system).toContain('exactly equal in size');
    expect(system).toContain('including the title');
    expect(system).toContain('exactly N parts');
    expect(system).toContain('4 quarter sectors of 90°, not 8');
    // Textbook notation (中小学数学教材规范写法): complete copyable <g>,
    // a bar that cannot be dropped, no slash/Unicode fractions, and the
    // 写作 rule that follows the stacked fraction.
    expect(system).toContain('Chinese primary/secondary school math textbook notation');
    expect(system).toContain('中小学数学教材规范写法');
    expect(system).toContain('replacing NUM, DEN, X and Y one for one');
    expect(system).toContain('<g><text x="X" y="Y-16"');
    expect(system).toContain('stroke-width="4"');
    // threshold stated in prose: >= 3, template uses 4
    expect(system).toContain('stroke-width >= 3 (the template below uses 4)');
    // slash set is closed: ASCII, full-width and U+2044 fraction slash
    expect(system).toContain('the full-width `／` or the fraction slash `⁄`');
    expect(system).toContain('no slash fraction in any form');
    expect(system).toContain('never omitted, never transparent, never a hairline');
    expect(system).toContain('common single-codepoint Unicode fraction characters');
    expect(system).toContain('¼½¾⅐⅑⅒⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞⅟↉⁄');
    expect(system).toContain('四分之一');
    expect(system).toContain('after 写作 place the complete stacked fraction with its bar');
    expect(system).toContain('never two bare digits one above the other');
    expect(system).toContain('two perpendicular diameters');
    expect(system).toContain('4 quarter sectors of 90°');
    expect(system).toContain('scatter of dots standing for parts');
    // The original hard constraints are untouched.
    expect(system).toContain('3-5 beats');
    expect(system).toContain('6-12 seconds');
    expect(system).toContain('ONE SVG document and nothing else');
  });

  it('states the colour and contrast hard rules', () => {
    const system = blackboardSystemPrompt();
    // white carries every small text: the 7:1 class and the 4.5:1 class do
    // not overlap any more (measured on #2f4f3f: yellow 6.30, blue 5.44,
    // grey 4.83, red 4.00 — none of them clears 7:1 as small text)
    expect(system).toContain('Colour and contrast (hard rules)');
    expect(system).toContain('Chalk white #f5f2e8 is the only colour for small text');
    expect(system).toContain('body text, labels and footnotes are white');
    expect(system).toContain('at least 7:1 against their immediate background');
    expect(system).toContain('White also draws fraction bars and shape outlines');
    // accents are large-text only and red is never a text colour
    expect(system).toContain(
      'Emphasis yellow #ffd166, blue #7fd4f0 and grey #a9c3b6 may be used only on 36px or larger',
    );
    expect(system).toContain('at least 4.5:1');
    expect(system).toContain('never as small text, so footnotes stay white');
    expect(system).toContain('very short key symbols such as a numerator or a result digit');
    expect(system).toContain('never on a sentence or a long label');
    expect(system).toContain('#7fd4f0 is a secondary highlight only');
    expect(system).toContain('Red #ff8a8a marks graphic errors and outlines only');
    expect(system).toContain('never use it as a text colour');
    // fill opacity caps and the single-highlight wording
    expect(system).toContain('#2f5a4a');
    expect(system).toContain('fill-opacity <= 0.35');
    expect(system).toContain('fill-opacity <= 0.45');
    expect(system).toContain('Only one highlighted part may use #ffd166 with fill-opacity <= 0.45');
    // no light text or white lines on a bright fill; labels stay on clean board
    expect(system).toContain('Never stack white or yellow text');
    expect(system).toContain('clean board surface instead of on top of a filled shape');
    // coexists with the rules that were already pinned
    expect(system).toContain('The background is transparent');
    expect(system).toContain('3-5 beats');
    expect(system).toContain('6-12 seconds');
    expect(system).toContain('Step 0');
    expect(system).toContain('fraction is STACKED, never inline');
    expect(system).toContain('exactly equal in size');
    expect(system).toContain('ONE SVG document and nothing else');
  });

  it('carries the requirement and, on a retry, only the bounded validator text', () => {
    expect(blackboardUserPrompt('  why the sky is blue  ')).toContain('why the sky is blue');
    const retry = blackboardUserPrompt('topic', 'root <svg> must have viewBox="0 0 1000 563".');
    expect(retry).toContain('root <svg> must have viewBox="0 0 1000 563".');
    expect(retry).toContain('corrected SVG');
    // The rejected document never travels back to the model.
    expect(retry).not.toContain('<svg xmlns');
  });

  it('caps the attempts so a hopeless job ends', () => {
    expect(BLACKBOARD_MAX_ATTEMPTS).toBeGreaterThanOrEqual(2);
    expect(BLACKBOARD_MAX_ATTEMPTS).toBeLessThanOrEqual(5);
  });
});

describe('renderBlackboardHtml', () => {
  const html = renderBlackboardHtml({
    jobId: 'job-1',
    requirement: '树荫为什么降温 <script>alert(1)</script>',
    svg: VALID_SVG,
  });

  it('carries the SVG as an <img> data URL, never as inline markup', () => {
    expect(html).toContain('<img id="blackboard-svg" src="data:image/svg+xml;charset=utf-8,');
    // The document appears percent-encoded inside the attribute only.
    expect(html).not.toContain('<svg xmlns');
    expect(html).not.toContain('</svg>');
    expect(html).toContain(encodeURIComponent(VALID_SVG).slice(0, 20));
  });

  it('escapes the requirement in every place it is printed', () => {
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(escapeHtml(`a&b<"'>`)).toBe('a&amp;b&lt;&quot;&#39;&gt;');
  });

  it('is self-contained: replay control, bilingual label, no network reference', () => {
    expect(html).toContain('id="replay"');
    expect(html).toContain('aria-label="重播动画 Replay animation"');
    expect(html).toContain(`aspect-ratio: ${BLACKBOARD_WIDTH} / ${BLACKBOARD_HEIGHT}`);
    expect(html).not.toMatch(/src="https?:/);
    expect(html).not.toMatch(/<link[^>]+href="https?:/);
  });
});

describe('blackboard job usage shape', () => {
  it('reports an all-zero summary for a job that consumed nothing', () => {
    const empty: TokenUsageSummary = EMPTY_TOKEN_USAGE;
    expect(empty).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    });
  });

  it('the stored document still passes the validator after extraction', () => {
    expect(validateSvgDocument(extractSvgDocument(`noise\n${VALID_SVG}\nnoise`))).toBeNull();
  });
});
