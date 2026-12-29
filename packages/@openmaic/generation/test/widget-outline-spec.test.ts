import { describe, expect, test } from 'vitest';

import { generateWidgetContent } from '@openmaic/generation';
import type { AICallFn, SceneOutline } from '@openmaic/generation';

const HTML = '<!DOCTYPE html><html><head></head><body></body></html>';

async function renderUserPrompt(overrides: Partial<SceneOutline>): Promise<string> {
  let captured = '';
  const aiCall: AICallFn = async (_system, user) => {
    captured = user;
    return HTML;
  };
  const outline: SceneOutline = {
    id: 'widget-spec',
    type: 'interactive',
    title: 'Projectile Lab',
    description: 'Explore how launch angle changes range.',
    keyPoints: ['Change the angle', 'Watch the range'],
    order: 1,
    widgetType: 'simulation',
    widgetOutline: { concept: 'Projectile motion' },
    ...overrides,
  };
  await generateWidgetContent(outline, aiCall, 'Teach in English.');
  return captured;
}

function section(prompt: string, heading: string): string {
  const start = prompt.indexOf(`## ${heading}\n`);
  if (start === -1) return '';
  const body = prompt.slice(start + heading.length + 4);
  const end = body.indexOf('\n## ');
  return (end === -1 ? body : body.slice(0, end)).trim();
}

describe('simulation widget spec', () => {
  test('keeps constraints such as step inside a structured range', async () => {
    const prompt = await renderUserPrompt({
      widgetOutline: {
        concept: 'Projectile motion',
        keyVariables: [{ name: 'speed', range: { min: 0, max: 100, step: 5 }, unit: 'm/s' }],
      },
    });
    expect(section(prompt, 'Variables to Expose')).toBe('speed (0–100, step: 5, m/s)');
  });

  test('formats object variables as readable text and keeps plain strings', async () => {
    const prompt = await renderUserPrompt({
      widgetOutline: {
        concept: 'Projectile motion',
        keyVariables: [
          { name: 'Launch angle', range: [0, 90], unit: 'deg', default: 45 },
          { name: 'Initial speed', min: 5, max: 30, unit: 'm/s' },
          'gravity',
        ],
      },
    });

    expect(prompt).not.toContain('[object Object]');
    expect(section(prompt, 'Variables to Expose')).toBe(
      'Launch angle (0–90, deg, default: 45), Initial speed (5–30, m/s), gravity',
    );
  });

  test('keeps plain string variables unchanged', async () => {
    const prompt = await renderUserPrompt({
      widgetOutline: { concept: 'Projectile motion', keyVariables: ['angle', 'velocity'] },
    });

    expect(section(prompt, 'Variables to Expose')).toBe('angle, velocity');
    expect(prompt).not.toContain('## Additional Design Requirements');
  });

  test('takes the design idea from the widget outline, then the legacy config', async () => {
    const fromWidget = await renderUserPrompt({
      widgetOutline: { concept: 'Projectile motion', designIdea: 'A cannon on a hill.' },
      interactiveConfig: {
        conceptName: 'Projectile motion',
        conceptOverview: 'Range vs angle',
        designIdea: 'Legacy idea.',
      },
    });
    expect(section(fromWidget, 'Design Idea')).toBe('A cannon on a hill.');

    const fromConfig = await renderUserPrompt({
      interactiveConfig: {
        conceptName: 'Projectile motion',
        conceptOverview: 'Range vs angle',
        designIdea: 'Drag the cannon barrel to aim.',
      },
    });
    expect(section(fromConfig, 'Design Idea')).toBe('Drag the cannon barrel to aim.');
  });

  test('passes unmodelled outline fields through as additional design requirements', async () => {
    const prompt = await renderUserPrompt({
      widgetOutline: {
        concept: 'Projectile motion',
        keyVariables: ['angle'],
        controls: ['Angle slider', { name: 'Fire button', action: 'launch the ball' }],
        readouts: [{ label: 'Range', unit: 'm' }, 'Flight time'],
        layout: { canvas: 'left', panel: 'right' },
        emptyList: [],
        nothing: null,
      },
    });

    expect(section(prompt, 'Additional Design Requirements')).toBe(
      [
        '- Controls:',
        '  - Angle slider',
        '  - Fire button (action: launch the ball)',
        '- Readouts:',
        '  - Range (m)',
        '  - Flight time',
        '- Layout:',
        '  - canvas: left',
        '  - panel: right',
      ].join('\n'),
    );
    // The section sits before the language directive, not after the mandatory checklist.
    expect(prompt.indexOf('## Additional Design Requirements')).toBeLessThan(
      prompt.indexOf('## Language'),
    );
  });
});

