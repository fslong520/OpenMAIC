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
 *   including `clear` tombstones. A server read replays that log over the
 *   fetched elements (clear wipes, appends re-add, deduped by id).
 * - Persistence is a per-scene drain: each queue task walks the pending log
 *   from the head. Confirmed writes are dropped; permanent 4xx rejections
 *   are dropped, removed from the local board and surfaced with a toast;
 *   5xx/network failures are retried a bounded number of times and, if
 *   still failing, stay in the log so the NEXT task drains them again —
 *   a failed write is never silently lost. 409 discards the rejected op,
 *   removes it locally, re-reads server truth and toasts.
 * - Reads carry a per-scene sequence token; stale responses (a dialog fetch
 *   racing the queue, or anything in flight when an op is dropped) are
 *   discarded instead of overwriting confirmed state.
 * - Tasks and reads abort when the stage changed, so one tab switching
 *   classrooms never replays another class's writes.
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import {
  buildBlackboardElement,
  isBlackboardAction,
  type BlackboardElement,
} from '@/lib/blackboard/elements';
import { getClientTranslation } from '@/lib/i18n';
import { useStageStore } from '@/lib/store/stage';

export interface BlackboardScene {
  elements: BlackboardElement[];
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
  loadBoard: (sceneId: string, serverElements: BlackboardElement[]) => void;
}

type PersistOp = { kind: 'append'; element: BlackboardElement } | { kind: 'clear' };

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

/** Server history replayed through the pending log: clear wipes, appends re-add. */
function replayServerBoard(
  sceneId: string,
  serverElements: BlackboardElement[],
): BlackboardElement[] {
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

const MAX_POST_ATTEMPTS = 3;

// Per-scene read token: only the newest read may apply, and dropping an op
// expires every read issued before it (its snapshot predates the write).
const readSeq = new Map<string, number>();

function bumpReadSeq(sceneId: string): void {
  readSeq.set(sceneId, (readSeq.get(sceneId) ?? 0) + 1);
}

function dropPendingOp(sceneId: string, op: PersistOp): void {
  const log = pendingOps.get(sceneId);
  if (!log) return;
  const index = log.indexOf(op);
  if (index >= 0) log.splice(index, 1);
  bumpReadSeq(sceneId);
}

function removeLocalElement(sceneId: string, elementId: string): void {
  useBlackboardStore.setState((state) => {
    const board = state.boards[sceneId];
    if (!board) return state;
    return {
      boards: {
        ...state.boards,
        [sceneId]: { ...board, elements: board.elements.filter((e) => e.id !== elementId) },
      },
    };
  });
}

function stageStill(stageId: string): boolean {
  return useStageStore.getState().stage?.id === stageId;
}

type PostOutcome = 'done' | 'retry';

async function postOp(stageId: string, sceneId: string, op: PersistOp): Promise<PostOutcome> {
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
  if (response.ok) {
    dropPendingOp(sceneId, op);
    return 'done';
  }
  if (response.status === 409) {
    // Discard the rejected write, take it off the local board so a failed
    // re-read cannot leave it behind, then converge to server truth.
    dropPendingOp(sceneId, op);
    if (op.kind === 'append') removeLocalElement(sceneId, op.element.id);
    await loadFromServer(stageId, sceneId);
    toast.error(getClientTranslation('blackboard.persistConflict'));
    return 'done';
  }
  if (response.status >= 400 && response.status < 500) {
    // Permanent rejection (schema/validation): drop the op, remove it from
    // the board, tell the user — it must not linger as an unsaved ghost.
    dropPendingOp(sceneId, op);
    if (op.kind === 'append') removeLocalElement(sceneId, op.element.id);
    else await loadFromServer(stageId, sceneId);
    toast.error(getClientTranslation('blackboard.persistRejected'));
    return 'done';
  }
  // 5xx / unexpected: keep the op, let the caller retry or hand it to the
  // next drain task.
  return 'retry';
}

/**
 * Walk this scene's pending log from the head: confirm, discard or retry
 * each op in order. Retries are bounded per task; a still-failing op stays
 * at the head for the next task to drain, so a transient 500 never turns
 * into silent data loss.
 */
async function drainScene(stageId: string, sceneId: string): Promise<void> {
  if (!stageStill(stageId)) return;
  if (!useBlackboardStore.getState().boards[sceneId]?.loaded) {
    await loadFromServer(stageId, sceneId);
  }
  while (stageStill(stageId)) {
    const log = pendingOps.get(sceneId);
    const op = log && log.length > 0 ? log[0] : null;
    if (!op) return;
    let outcome: PostOutcome = 'retry';
    for (let attempt = 0; attempt < MAX_POST_ATTEMPTS && stageStill(stageId); attempt += 1) {
      outcome = await postOp(stageId, sceneId, op);
      if (outcome !== 'retry') break;
    }
    if (outcome === 'retry') {
      // Out of attempts: keep the op pending; the next task (or the next
      // read replay) picks it up. Never drop it silently.
      console.warn('[blackboard] persist failed; op kept for next drain', sceneId);
      return;
    }
  }
}

function enqueuePersist(stageId: string, sceneId: string): void {
  persistQueue = persistQueue
    .then(() => drainScene(stageId, sceneId))
    .catch((error: unknown) => {
      console.warn('[blackboard] persist queue failed', error);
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
        : { kind: 'append', element: built.element as BlackboardElement };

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
    enqueuePersist(stageId, sceneId);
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
  // Stage switched while queued: never read or apply another class's board.
  if (!stageStill(stageId)) return;
  const seq = (readSeq.get(sceneId) ?? 0) + 1;
  readSeq.set(sceneId, seq);
  try {
    const response = await fetch(
      `/api/classroom/blackboard?stageId=${encodeURIComponent(stageId)}&sceneId=${encodeURIComponent(sceneId)}`,
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (readSeq.get(sceneId) !== seq) return; // stale: a newer read or a dropped op won
    const elements =
      data && typeof data === 'object' && Array.isArray((data as { elements?: unknown }).elements)
        ? (data as { elements: BlackboardElement[] }).elements
        : [];
    useBlackboardStore.getState().loadBoard(sceneId, elements);
  } catch (error) {
    // Not loaded: the pending log stays intact and the next drain retries.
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

/**
 * Snapshot selector for the dialog: returns the stored array reference or
 * undefined and NEVER allocates, so useSyncExternalStore sees a stable
 * snapshot for an unchanged state (an inline `?? []` here caused the
 * "getSnapshot should be cached" infinite-loop error on real devices).
 */
export function selectSceneElements(
  state: BlackboardStoreState,
  sceneId: string | null | undefined,
): BlackboardElement[] | undefined {
  return sceneId ? state.boards[sceneId]?.elements : undefined;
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
