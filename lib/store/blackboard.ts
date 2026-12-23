/**
 * Classroom blackboard store — per-scene boards for the bb_* channel.
 *
 * Separate from stage.whiteboard and the wb_* ActionEngine: bb_* action
 * events land here in arrival order, each scene keeps its own board, and
 * writes are persisted server-side (owner scoped) through
 * /api/classroom/blackboard. Auto-show: the first write of a turn pops the
 * dialog unless the user closed it during this turn; the button can reopen.
 *
 * Consistency model:
 * - `loaded` flips only on a successful server read.
 * - Every accepted write appends to a per-scene ordered `pendingOps` log,
 *   including `clear` tombstones. A server read never merges blindly: the
 *   server elements are replayed through the pending log (clear wipes,
 *   appends re-add, deduped by id), so a refresh-then-clear keeps the old
 *   board out instead of resurrecting it.
 * - A confirmed POST drops its op from the log; a 409 drops the rejected op
 *   (the write is discarded with a user-visible notice) and re-reads server
 *   truth. A failed GET leaves the log intact and retries on the next op.
 * - Switching stage (another class/owner in the same tab) drops all boards
 *   and pending ops so nothing bleeds across classrooms.
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import type { PPTElement } from '@openmaic/dsl';
import { buildBlackboardElement, isBlackboardAction } from '@/lib/blackboard/elements';
import { getClientTranslation } from '@/lib/i18n';
import { useStageStore } from '@/lib/store/stage';

export interface BlackboardScene {
  elements: PPTElement[];
  /** True only after a successful server read merged history into the board. */
  loaded: boolean;
}

export interface BlackboardStoreState {
  open: boolean;
  /** The user manually closed the dialog during the current turn. */
  dismissedThisTurn: boolean;
  boards: Record<string, BlackboardScene>;
  applyAction: (sceneId: string, actionName: string, params: unknown) => void;
  setOpen: (open: boolean) => void;
  /** Called when the learner sends a new message: re-arm the auto-show. */
  beginTurn: () => void;
  loadBoard: (sceneId: string, serverElements: PPTElement[]) => void;
}

type PersistOp = { kind: 'append'; element: PPTElement } | { kind: 'clear' };

// Ordered log of not-yet-confirmed writes per scene. Clear is a tombstone:
// replaying the log over server elements must wipe, not merge, at that point.
const pendingOps = new Map<string, PersistOp[]>();

// One queue per page: bb_* events apply to the UI immediately, while their
// persistence GET/POST tasks run in arrival order.
let persistQueue: Promise<void> = Promise.resolve();

/** Test seam: wait for queued persistence work. */
export function __blackboardPersistBarrier(): Promise<void> {
  return persistQueue;
}

function pushPendingOp(sceneId: string, op: PersistOp): void {
  const log = pendingOps.get(sceneId);
  if (log) log.push(op);
  else pendingOps.set(sceneId, [op]);
}

function dropPendingOp(sceneId: string, op: PersistOp): void {
  const log = pendingOps.get(sceneId);
  if (!log) return;
  const index = log.indexOf(op);
  if (index >= 0) log.splice(index, 1);
}

/** Server history replayed through the pending log: clear wipes, appends re-add. */
function replayServerBoard(sceneId: string, serverElements: PPTElement[]): PPTElement[] {
  let elements = [...serverElements];
  const seen = new Set(elements.map((element) => element.id));
  for (const op of pendingOps.get(sceneId) ?? []) {
    if (op.kind === 'clear') {
      elements = [];
      seen.clear();
    } else if (!seen.has(op.element.id)) {
      elements.push(op.element);
      seen.add(op.element.id);
    }
  }
  return elements;
}