describe('other widget specs', () => {
  test('game outlines keep the challenge and player controls', async () => {
    const prompt = await renderUserPrompt({
      widgetType: 'game',
      widgetOutline: {
        concept: 'Projectile motion',
        gameType: 'action',
        challenge: 'Hit the target in three shots',
        playerControls: ['angle', 'power'],
      },
    });

    expect(section(prompt, 'Additional Design Requirements')).toBe(
      [
        '- Concept: Projectile motion',
        '- Challenge: Hit the target in three shots',
        '- Player controls:',
        '  - angle',
        '  - power',
      ].join('\n'),
    );
  });

  test('non-simulation widgets carry the legacy design idea and skip a title-only concept', async () => {
    const prompt = await renderUserPrompt({
      widgetType: 'diagram',
      widgetOutline: { concept: 'Projectile Lab', diagramType: 'flowchart' },
      interactiveConfig: {
        conceptName: 'Projectile Lab',
        conceptOverview: 'Flow of a launch',
        designIdea: 'Step through launch, flight and landing.',
      },
    });

    expect(section(prompt, 'Additional Design Requirements')).toBe(
      '- Design idea: Step through launch, flight and landing.',
    );
  });

  test('omits the section entirely when nothing is left over', async () => {
    const prompt = await renderUserPrompt({
      widgetType: 'code',
      widgetOutline: { concept: 'Projectile Lab', language: 'python' },
    });

    expect(prompt).not.toContain('Additional Design Requirements');
    expect(prompt).not.toContain('{{');
  });
});

