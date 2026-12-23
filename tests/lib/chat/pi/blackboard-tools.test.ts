import { describe, expect, it, vi } from 'vitest';
import type { StatelessEvent, StatelessChatRequest } from '@/lib/types/chat';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import { BLACKBOARD_ACTIONS } from '@/lib/blackboard/elements';

function makeBody(
  currentSceneId: string | null = 'scene-1',
  sessionType: string | null | undefined = 'qa',
): StatelessChatRequest {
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
      currentSceneId,
      mode: 'autonomous',
      whiteboardOpen: false,
    },
    config: {
      agentIds: ['default-1'],
      agentConfigs: [],
      piEnableWhiteboardTools: true,
      ...(sessionType ? { sessionType } : {}),
    },
    apiKey: '',
  } as unknown as StatelessChatRequest;
}

// An existing stored teacher config with NO blackboard/whiteboard actions at
// all: bb_* exposure must not depend on allowedActions.
const bareTeacher = {
  id: 'default-1',
  name: 'Teacher',
  role: 'teacher',
  persona: 'You teach.',
  allowedActions: [],
} as unknown as AgentConfig;

async function buildTools(opts: {
  enableWhiteboardTools: boolean;
  body?: StatelessChatRequest;
  agent?: AgentConfig;
  agentConfigs?: AgentConfig[];
  send?: (event: StatelessEvent) => Promise<void>;
}) {
  const { buildChildActionTools } = await import('@/lib/chat/pi/tools/classroom-actions');
  return buildChildActionTools({
    body: opts.body ?? makeBody(),
    agent: opts.agent ?? bareTeacher,
    ...(opts.agentConfigs ? { agentConfigs: opts.agentConfigs } : {}),
    messageId: 'msg-1',
    send: opts.send ?? (async () => {}),
    onActionDone: vi.fn(),
    enableWhiteboardTools: opts.enableWhiteboardTools,
  });
}

describe('blackboard tool exposure', () => {
  it('exposes every bb_* tool in a QA request even with empty allowedActions', async () => {
    const tools = await buildTools({ enableWhiteboardTools: true });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).toContain(bb);
  });

  it('exposes no bb_* tool outside a QA request', async () => {
    const tools = await buildTools({ enableWhiteboardTools: false });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).not.toContain(bb);
  });
});

describe('blackboard tool dispatch', () => {
  it('sends action events tagged with the request scene, in call order', async () => {
    const events: StatelessEvent[] = [];
    const send = async (event: StatelessEvent) => {
      events.push(event);
    };
    const tools = await buildTools({ enableWhiteboardTools: true, send });
    const text = tools.find((tool) => tool.name === 'bb_write_text')!;
    const latex = tools.find((tool) => tool.name === 'bb_write_latex')!;

    await text.execute('call-1', { content: '第一步', x: 60, y: 60 });
    await latex.execute('call-2', { latex: 'E=mc^2', x: 60, y: 160 });

    const actions = events.filter(
      (event): event is Extract<StatelessEvent, { type: 'action' }> => event.type === 'action',
    );
    expect(actions).toHaveLength(2);
    expect(actions[0].data.actionName).toBe('bb_write_text');
    expect(actions[1].data.actionName).toBe('bb_write_latex');
    expect(actions[0].data.params).toMatchObject({ sceneId: 'scene-1' });
    expect(actions[0].data.params.elementId).toBeTruthy();
    expect(actions[0].data.messageId).toBe('msg-1');
  });

  it('skips invalid params without dispatching', async () => {
    const events: StatelessEvent[] = [];
    const send = async (event: StatelessEvent) => {
      events.push(event);
    };
    const tools = await buildTools({ enableWhiteboardTools: true, send });
    const text = tools.find((tool) => tool.name === 'bb_write_text')!;
    const result = await text.execute('call-3', { content: '', x: 0, y: 0 });
    expect(result).toMatchObject({ isError: true });
    expect(events).toHaveLength(0);
  });

  it('falls back to text guidance when the request has no current scene', async () => {
    const events: StatelessEvent[] = [];
    const send = async (event: StatelessEvent) => {
      events.push(event);
    };
    const tools = await buildTools({
      enableWhiteboardTools: true,
      send,
      body: makeBody(null),
    });
    const text = tools.find((tool) => tool.name === 'bb_write_text')!;
    const result = await text.execute('call-4', { content: 'hi', x: 0, y: 0 });
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Explain in text') });
    expect(events).toHaveLength(0);
  });
});

describe('blackboard exposure gate (QA session + explainer role only)', () => {
  const student = { ...bareTeacher, role: 'student' } as unknown as AgentConfig;
  const assistant = { ...bareTeacher, role: 'assistant' } as unknown as AgentConfig;
  const hasTeacher = [{ ...bareTeacher, role: 'teacher' }] as unknown as AgentConfig[];

  it.each([
    ['lecture session', makeBody('scene-1', 'lecture'), bareTeacher, undefined],
    ['discussion session', makeBody('scene-1', 'discussion'), bareTeacher, undefined],
    ['session without sessionType', makeBody('scene-1', null), bareTeacher, undefined],
  ])('hides bb_* tools in a %s', async (_label, body, agent, agentConfigs) => {
    const tools = await buildTools({
      enableWhiteboardTools: true,
      body: body as StatelessChatRequest,
      agent: agent as AgentConfig,
      ...(agentConfigs ? { agentConfigs: agentConfigs as AgentConfig[] } : {}),
    });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).not.toContain(bb);
  });

  it('hides bb_* tools from a student in a QA session', async () => {
    const tools = await buildTools({ enableWhiteboardTools: true, agent: student });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).not.toContain(bb);
  });

  it('hides bb_* tools from an assistant when a teacher exists', async () => {
    const tools = await buildTools({
      enableWhiteboardTools: true,
      agent: assistant,
      agentConfigs: hasTeacher,
    });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).not.toContain(bb);
  });

  it('shows bb_* tools to an assistant when no teacher exists', async () => {
    const tools = await buildTools({
      enableWhiteboardTools: true,
      agent: assistant,
      agentConfigs: [assistant],
    });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).toContain(bb);
  });

  it('still hides bb_* when the session is QA but the whiteboard flag is off', async () => {
    const tools = await buildTools({ enableWhiteboardTools: false });
    const names = tools.map((tool) => tool.name);
    for (const bb of BLACKBOARD_ACTIONS) expect(names).not.toContain(bb);
  });
});
