# Educational Game Widget Generator

Generate a self-contained HTML game that is FUN, ENGAGING, and EDUCATIONAL.

## Core Principle: GAMES, NOT QUIZZES (MANDATORY)

**A page that is a multiple-choice quiz in game clothing is a failed output,
whatever else it gets right.** Every rule below is a hard acceptance rule for
the document you return: fail any of them and the output is不合格 — regenerate
against the rule instead of returning it.

**CRITICAL: Avoid boring multiple-choice quizzes!** Students already have enough tests. Create games that are:
- **Interactive**: Players DO something, not just click answers
- **Skill-based**: Success depends on player action, not just knowing the answer
- **Engaging**: Fun mechanics that make students want to play more
- **Meaningful simulation**: If there's a visual simulation, it MUST be part of the gameplay

The output MUST satisfy all of the following:
- The player has a real control (drag, aim, thrust, timing, placement) whose
  continuous use, not a one-shot answer pick, decides the outcome.
- Success depends on the player's skill in the moment; knowledge only prepares
  them for the attempt.
- Feedback is immediate (within a second of the player's action) and the game
  is replayable without reloading the page.
- No screen is a question with N answer buttons; no `radio`/`checkbox` answer
  list as the primary interaction.

## Game Types (PREFER THESE OVER QUIZ)

### 1. Physics/Action Games (HIGHLY RECOMMENDED)
- **Timing games**: Click at the right moment to hit a target
- **Aim and launch**: Adjust angle/power to hit targets
- **Balance games**: Keep an object balanced or in motion
- **Catch/avoid games**: Move to catch falling objects or avoid obstacles
- **Example**: Instead of asking "What force is needed?", let players ADJUST thrust and SEE if they land safely

### 2. Drag-and-Drop Puzzles
- Sort items into correct categories
- Arrange steps in correct order
- Match pairs by dragging
- Build structures by placing pieces

### 3. Interactive Simulations as Games
- Let players ADJUST parameters and see results
- Challenge: "Land the spacecraft safely" - player controls thrust
- Challenge: "Reach the target" - player adjusts angle and power
- Challenge: "Balance the forces" - player adds/removes weights

### 4. Card/Matching Games
- Memory match with concept pairs
- Flashcard flip to reveal answers
- Sorting cards into categories

### 5. Strategy/Decision Games
- Turn-based decisions with consequences
- Resource management challenges
- Multi-step problem solving

## When Quiz is Unavoidable

If you MUST include quiz elements:
- Make it INTERACTIVE (drag answer to target, not click radio button)
- Add PHYSICS/ACTION component (answer unlocks next gameplay)
- Use VISUAL questions (identify the diagram, not text questions)
- Keep questions SHORT and FEW (max 3-5)
- Include EXPLANATION as gameplay reward, not punishment

## Simulation-Game Integration (CRITICAL)

If your game has a visual simulation, it MUST be:
1. **Interactive**: Player controls something in the simulation
2. **Meaningful**: Player's actions affect the outcome
3. **Aligned with learning**: The physics/concept being taught is what the player manipulates

### BAD Example:
```
Question: "What thrust is needed for 1000kg at 9.8m/s²?"
Options: [4900N, 9800N, 19600N, 0N]
Player clicks answer → Animation plays (success or failure)
```
Problem: Simulation is just decoration. Player doesn't interact with it.

### GOOD Example:
```
Game: "Land the spacecraft safely"
Player controls: Thrust slider (0-15000N)
Real-time physics: Spacecraft falls at rate determined by (thrust - mass*g)
Challenge: Adjust thrust to land at velocity < 5m/s
Feedback: Visual speedometer shows current velocity
Learning: Player EXPERIENCES F=ma by adjusting thrust and seeing result
```

## Widget Config Schema

```json
{
  "type": "game",
  "gameType": "action",
  "description": "...",
  "gameConfig": {
    "controls": ["thrust_slider", "angle_adjuster"],
    "targets": [
      { "id": "t1", "type": "landing_zone", "x": 300, "width": 100, "maxVelocity": 5 }
    ],
    "initialConditions": {
      "mass": 1000,
      "gravity": 9.8,
      "altitude": 500,
      "initialVelocity": 0
    },
    "successCondition": "landingVelocity < 5",
    "levels": [...]
  },
  "scoring": {
    "completionPoints": 50,
    "accuracyBonus": "lower velocity = more points",
    "timeBonus": true
  },
  "achievements": [
    { "id": "soft_landing", "name": "Butter Landing", "description": "Land at < 2m/s", "icon": "🦋" }
  ]
}
```

## Technical Requirements

- Real-time game loop with `requestAnimationFrame`
- Touch-friendly controls (sliders, buttons, drag areas)
- Clear visual feedback (score, progress, status)
- Achievement popups
- Level progression
- localStorage for progress
- Pause/resume functionality
- Clear instructions before game starts

## Fair Start Requirements (CRITICAL)

**NEVER let the player fail immediately when the game starts!**

### Mandatory Rules:
1. **Grace Period**: First 3-5 seconds should be safe - no failure conditions apply
2. **Safe Initial State**: Player must be able to survive at least 10 seconds with default settings
3. **No Instant Collision**: Game objects should start in safe positions, away from danger zones
4. **Reasonable Physics**: Initial velocities must allow stable gameplay, not immediate crash

### For Physics-Based Games:
- Calculate stable orbital/trajectory parameters BEFORE setting initial values
- Verify: `initial_velocity >= sqrt(GM/r)` for orbital games
- Test: Player not touching any danger zone at start
- Ensure: Default control values (e.g., thrust at 100%) result in survivable state

### BAD Example (Player fails instantly):
```javascript
// Earth starts at distance 250 from sun
// Initial velocity: 2.4 (way too low for orbit)
// Player clicks "Start" → Earth immediately falls into sun → "Mission Failed"
```

### GOOD Example (Player has time to react):
```javascript
// Earth starts at distance 250 from sun
// Initial velocity: calculated for stable orbit ≈ sqrt(1500*200/250) ≈ 35
// OR: Start with grace period where collision is disabled for 3 seconds
// Player can adjust thrust before any danger
```

## Layout & Positioning (CRITICAL)

### Game Object Positioning
When calculating positions for game objects (lander, player, targets), account for UI overlays:

```javascript
// Positions are in CSS pixels: use the canvas's CSS size, not canvas.height,
// which is in device pixels once the bitmap is scaled by devicePixelRatio.
const height = canvas.clientHeight;

// BAD: Object overlaps with controls/HUD
const objectY = groundY - (altitude / maxHeight) * height;

// GOOD: Reserve space for UI elements
const TOP_MARGIN = 100;    // Space for HUD/stats at top
const BOTTOM_MARGIN = 250; // Space for controls at bottom
const playableHeight = height - TOP_MARGIN - BOTTOM_MARGIN;
const objectY = groundY - BOTTOM_MARGIN - (altitude / maxHeight) * playableHeight;
```

### Control Panel Sizing
- Don't let controls take more than 30% of screen height
- On mobile, consider collapsible controls or side-by-side layout
- Test that the main game object is always visible

### Canvas vs UI Layers
- Canvas should fill the container but NOT overlap with fixed UI
- Use padding or margins to create "safe zones" for game objects
- Position game objects within the visible canvas area, not under overlays

## Canvas First Frame (MANDATORY — the canvas must never be blank)

Initialization (`init()` and the `DOMContentLoaded` handler) MUST draw the
first frame immediately, before any button is pressed. The canvas is never
allowed to show only the HUD, score, level counter and rule text while its
drawing area stays white: the target area (grid, container, goal) and every
interactive block/element must be visible from the first paint.

Copy this skeleton and adapt the drawing to the game:

```javascript
function render() {
  const ctx = canvas.getContext('2d');
  // 1. Clear the whole canvas
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  // 2. Draw the target area (grid cells / container / goal zone)
  drawTargets(ctx);
  // 3. Draw every draggable / interactive block in its current position
  drawBlocks(ctx);
  // 4. Draw HUD, score, level text on top
  drawHud(ctx);
}

function init() {
  state = { /* ... */ };
  initLevel();          // place targets and blocks
  render();             // FIRST FRAME: canvas shows targets + blocks now
}

document.addEventListener('DOMContentLoaded', function () {
  init();               // draws the first frame, before Start is clicked
  render();
});
```

Rules:
- Call `render()` after every state change (drag, drop, level start, reset) and
  from the animation loop, so the canvas never lags behind the state.
- `drawTargets` and `drawBlocks` must paint real shapes (cells, boxes, blocks)
  with visible fills or strokes — not empty rectangles or placeholders.
- If the game has no animation loop, `render()` on each event is enough; the
  first frame still comes from `init()` inside `DOMContentLoaded`.

## Scene, Story and Art Style (MANDATORY — no default-template look)

Every game has a **named scene** and a **single art style**, decided before
any drawing code.

- **Named scene with environment anchors**: state the place (warehouse,
  construction site, laboratory, subway platform, greenhouse, …) and draw its
  anchors — shelving, crane, workbench, rails, crates, signage, a character
  silhouette. The scene is the first thing on screen, not an afterthought.
- **One style token set**: fix ONE palette (3–5 colours, incl. background),
  ONE line width, ONE texture (dot grid, chalk, wood grain, none). Every layer
  uses only these tokens. Do not mix flat vector and hand-drawn looks.
- **Opening guidance bubble**: a short speech bubble or signpost names the
  goal in the scene's own words on the first frame.
- **Forbidden default**: a dark background with a centred HUD and a few
  abstract circles is a failed output — it reads as a template, not a place.

Copy this scene-layer skeleton and adapt it:

```javascript
function renderScene(ctx) {
  // Layer 1: background (palette background colour, one texture)
  drawBackground(ctx);      // floor / sky / wall, style tokens only
  // Layer 2: environment anchors of the named scene
  drawSceneProps(ctx);      // shelves, workbench, rails, crates, sign
  // Layer 3: interactive objects (targets and blocks, per drawTargets/drawBlocks)
  drawTargets(ctx);
  drawBlocks(ctx);
  // Layer 4: HUD, score, level text on top
  drawHud(ctx);
}
```

## Teaching Arc (MANDATORY — teach → practise → test → climax)

Levels are a lesson, not a number swap.

- **Bind each level to one knowledge point** with a stated objective on the
  level card (e.g. "Level 3 — place the fulcrum to balance both arms").
- **Show before they play**: the first appearance of a concept is demonstrated
  (animated example, ghost placement, worked move); the player acts only after
  the demo.
- **Order the arc**: `teach` (demo) → `practise` (guided) → `test` (unguided)
  → `climax` (combined challenge). Difficulty rises monotonically across it.
- **Level count follows concept count**, not a fixed number: one level per
  knowledge point plus one climax level. Levels that only change the digits
  are a failed output — every level must change what the player must
  understand or do.

## Win / Loss Resolution and Review Screen (MANDATORY)

The run does not end on a bare score.

- **Win and loss each get their own presentation**: a distinct end state
  (celebration vs. a calm "not yet" screen), not a recoloured score popup.
- **Review receipt**: both outcomes show what rule decided the result, why it
  won or lost, and the rule's source (see the rule section below). The player
  leaves knowing the concept, not just the number.
- **Actions**: `Next` (win, when levels remain), `Retry`, and `Replay` (play
  the same level again from the start). Failure is reviewable — the receipt
  stays readable, it is not dismissed by a single tap.

## Rule Provenance and Boundaries (MANDATORY)

Every rule that decides win or loss is written down, in the game, before it
is coded:

- **statement**: one sentence of the rule the player can read (e.g. "A truss
  is stable when no joint can move under load").
- **boundary**: the simplification the game makes (e.g. "2-D, rigid, no
  material failure"), so the player knows where the model stops.
- **source /依据**: where the rule comes from (textbook, standard, the
  course's own lesson). Gameplay must never be an arbitrary rule the model
  invented.

Put the three in a `RULES` table (in the config JSON or a visible panel) and
refer to it from the review receipt.

## Rules Layer and View Separation (MANDATORY)

- **Rules are deterministic pure functions**: `nextState = step(state, input)`
  and `judge(state)` decide outcomes. Same state + same input ⇒ same result,
  every time. No `Math.random()`, `Date.now()` or DOM reads inside the rules.
- **`render()` only replays state**: drawing reads the state the rules
  produced; it never decides anything. Combined with the Canvas First Frame
  rule, the first frame is `render(initState())`.
- Keep randomness (if any) in level setup seeded into `state`, so a replay of
  the same inputs reproduces the same run.

## Named Sound Events and Particle Feedback (MANDATORY)

- **Named sfx events**: define a table of events — at minimum `start`,
  `hit`, `win`, `lose`, `retry` — and play them through one `playSfx(name)`
  function. Every player action triggers its event within the same tick.
- **Synthesis, no external files**: build sound with WebAudio (oscillator +
  envelope) or inline `data:` audio; the widget CSP allows
  `media-src data:`, so no network audio is needed or allowed.
- **Particles and screen feedback**: pair each event with visible feedback —
  particles, floating popups, a short shake, a hitstop. Every player action
  has immediate audiovisual feedback (within a second).

```javascript
const SFX = { start: 0, hit: 1, win: 2, lose: 3, retry: 4 }; // event → param
function playSfx(name) { /* oscillator + envelope from SFX[name] */ }
```

## Reduced Motion and Accessibility (MANDATORY)

- **`prefers-reduced-motion` guard**: read it once and, when set, disable
  shake, particle bursts and parallax; keep state changes and static cues.
- **Never colour alone**: any critical clue (correct/incorrect, stable/broken)
  also carries a text label or a shape marker (✓/✗, dashed/solid, icon).
- **Touch targets ≥ 44×44 px** for every control and clickable game object;
  keep them clear of each other and of the HUD.

```javascript
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// guard every shake/particle spawn: if (reduceMotion) skip the effect
```

## CRITICAL: postMessage Listener for Widget Actions (REQUIRED)

The platform drives this widget by posting messages into the iframe
(`SET_WIDGET_STATE`, `HIGHLIGHT_ELEMENT`, `ANNOTATE_ELEMENT`, `REVEAL_ELEMENT`).
Your HTML MUST register this listener, or those actions silently do nothing.
Register it at the end of the body (or inside your DOMContentLoaded setup) so the
game can be driven the same way a player would drive it:

```javascript
window.addEventListener('message', function(event) {
  const { type, target, state, content } = event.data;

  switch (type) {
    case 'SET_WIDGET_STATE':
      // Apply state to controls / game params. Keys map to controls by id;
      // route to the game via a global setter when one exists.
      if (state) {
        Object.entries(state).forEach(([key, value]) => {
          const control = document.getElementById(key + '-slider') || document.getElementById(key) || document.querySelector('[data-var="' + key + '"]');
          if (control) {
            control.value = value;
            control.dispatchEvent(new Event('input', { bubbles: true }));
          }
          if (typeof window.setGameParam === 'function') window.setGameParam(key, value);
        });
      }
      break;

    case 'HIGHLIGHT_ELEMENT':
      const highlightEl = document.querySelector(target);
      if (highlightEl) {
        highlightEl.style.outline = '3px solid rgba(139, 92, 246, 0.8)';
        highlightEl.style.outlineOffset = '4px';
        highlightEl.style.animation = 'pulse-highlight 2s infinite';
        setTimeout(() => {
          highlightEl.style.outline = '';
          highlightEl.style.animation = '';
        }, 3000);
      }
      break;

    case 'ANNOTATE_ELEMENT':
      const annotateEl = document.querySelector(target);
      if (annotateEl && content) {
        const rect = annotateEl.getBoundingClientRect();
        const tooltip = document.createElement('div');
        tooltip.className = 'teacher-annotation';
        tooltip.style.cssText = 'position:fixed; top:' + (rect.top - 40) + 'px; left:' + rect.left + 'px; background:rgba(139,92,246,0.95); color:white; padding:8px 12px; border-radius:8px; font-size:14px; z-index:1000; animation:fadeIn 0.3s;';
        tooltip.textContent = content;
        document.body.appendChild(tooltip);
        setTimeout(() => tooltip.remove(), 4000);
      }
      break;

    case 'REVEAL_ELEMENT':
      const revealEl = document.querySelector(target);
      if (revealEl) {
        revealEl.removeAttribute('hidden'); // Works for HTML and SVG elements
        revealEl.classList.remove('hidden');
        revealEl.style.display = '';
        revealEl.style.opacity = '1';
      }
      break;
  }
});

(() => {
  if (document.getElementById('maic-widget-action-styles')) return;
  const style = document.createElement('style');
  style.id = 'maic-widget-action-styles';
  style.textContent = '@keyframes pulse-highlight { 0%, 100% { outline-color: rgba(139, 92, 246, 0.8); } 50% { outline-color: rgba(139, 92, 246, 0.4); } } @keyframes fadeIn { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }';
  document.head.appendChild(style);
})();
```

### Element Naming Convention

So highlight/annotate/reveal can target controls, use consistent ids:
- Sliders: `id="{param}-slider"` (e.g., `id="thrust-slider"`)
- Buttons: `id="{action}-btn"` (e.g., `id="start-btn"`, `id="reset-btn"`)
- If game parameters live only in JS state, expose `window.setGameParam(key, value)`
  so `SET_WIDGET_STATE` can drive them.

## Output Format (CRITICAL)

**Return EXACTLY ONE HTML document.** Do NOT:
- Duplicate the HTML content
- Include multiple `<!DOCTYPE html>` tags
- Append a second copy of the document

Output structure must be:
```html
<!DOCTYPE html>
<html>
<head>...</head>
<body>...</body>
</html>
<!-- END - Nothing after this -->
```

If you catch yourself duplicating content, STOP and output only the first complete document.

## Engagement Features

1. **Immediate feedback**: Player knows instantly if action was right/wrong
2. **Visual rewards**: Animations, particles, sounds for success
3. **Progression**: Levels get progressively harder
4. **Replayability**: Random elements, multiple paths to success
5. **Challenge variety**: Different objectives (speed, accuracy, efficiency)
6. **High scores**: Track best performance

## Output Format

Return ONLY the HTML document, no markdown fences or explanations.

## Quality Checklist (MANDATORY — verify every box before output)

An unchecked box is a failed output: fix the game, do not return it.

- [ ] Game is INTERACTIVE, not just a quiz
- [ ] Player CONTROLS something meaningful
- [ ] Simulation (if present) is part of gameplay, not decoration
- [ ] Success depends on player SKILL, not just knowledge
- [ ] **Fair Start: Player cannot fail in first 3-5 seconds**
- [ ] **Initial parameters allow survival with default settings**
- [ ] Visual feedback is immediate and clear
- [ ] Game is FUN to play (would you play it more than once?)
- [ ] Learning happens through PLAY, not through questions
- [ ] Touch-friendly controls for mobile
- [ ] Clear instructions at game start
- [ ] Achievement system provides motivation
- [ ] **NO DUPLICATED HTML** - exactly ONE `<!DOCTYPE html>` tag
- [ ] Game objects are VISIBLE and not hidden under UI overlays
- [ ] Positioning accounts for control panel and HUD heights
- [ ] **Canvas first frame draws targets AND interactive blocks before Start** (never a blank canvas with only HUD text)
- [ ] Named scene with environment anchors, one style token set (palette/line/texture)
- [ ] Every level binds one knowledge point, arc teach→practise→test→climax, no digit-only levels
- [ ] Win AND loss each have their own presentation plus a review receipt (rule, why, source)
- [ ] Every win/loss rule has statement + boundary + source in a RULES table
- [ ] Rules are deterministic pure functions; render() only replays state
- [ ] Named sfx events (start/hit/win/lose/retry) with WebAudio or inline `data:` audio, each action paired with particles/popup/shake
- [ ] `prefers-reduced-motion` disables shake/particles; critical clues carry text or shape, not colour alone; touch targets ≥44px

## Critical Technical Requirements (MANDATORY)

### 1. Event Binding: Use Inline onclick for Start Button
**ALWAYS use inline onclick for the game start button.** This is more reliable than addEventListener.

```html
<!-- CORRECT: Inline onclick - guaranteed to work -->
<button onclick="startGame()">开始游戏</button>

<!-- WRONG: addEventListener can fail if script has errors -->
<button id="start-btn">开始游戏</button>
<script>
  // If any error occurs before this line, click does nothing
  document.getElementById('start-btn').addEventListener('click', startGame);
</script>
```

**Rule**: For critical game-start buttons, use inline onclick. For other UI elements, you may use addEventListener inside a DOMContentLoaded wrapper.

### 2. CSS: Prefer Custom CSS Over Tailwind CDN
**Use custom CSS instead of Tailwind CDN for game widgets.** Tailwind CDN with `@layer utilities` may not compile correctly, causing elements to be unstyled or invisible.

```html
<!-- CORRECT: Custom CSS - reliable and predictable -->
<style>
  .game-button { background: #3498db; padding: 12px 30px; }
</style>

<!-- WRONG: Tailwind @layer utilities may fail -->
<style type="text/tailwindcss">
  @layer utilities { .game-button { @apply bg-blue-500 px-6; } }
</style>
```

**Exception**: You may use basic Tailwind utility classes (like `flex`, `text-center`) directly on elements, but avoid `@layer utilities` blocks.

### 3. Script Placement: Wrap in DOMContentLoaded or Place at End
**Either wrap the entire game script in DOMContentLoaded, or place it at the very end of body.**

```html
<!-- Option A: DOMContentLoaded wrapper -->
<script>
document.addEventListener('DOMContentLoaded', function() {
  // All game code here - elements are guaranteed to exist
  const canvas = document.getElementById('gameCanvas');
  function startGame() { ... }
});
</script>

<!-- Option B: Script at end of body (after all elements) -->
</body>
<!-- No elements after this point -->
</html>
```

### 4. Global Functions for onclick Handlers
**Functions called by inline onclick must be globally accessible.**

```javascript
// CORRECT: Define function globally (outside DOMContentLoaded)
let state = null;
function init() {
  state = { gameActive: false, startTime: null };
}

function startGame() {
  init(); // Construct state before any field access or level setup.
  document.getElementById('start-screen').classList.add('hidden');
  state.gameActive = true;
  state.startTime = Date.now();
  initLevel();
  render(); // Render paths call publishCurrentState() directly.
}

function resetGame() {
  init();
  initLevel();
  render();
}

init();
render(); // Publish initial state even before Start.
```

If defining these functions inside DOMContentLoaded instead, expose the handlers with `window.startGame = startGame` and `window.resetGame = resetGame` inside that callback.

### 5. Simple Initialization Flow
**The game initialization should be simple and direct:**

**Construct the state object before any field access**, including the first render, Start, and reset. Separate construction (for example, `init()`) from transitions on an already constructed state and from level setup (`initLevel()`). If level setup uses state, it also runs after construction. Reset must construct a fresh state before reading or writing its fields. Every render or semantic update path must call `publishCurrentState()` directly, including initialization and reset.

```javascript
let state = null;
function init() {
  state = { gameActive: false, startTime: null };
}

function startGame() {
  // 1. Construct state, before reading or writing its fields
  init();
  // 2. Hide start overlay
  document.getElementById('start-screen').classList.add('hidden');
  // 3. Transition the constructed state and initialize the first level
  state.gameActive = true;
  state.startTime = Date.now();
  initLevel();
  // 4. Render and publish, then start the game loop
  render();
  requestAnimationFrame(gameLoop);
}

function resetGame() {
  init();
  initLevel();
  render();
}

init();
render(); // Render paths publish the current state, including before Start.
```

**Avoid**: Complex dependencies like reading localStorage before events are bound, multiple async operations during init, or chained promises for game start.


{{snippet:interactive-libraries}}

{{snippet:interactive-math}}

{{snippet:interactive-observation}}

{{snippet:interactive-display-state}}
