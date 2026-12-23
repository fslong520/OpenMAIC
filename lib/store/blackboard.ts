/**
 * Classroom blackboard store — per-scene boards for the bb_* channel.
 *
 * Separate from stage.whiteboard and the wb_* ActionEngine: bb_* action
 * events land here in arrival order, each scene keeps its own board, and
 * writes are persisted server-side (owner scoped) through
 * /api/classroom/blackboard. Auto-show: the first write of a turn pops the
 * dialog unless the user closed it during this turn; the button can reopen.
 *
 * `loaded` flips only on a successful server read. A write before any read
 * (fresh page load) queues the POST behind a GET + merge, so the board ends
 * up as server history first and local writes after — history is never
 * dropped by the first write of a session.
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

// One queue per page: bb_* events apply to the UI immediately, while their
// persistence POSTs run in arrival order so the server op log matches.
let persistQueue: Promise<void> = Promise.resolve();

/** Test seam: wait for queued persistence writes. */
export function __blackboardPersistBarrier(): Promise<void> {
  return persistQueue;
}

function enqueuePersist(stageId: string, sceneId: string, op: Record<string, unknown>): void {
  persistQueue = persistQueue.then(async () => {
    try {
      // First write of this page: pull server history before the POST so a
      // refresh-then-write flow shows old board + new write, never new-only.
      if (!useBlackboardStore.getState().boards[sceneId]?.loaded) {
        await loadFromServer(stageId, sceneId);
      }
      const response = await fetch('/api/classroom/blackboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stageId, sceneId, ...op }),
      });
      if (response.status === 409) {
        // The server op log moved: converge the visible board to server
        // truth and tell the user instead of failing silently.
        await loadFromServer(stageId, sceneId);
        toast.error(getClientTranslation('blackboard.persistConflict'));
        return;
      }
      if (!response.ok) {
        throw new Error(`blackboard persist failed: HTTP ${response.status}`);
      }
    } catch (error) {
      // Optimistic UI stays; a failed write is logged, never thrown into the
      // stream consumer. Refresh will refetch whatever the server committed.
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

    set((state) => {
      const board = state.boards[sceneId] ?? { elements: [], loaded: false };
      const elements =
        actionName === 'bb_clear' ? [] : [...board.elements, built.element as PPTElement];
      return {
        boards: { ...state.boards, [sceneId]: { elements, loaded: board.loaded } },
        open: state.dismissedThisTurn ? state.open : true,
      };
    });

    const stageId = useStageStore.getState().stage?.id;
    if (!stageId) return;
    const op =
      actionName === 'bb_clear' ? { op: 'clear' } : { op: 'append', element: built.element };
    enqueuePersist(stageId, sceneId, op);
  },

  setOpen(open) {
    set(open ? { open: true } : { open: false, dismissedThisTurn: true });
  },

  beginTurn() {
    set({ dismissedThisTurn: false });
  },

  /**
   * Merge server history with local optimistic writes: server elements
   * first, then local ones the server does not have yet (deduped by id).
   * Only called from a successful read, so `loaded` flips here — never on
   * an optimistic write.
   */
  loadBoard(sceneId, serverElements) {
    if (!sceneId) return;
    set((state) => {
      const localPending = state.boards[sceneId]?.elements ?? [];
      const serverIds = new Set(serverElements.map((element) => element.id));
      const pending = localPending.filter((element) => !serverIds.has(element.id));
      return {
        boards: {
          ...state.boards,
          [sceneId]: { elements: [...serverElements, ...pending], loaded: true },
        },
      };
    });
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
