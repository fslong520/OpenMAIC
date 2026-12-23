import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  useBlackboardStore,
  fetchBlackboard,
  selectSceneElements,
  __blackboardPersistBarrier,
} from '@/lib/store/blackboard';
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

    const calls = fetchMock.mock.calls;
    // First write pulls server history (GET) before its POST; the clear POST
    // follows without another GET because the board is loaded by then.
    expect(calls).toHaveLength(3);
    const getUrl = String(calls[0][0]);
    expect(getUrl).toContain('/api/classroom/blackboard?');
    expect(getUrl).toContain('sceneId=scene-1');
    const firstPost = JSON.parse(calls[1][1].body);
    expect(firstPost).toMatchObject({ stageId: 'stage-1', sceneId: 'scene-1', op: 'append' });
    expect(firstPost.element.id).toBe('e1');
    const secondPost = JSON.parse(calls[2][1].body);
    expect(secondPost).toMatchObject({ op: 'clear' });
  });

  it('keeps server history when the first write of a page lands before any read', async () => {
    // Simulate a refresh: empty local board, server still holds the old board.
    const serverElement = { id: 'old-1', type: 'text', left: 0, top: 0, width: 10, height: 10 };
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (!init || !init.method || init.method === 'GET') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ elements: [serverElement], lastSeq: 5, persisted: true }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ persisted: true, lastSeq: 6 }) });
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'new write',
      x: 10,
      y: 80,
      elementId: 'new-1',
    });
    await __blackboardPersistBarrier();

    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board.loaded).toBe(true);
    expect(board.elements.map((element) => element.id)).toEqual(['old-1', 'new-1']);
  });

  it('merges server history with local pending writes on load', () => {
    useBlackboardStore.getState().applyAction('scene-3', 'bb_write_text', {
      content: 'pending',
      x: 10,
      y: 10,
      elementId: 'p1',
    });
    useBlackboardStore
      .getState()
      .loadBoard('scene-3', [
        { id: 'srv-1', type: 'text' } as never,
        { id: 'p1', type: 'text' } as never,
      ]);
    const elements = useBlackboardStore.getState().boards['scene-3'].elements;
    // Server copy wins on duplicate ids; server order first, pending after.
    expect(elements.map((element) => element.id)).toEqual(['srv-1', 'p1']);
  });

  it('discards the rejected write and refetches after a 409 conflict', async () => {
    const serverElement = { id: 'srv-9', type: 'text', left: 0, top: 0, width: 10, height: 10 };
    let postCount = 0;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (init && init.method === 'POST') {
        postCount += 1;
        if (postCount === 1) {
          return Promise.resolve({
            status: 409,
            ok: false,
            json: async () => ({ error: 'conflict' }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ persisted: true }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ elements: [serverElement], lastSeq: 7, persisted: true }),
      });
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'a',
      x: 10,
      y: 10,
      elementId: 'c1',
    });
    await __blackboardPersistBarrier();

    // Sequence: history GET, POST -> 409, refetch GET. The rejected write is
    // discarded (not resurrected), and the conflict is user-visible.
    const methods = fetchMock.mock.calls.map((call) => call[1]?.method ?? 'GET');
    expect(methods).toEqual(['GET', 'POST', 'GET']);
    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board.loaded).toBe(true);
    expect(board.elements.map((element) => element.id)).toEqual(['srv-9']);
  });

  it('does not resurrect the old board when the first action after refresh is clear', () => {
    // Stateful fake server: holds history, honours POST append/clear.
    let server: { id: string }[] = [{ id: 'old-1' } as never];
    fetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (init && init.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}');
        if (body.op === 'clear') server = [];
        else if (body.op === 'append') server = [...server, body.element];
        return Promise.resolve({ ok: true, json: async () => ({ persisted: true }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ elements: [...server], lastSeq: 3, persisted: true }),
      });
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_clear', {});
    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'after clear',
      x: 10,
      y: 10,
      elementId: 'new-1',
    });
    return __blackboardPersistBarrier().then(() => {
      const board = useBlackboardStore.getState().boards['scene-1'];
      // Clear tombstone replayed over history: old board stays gone.
      expect(board.elements.map((element) => element.id)).toEqual(['new-1']);
      expect(server.map((element) => element.id)).toEqual(['new-1']);
      expect(board.loaded).toBe(true);
    });
  });

  it('drops all boards and pending ops when the stage changes', () => {
    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'class A',
      x: 10,
      y: 10,
      elementId: 'a-1',
    });
    expect(Object.keys(useBlackboardStore.getState().boards)).toContain('scene-1');
    useStageStore.setState({ stage: { id: 'stage-2' } as never });
    expect(useBlackboardStore.getState().boards).toEqual({});
    // Restore for the shared afterEach barrier.
    useStageStore.setState({ stage: { id: 'stage-1' } as never });
  });

  it('keeps the optimistic board when the history GET fails', async () => {
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (init && init.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ persisted: true }) });
      }
      return Promise.reject(new Error('network down'));
    });
    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'local only',
      x: 10,
      y: 10,
      elementId: 'l1',
    });
    await __blackboardPersistBarrier();
    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board.loaded).toBe(false);
    expect(board.elements.map((element) => element.id)).toEqual(['l1']);
  });

  it('retries a transient 500 within the same drain until the write lands', async () => {
    const server: { id: string }[] = [];
    let posts = 0;
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init && init.method === 'POST') {
        posts += 1;
        if (posts <= 2) {
          return Promise.resolve({ status: 500, ok: false, json: async () => ({ error: 'boom' }) });
        }
        const body = JSON.parse(init.body ?? '{}');
        if (body.op === 'append') server.push(body.element);
        else server.splice(0, server.length);
        return Promise.resolve({ ok: true, json: async () => ({ persisted: true }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ elements: [...server], lastSeq: 1, persisted: true }),
      });
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'retry me',
      x: 10,
      y: 10,
      elementId: 'r1',
    });
    await __blackboardPersistBarrier();

    expect(posts).toBe(3);
    expect(server.map((element) => element.id)).toEqual(['r1']);
    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board.elements.map((element) => element.id)).toEqual(['r1']);
    expect(board.loaded).toBe(true);
  });

  it('drains a previously failed op before the next write (never silently lost)', async () => {
    const server: { id: string }[] = [];
    let posts = 0;
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init && init.method === 'POST') {
        posts += 1;
        if (posts <= 3) {
          return Promise.resolve({ status: 500, ok: false, json: async () => ({ error: 'boom' }) });
        }
        const body = JSON.parse(init.body ?? '{}');
        if (body.op === 'append') server.push(body.element);
        else server.splice(0, server.length);
        return Promise.resolve({ ok: true, json: async () => ({ persisted: true }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ elements: [...server], lastSeq: 1, persisted: true }),
      });
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'first',
      x: 10,
      y: 10,
      elementId: 'd1',
    });
    await __blackboardPersistBarrier();
    // First task exhausted its retries; the op must still be pending.
    expect(posts).toBe(3);
    expect(server).toEqual([]);

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'second',
      x: 10,
      y: 80,
      elementId: 'd2',
    });
    await __blackboardPersistBarrier();

    expect(posts).toBe(5);
    expect(server.map((element) => element.id)).toEqual(['d1', 'd2']);
    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board.elements.map((element) => element.id)).toEqual(['d1', 'd2']);
  });

  it('discards a permanently rejected 400, removes it from the board and does not resend', async () => {
    let posts = 0;
    fetchMock.mockImplementation((_url: string, init?: { method?: string }) => {
      if (init && init.method === 'POST') {
        posts += 1;
        return Promise.resolve({ status: 400, ok: false, json: async () => ({ error: 'bad' }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ elements: [], lastSeq: 1, persisted: true }),
      });
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'rejected',
      x: 10,
      y: 10,
      elementId: 'x1',
    });
    await __blackboardPersistBarrier();

    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board.elements).toEqual([]);
    expect(posts).toBe(1); // dropped, never resent
  });

  it('discards a stale dialog read that resolves after a confirmed write', async () => {
    let releaseFirst: (() => void) | undefined;
    const firstGet = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let gets = 0;
    fetchMock.mockImplementation((_url: string, init?: { method?: string }) => {
      if (init && init.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ persisted: true }) });
      }
      gets += 1;
      if (gets === 1) {
        return firstGet.then(() => ({
          ok: true,
          json: async () => ({
            elements: [{ id: 'stale-1', type: 'text' } as never],
            lastSeq: 0,
            persisted: true,
          }),
        }));
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ elements: [], lastSeq: 1, persisted: true }),
      });
    });

    // The dialog fetch (stale, slow) starts before the queue's own read.
    void fetchBlackboard('scene-1');
    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'fresh',
      x: 10,
      y: 10,
      elementId: 'f1',
    });
    await __blackboardPersistBarrier();
    expect(gets).toBe(2);

    releaseFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const board = useBlackboardStore.getState().boards['scene-1'];
    // The late stale snapshot must not resurrect 'stale-1' or drop 'f1'.
    expect(board.elements.map((element) => element.id)).toEqual(['f1']);
  });

  it('removes a 409-rejected element even when the follow-up read fails', async () => {
    fetchMock.mockImplementation((_url: string, init?: { method?: string }) => {
      if (init && init.method === 'POST') {
        return Promise.resolve({
          status: 409,
          ok: false,
          json: async () => ({ error: 'conflict' }),
        });
      }
      return Promise.reject(new Error('read down'));
    });

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'conflicted',
      x: 10,
      y: 10,
      elementId: 'c9',
    });
    await __blackboardPersistBarrier();

    const board = useBlackboardStore.getState().boards['scene-1'];
    expect(board?.elements ?? []).toEqual([]);
  });

  it('runs no queued GET/POST against the previous stage after a switch', async () => {
    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'old class',
      x: 10,
      y: 10,
      elementId: 'o1',
    });
    useStageStore.setState({ stage: { id: 'stage-2' } as never });
    await __blackboardPersistBarrier();
    expect(fetchMock).not.toHaveBeenCalled();
    useStageStore.setState({ stage: { id: 'stage-1' } as never });
  });

  it('selectSceneElements returns stable snapshots (no fresh arrays)', () => {
    // Regression: an inline `?? []` in the dialog selector returned a new
    // array per call, tripping "getSnapshot should be cached" on device.
    const absent = useBlackboardStore.getState();
    expect(selectSceneElements(absent, null)).toBeUndefined();
    expect(selectSceneElements(absent, 'nope')).toBe(selectSceneElements(absent, 'nope'));
    expect(selectSceneElements(absent, 'nope')).toBeUndefined();

    useBlackboardStore.getState().applyAction('scene-1', 'bb_write_text', {
      content: 'stable',
      x: 10,
      y: 10,
      elementId: 's1',
    });
    const loaded = useBlackboardStore.getState();
    const first = selectSceneElements(loaded, 'scene-1');
    const second = selectSceneElements(loaded, 'scene-1');
    expect(first).toBe(second); // same stored reference, not a copy
    expect(selectSceneElements(loaded, 'other-scene')).toBeUndefined();
    expect(selectSceneElements(loaded, null)).toBeUndefined();
  });

  it('loadBoard seeds a scene from the server', () => {
    useBlackboardStore.getState().loadBoard('scene-9', [{ id: 'srv-1', type: 'text' } as never]);
    const board = useBlackboardStore.getState().boards['scene-9'];
    expect(board.loaded).toBe(true);
    expect(board.elements).toHaveLength(1);
  });
});
