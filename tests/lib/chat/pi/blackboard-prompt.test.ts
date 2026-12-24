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
    // animated-demo rules: one svg call, one key point, beats, SMIL
    expect(prompt).toContain('bb_write_svg EXACTLY ONCE');
    expect(prompt).toContain('ONE key point');
    expect(prompt).toContain('3-5 beats');
    expect(prompt).toContain('stroke-dashoffset');
    expect(prompt).toContain('fill="freeze"');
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
