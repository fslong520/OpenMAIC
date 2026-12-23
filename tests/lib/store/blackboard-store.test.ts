import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useBlackboardStore, __blackboardPersistBarrier } from '@/lib/store/blackboard';
import { useStageStore } from '@/lib/store/stage';

function reset() {
  useBlackboardStore.setState({ open: false, dismissedThisTurn: false, boards: {} });
  useStageStore.setState({ stage: { id: 'stage-1' } as never });
}

describe('blackboard store', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    reset();
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ elements: [], lastSeq: 1, persisted: true }),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    await __blackboardPersistBarrier();
    vi.unstubAllGlobals();
  });

  it('applies writes in arrival order within one scene', () => {
    const store = useBlackboardStore.getState();
    store.applyAction('scene-1', 'bb_write_text', {
      content: 'one',
      x: 10,
      y: 10,
      elementId: 'e1',
    });
    store.applyAction('scene-1', 'bb_write_text', {
      content: 'two',
      x: 10,
      y: 80,
      elementId: 'e2',
    });
    const elements = useBlackboardStore.getState().boards['scene-1'].elements;
    expect(elements.map((element) => element.id)).toEqual(['e1', 'e2']);
  });

  it('isolates boards per scene', () => {
    const store = useBlackboardStore.getState();
    store.applyAction('scene-1', 'bb_write_text', { content: 'a', x: 10, y: 10, elementId: 'a1' });
    store.applyAction('scene-2', 'bb_write_text', { content: 'b', x: 10, y: 10, elementId: 'b1' });
    const boards = useBlackboardStore.getState().boards;
    expect(boards['scene-1'].elements).toHaveLength(1);
    expect(boards['scene-2'].elements).toHaveLength(1);
    expect(boards['scene-2'].elements[0].id).toBe('b1');
  });

  it('auto-opens on the first write, stays closed after a manual close this turn, reopens next turn', () => {
    const store = () => useBlackboardStore.getState();
    expect(store().open).toBe(false);

    store().applyAction('scene-1', 'bb_write_text', {
      content: 'a',
      x: 10,
      y: 10,
      elementId: 'e1',
    });
    expect(store().open).toBe(true);

    store().setOpen(false);
    expect(store().open).toBe(false);
    expect(store().dismissedThisTurn).toBe(true);

    store().applyAction('scene-1', 'bb_write_text', {
      content: 'b',
      x: 10,
      y: 80,
      elementId: 'e2',
    });
    expect(store().open).toBe(false);
    expect(store().boards['scene-1'].elements).toHaveLength(2);

    store().setOpen(true);
    expect(store().open).toBe(true);

    store().beginTurn();
    expect(store().dismissedThisTurn).toBe(false);
    store().applyAction('scene-1', 'bb_write_text', {
      content: 'c',
      x: 10,
      y: 150,
      elementId: 'e3',
    });
    expect(store().open).toBe(true);
  });

  it('clears a scene board without touching other scenes', () => {
    const store = useBlackboardStore.getState();
    store.applyAction('scene-1', 'bb_write_text', { content: 'a', x: 10, y: 10, elementId: 'e1' });
    store.applyAction('scene-2', 'bb_write_text', { content: 'b', x: 10, y: 10, elementId: 'e2' });
    useBlackboardStore.getState().applyAction('scene-1', 'bb_clear', {});
    expect(useBlackboardStore.getState().boards['scene-1'].elements).toHaveLength(0);
    expect(useBlackboardStore.getState().boards['scene-2'].elements).toHaveLength(1);
  });

  it('ignores unknown action names and invalid payloads', () => {
    const store = useBlackboardStore.getState();
    store.applyAction('scene-1', 'wb_draw_text', { content: 'x', x: 0, y: 0 });
    store.applyAction('scene-1', 'bb_write_text', { content: '', x: 0, y: 0 });
    expect(useBlackboardStore.getState().boards['scene-1']).toBeUndefined();
  });

  it('persists appends and clears through the owner-scoped API in order', async () => {
    const store = useBlackboardStore.getState();
    store.applyAction('scene-1', 'bb_write_text', { content: 'a', x: 10, y: 10, elementId: 'e1' });
    store.applyAction('scene-1', 'bb_clear', {});
    await __blackboardPersistBarrier();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0];
    expect(first[0]).toBe('/api/classroom/blackboard');
    const firstBody = JSON.parse(first[1].body);
    expect(firstBody).toMatchObject({ stageId: 'stage-1', sceneId: 'scene-1', op: 'append' });
    expect(firstBody.element.id).toBe('e1');
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(secondBody).toMatchObject({ op: 'clear' });
  });

  it('loadBoard seeds a scene from the server', () => {
    useBlackboardStore.getState().loadBoard('scene-9', [{ id: 'srv-1', type: 'text' } as never]);
    const board = useBlackboardStore.getState().boards['scene-9'];
    expect(board.loaded).toBe(true);
    expect(board.elements).toHaveLength(1);
  });
});
