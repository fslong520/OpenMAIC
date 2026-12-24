import { describe, expect, it } from 'vitest';
import type { StatelessChatRequest } from '@/lib/types/chat';
import type { AgentConfig } from '@/lib/orchestration/registry/types';

function makeBody(): StatelessChatRequest {
  return {
    messages: [],
    storeState: {
      stage: { id: 'stage-1', name: 'Demo' },
      scenes: [
        {
          id: 'scene-1',
          title: 'Cooling',
          type: 'slide',
          content: { type: 'slide', canvas: { elements: [] } },
        },
      ],
      currentSceneId: 'scene-1',
      mode: 'autonomous',
      whiteboardOpen: false,
    },
    config: { agentIds: ['default-1'], agentConfigs: [] },
    apiKey: '',
  } as unknown as StatelessChatRequest;
}

const teacher = {
  id: 'default-1',
  name: 'Teacher',
  role: 'teacher',
  persona: 'You teach.',
  allowedActions: ['spotlight'],
} as unknown as AgentConfig;

const BB_TOOLS = [
  'bb_write_text',
  'bb_write_svg',
  'bb_write_latex',
  'bb_write_shape',
  'bb_write_line',
  'bb_write_table',
  'bb_write_code',
  'bb_clear',
];

describe('legacy action descriptions include the svg tool', () => {
  it('lists bb_write_svg with its contract in Available actions', async () => {
    const { getActionDescriptions } = await import('@/lib/chat/pi/tool-schemas');
    const out = getActionDescriptions(['bb_write_svg', 'bb_clear']);
    expect(out).toContain('- bb_write_svg:');
    expect(out).toContain('viewBox="0 0 1000 563"');
    expect(out).toContain('Parameters: { svg: string }');
    expect(out).toContain('SMIL');
    // and the legacy text description carries the demo-first note
    const textOut = getActionDescriptions(['bb_write_text']);
    expect(textOut).toContain('prefer bb_write_svg');
  });
});

describe('legacy child prompt blackboard rules', () => {
  it('includes the mandatory board rules and the re-explain rule when bb tools exist', async () => {
    const { buildChildPrompt } = await import('@/lib/chat/pi/prompts');
    const prompt = buildChildPrompt(makeBody(), teacher, [], [], ['spotlight', ...BB_TOOLS]);
    expect(prompt).toContain('# Classroom Blackboard (bb_* tools)');
    expect(prompt).toContain('mechanism, cause/effect, derivation, multi-step, process');
    expect(prompt).toContain('没听懂');
    expect(prompt).toContain('re-explain the CURRENT page on the blackboard');
    expect(prompt).toContain('fall back to a spoken explanation; never fail the turn');
    expect(prompt).toContain('bb_write_text');
    // the Available actions section must actually list the svg tool
    expect(prompt).toContain('- bb_write_svg:');
    expect(prompt).toContain('viewBox="0 0 1000 563"');
    // animated-demo rules: one svg call, one key point, beats, SMIL
    expect(prompt).toContain('bb_write_svg EXACTLY ONCE');
    expect(prompt).toContain('ONE key point');
    expect(prompt).toContain('3-5 beats');
    expect(prompt).toContain('stroke-dashoffset');
    expect(prompt).toContain('fill="freeze"');
    // label correctness: cumulative fractions via highlights, not per-part numerators
    expect(prompt).toContain('label exactly ONE part 1/4');
    expect(prompt).toContain('never give different single parts increasing numerators');
    // no tool-call syntax in visible output
    expect(prompt).toContain('tool-call syntax');
    // zoning layout rules: graphic-only left, text-only right, one bottom line
    expect(prompt).toContain('the left zone x=40..560 holds ONLY the main graphic');
    expect(prompt).toContain('the right zone x=580..960 holds ALL labels and beat text');
    expect(prompt).toContain('exactly ONE summary line');
    expect(prompt).toContain('At most ONE title');
    expect(prompt).toContain('Total text <=6 lines');
    expect(prompt).toContain('no text may cross the main graphic bbox');
    // hard trigger + invalid-text + retry rules
    expect(prompt).toContain('A text-only reply is INVALID');
    expect(prompt).toContain('Call the tool BEFORE speaking');
    expect(prompt).toContain('retry once');
    expect(prompt).toContain('用svg动画重新讲');
  });

  it('adds no blackboard obligations without bb tools', async () => {
    const { buildChildPrompt } = await import('@/lib/chat/pi/prompts');
    const prompt = buildChildPrompt(makeBody(), teacher, [], [], ['spotlight', 'wb_draw_text']);
    expect(prompt).not.toContain('# Classroom Blackboard');
    expect(prompt).not.toContain('没听懂');
  });
});