function enqueuePersist(stageId: string, sceneId: string, op: PersistOp): void {
  persistQueue = persistQueue.then(async () => {
    try {
      // First write of this page: pull server history (replayed through the
      // pending log) before the POST so history is never dropped or
      // resurrected by the first write of a session.
      if (!useBlackboardStore.getState().boards[sceneId]?.loaded) {
        await loadFromServer(stageId, sceneId);
      }
      const response = await fetch('/api/classroom/blackboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stageId,
          sceneId,
          op: op.kind === 'clear' ? 'clear' : 'append',
          ...(op.kind === 'append' ? { element: op.element } : {}),
        }),
      });
      if (response.status === 409) {
        // The server op log moved: discard this rejected write, converge the
        // visible board to server truth plus the remaining pending log, and
        // tell the user instead of failing silently.
        dropPendingOp(sceneId, op);
        await loadFromServer(stageId, sceneId);
        toast.error(getClientTranslation('blackboard.persistConflict'));
        return;
      }
      if (!response.ok) {
        throw new Error(`blackboard persist failed: HTTP ${response.status}`);
      }
      dropPendingOp(sceneId, op);
    } catch (error) {
      // Optimistic UI stays; the op remains in the pending log so the next
      // read replays it, and the failure is logged, never thrown into the
      // stream consumer.
      console.warn('[blackboard] persist failed', error);
    }
  });
}

export const useBlackboardStore = create<BlackboardStoreState>((set) => ({
  open: false,
  dismissedThisTurn: false,
  boards: {},

  applyAction(sceneId, actionName, params) {
    if (!sceneId || !isBlackboardAction(actionName)) return;
    const built =
      actionName === 'bb_clear'
        ? ({ ok: true, element: null } as const)
        : buildBlackboardElement(actionName, params, elementIdOf(params));
    if (!built.ok) {
      console.warn('[blackboard] rejected action', actionName, built.reason);
      return;
    }

    const op: PersistOp =
      actionName === 'bb_clear'
        ? { kind: 'clear' }
        : { kind: 'append', element: built.element as PPTElement };

    set((state) => {
      const board = state.boards[sceneId] ?? { elements: [], loaded: false };
      const elements = op.kind === 'clear' ? [] : [...board.elements, op.element];
      return {
        boards: { ...state.boards, [sceneId]: { elements, loaded: board.loaded } },
        open: state.dismissedThisTurn ? state.open : true,
      };
    });
    pushPendingOp(sceneId, op);

    const stageId = useStageStore.getState().stage?.id;
    if (!stageId) return;
    enqueuePersist(stageId, sceneId, op);
  },

  setOpen(open) {
    set(open ? { open: true } : { open: false, dismissedThisTurn: true });
  },

  beginTurn() {
    set({ dismissedThisTurn: false });
  },

  /**
   * Replace the board with server history replayed through the pending log.
   * Only called from a successful read, so `loaded` flips here — never on
   * an optimistic write.
   */
  loadBoard(sceneId, serverElements) {
    if (!sceneId) return;
    set((state) => ({
      boards: {
        ...state.boards,
        [sceneId]: { elements: replayServerBoard(sceneId, serverElements), loaded: true },
      },
    }));
  },
}));

function elementIdOf(params: unknown): string {
  const id =
    params && typeof params === 'object'
      ? (params as Record<string, unknown>).elementId
      : undefined;
  return typeof id === 'string' && id.length > 0
    ? id
    : `bb-${Math.random().toString(36).slice(2, 12)}`;
}

async function loadFromServer(stageId: string, sceneId: string): Promise<void> {
  try {
    const response = await fetch(
      `/api/classroom/blackboard?stageId=${encodeURIComponent(stageId)}&sceneId=${encodeURIComponent(sceneId)}`,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: unknown = await response.json();
    const elements =
      data && typeof data === 'object' && Array.isArray((data as { elements?: unknown }).elements)
        ? (data as { elements: PPTElement[] }).elements
        : [];
    useBlackboardStore.getState().loadBoard(sceneId, elements);
  } catch (error) {
    // Not loaded: the pending log stays intact and the next op retries.
    console.warn('[blackboard] load failed', error);
  }
}

/** Fetch one scene's persisted board; no-op when it is already loaded. */
export async function fetchBlackboard(sceneId: string): Promise<void> {
  if (!sceneId) return;
  if (useBlackboardStore.getState().boards[sceneId]?.loaded) return;
  const stageId = useStageStore.getState().stage?.id;
  if (!stageId) return;
  await loadFromServer(stageId, sceneId);
}

// Cross-classroom isolation: another stage (different class/owner) in the
// same tab must not keep boards or pending writes from the previous one.
let lastStageId = useStageStore.getState().stage?.id;
useStageStore.subscribe((stageState) => {
  const stageId = stageState.stage?.id;
  if (stageId === lastStageId) return;
  lastStageId = stageId;
  pendingOps.clear();
  useBlackboardStore.setState({ boards: {}, dismissedThisTurn: false });
});