describe('game content prompt', () => {
  async function renderSystem(overrides: Partial<SceneOutline>): Promise<string> {
    let captured = '';
    const aiCall: AICallFn = async (system) => {
      captured = system;
      return HTML;
    };
    await generateWidgetContent(
      {
        id: 'game-prompt',
        type: 'interactive',
        title: 'Landing challenge',
        description: 'Land the craft softly.',
        keyPoints: ['Control thrust'],
        order: 1,
        widgetType: 'game',
        widgetOutline: { concept: 'Landing', gameType: 'action' },
        ...overrides,
      },
      aiCall,
      'Teach in English.',
    );
    return captured;
  }

  test('makes the no-quiz rules acceptance rules, not a preference', async () => {
    const system = await renderSystem({});

    expect(system).toContain('GAMES, NOT QUIZZES (MANDATORY)');
    expect(system).toContain('a failed output');
    expect(system).toContain('hard acceptance rule');
    expect(system).toContain('the output is不合格');
    expect(system).toContain('no `radio`/`checkbox` answer');
    expect(system).toContain('Quality Checklist (MANDATORY');
    expect(system).toContain('An unchecked box is a failed output');
  });

  test('requires the canvas first frame to draw targets and blocks before Start', async () => {
    const system = await renderSystem({});

    expect(system).toContain('Canvas First Frame (MANDATORY');
    expect(system).toContain('never\nallowed to show only the HUD');
    // The copyable skeleton: clear, targets, blocks, then render on init.
    expect(system).toContain('ctx.clearRect(0, 0, canvas.width, canvas.height)');
    expect(system).toContain('drawTargets(ctx)');
    expect(system).toContain('drawBlocks(ctx)');
    expect(system).toContain('draws the first frame, before Start is clicked');
    expect(system).toContain(
      'Canvas first frame draws targets AND interactive blocks before Start',
    );
  });

  test('demands a named scene, one art style and a guidance bubble, not the default template', async () => {
    const system = await renderSystem({});

    expect(system).toContain('Scene, Story and Art Style (MANDATORY');
    expect(system).toContain('**Named scene with environment anchors**');
    expect(system).toContain('**One style token set**');
    expect(system).toContain('**Opening guidance bubble**');
    expect(system).toContain('a dark background with a centred HUD and a few');
    // The copyable scene-layer skeleton: background → anchors → objects → HUD.
    expect(system).toContain('drawBackground(ctx)');
    expect(system).toContain('drawSceneProps(ctx)');
    expect(system).toContain('Layer 4: HUD, score, level text on top');
  });

  test('binds each level to one knowledge point along teach→practise→test→climax', async () => {
    const system = await renderSystem({});

    expect(system).toContain('## Teaching Arc (MANDATORY');
    expect(system).toContain('**Bind each level to one knowledge point**');
    expect(system).toContain('**Show before they play**');
    expect(system).toContain('`teach` (demo) → `practise` (guided) → `test` (unguided)');
    expect(system).toContain('`climax` (combined challenge)');
    expect(system).toContain('Levels that only change the digits');
  });

  test('requires win/loss presentations and a review receipt with Next/Retry/Replay', async () => {
    const system = await renderSystem({});

    expect(system).toContain('## Win / Loss Resolution and Review Screen (MANDATORY)');
    expect(system).toContain('**Win and loss each get their own presentation**');
    expect(system).toContain('**Review receipt**');
    expect(system).toContain('`Next` (win, when levels remain), `Retry`, and `Replay`');
    expect(system).toContain('not dismissed by a single tap');
  });

  test('requires statement, boundary and source for every decisive rule', async () => {
    const system = await renderSystem({});

    expect(system).toContain('## Rule Provenance and Boundaries (MANDATORY)');
    expect(system).toContain('- **statement**:');
    expect(system).toContain('- **boundary**:');
    expect(system).toContain('- **source /依据**:');
    expect(system).toContain('Gameplay must never be an arbitrary rule the model');
    expect(system).toContain('Put the three in a `RULES` table');
  });

  test('keeps rules as deterministic pure functions that render only replays', async () => {
    const system = await renderSystem({});

    expect(system).toContain('## Rules Layer and View Separation (MANDATORY)');
    expect(system).toContain('`nextState = step(state, input)`');
    expect(system).toContain('Same state + same input ⇒ same result');
    expect(system).toContain('No `Math.random()`, `Date.now()` or DOM reads inside the rules');
    expect(system).toContain('`render()` only replays state');
  });

  test('names sfx events with inline audio and pairs every action with feedback', async () => {
    const system = await renderSystem({});

    expect(system).toContain('## Named Sound Events and Particle Feedback (MANDATORY)');
    expect(system).toContain('play them through one `playSfx(name)`');
    expect(system).toContain('WebAudio (oscillator +');
    expect(system).toContain('`media-src data:`');
    expect(system).toContain('particles, floating popups, a short shake, a hitstop');
    expect(system).toContain('const SFX = { start: 0, hit: 1, win: 2, lose: 3, retry: 4 }');
  });

  test('guards motion and keeps cues readable without colour alone', async () => {
    const system = await renderSystem({});

    expect(system).toContain('## Reduced Motion and Accessibility (MANDATORY)');
    expect(system).toContain("window.matchMedia('(prefers-reduced-motion: reduce)')");
    expect(system).toContain('**Never colour alone**');
    expect(system).toContain('text label or a shape marker');
    expect(system).toContain('**Touch targets ≥ 44×44 px**');
  });

  test('carries the seven quality rules into the user prompt as well', async () => {
    let user = '';
    const aiCall: AICallFn = async (_system, prompt) => {
      user = prompt;
      return HTML;
    };
    await generateWidgetContent(
      {
        id: 'game-prompt',
        type: 'interactive',
        title: 'Landing challenge',
        description: 'Land the craft softly.',
        keyPoints: ['Control thrust'],
        order: 1,
        widgetType: 'game',
        widgetOutline: { concept: 'Landing', gameType: 'action' },
      },
      aiCall,
      'Teach in English.',
    );

    expect(user).toContain('### Scene, Story and Art (MANDATORY)');
    expect(user).toContain('### Teaching Arc (MANDATORY)');
    expect(user).toContain('### Resolution and Rules (MANDATORY)');
    expect(user).toContain('### Sound, Particles, Accessibility (MANDATORY)');
    expect(user).toContain('teach → practise → test → climax');
    expect(user).toContain('statement + boundary + source');
    expect(user).toContain('prefers-reduced-motion');
    expect(user).toContain('touch targets ≥44px');
  });
});