describe('native child prompt blackboard rules', () => {
  it('includes the same rules when bb tools are in the native inventory', async () => {
    const { buildNativeChildPrompt } = await import('@/lib/chat/pi/prompts');
    const prompt = buildNativeChildPrompt(makeBody(), teacher, [], ['bb_write_text', 'bb_clear']);
    expect(prompt).toContain('# Classroom Blackboard (bb_* tools)');
    expect(prompt).toContain('没听懂');
    expect(prompt).toContain('re-explain the CURRENT page on the blackboard');
    expect(prompt).toContain('fall back to a spoken explanation; never fail the turn');
    expect(prompt).toContain('bb_write_svg EXACTLY ONCE');
    expect(prompt).toContain('ONE key point');
  });

  it('adds no blackboard obligations when the native inventory lacks bb tools', async () => {
    const { buildNativeChildPrompt } = await import('@/lib/chat/pi/prompts');
    const prompt = buildNativeChildPrompt(makeBody(), teacher, [], ['wb_draw_text', 'wb_read']);
    expect(prompt).not.toContain('# Classroom Blackboard');
    expect(prompt).not.toContain('没听懂');
  });
});

describe('director prompt demo routing', () => {
  const exposed = { enableWhiteboardTools: true };
  // exposure gate mirrors exposure.ts: explicit QA session + tools on
  const qaBody = () =>
    ({ ...makeBody(), config: { ...makeBody().config, sessionType: 'qa' } }) as never;

  it('routes demo/re-explain requests to one teacher explainer when the tools are exposed', async () => {
    const { buildDirectorPrompt } = await import('@/lib/chat/pi/prompts');
    const prompt = buildDirectorPrompt(qaBody(), [teacher], false, false, undefined, exposed);
    expect(prompt).toContain('route to ONE explainer');
    expect(prompt).toContain('call `call_agent` on a teacher agent first');
    expect(prompt).toContain('never call a student agent');
    expect(prompt).toContain('bb_write_svg exactly once');
    expect(prompt).toContain('a text-only reply is not acceptable');
    // the restate-once rule was removed (it caused duplicate deliveries)
    expect(prompt).not.toContain('restate the same requirement');
  });

  it('injects no bb mandate outside QA, with the whiteboard off, or without an explainer', async () => {
    const { buildDirectorPrompt } = await import('@/lib/chat/pi/prompts');
    const student = { ...teacher, id: 'student-1', role: 'student' } as unknown as AgentConfig;

    const nonQa = buildDirectorPrompt(
      { ...makeBody(), config: { ...makeBody().config, sessionType: 'lecture' } } as never,
      [teacher],
      false,
      false,
      undefined,
      exposed,
    );
    expect(nonQa).not.toContain('bb_write_svg');

    const whiteboardOff = buildDirectorPrompt(qaBody(), [teacher], false, false, undefined, {});
    expect(whiteboardOff).not.toContain('bb_write_svg');

    const noExplainer = buildDirectorPrompt(qaBody(), [student], false, false, undefined, exposed);
    expect(noExplainer).not.toContain('bb_write_svg');
    expect(noExplainer).not.toContain('bb_clear');
  });
});
