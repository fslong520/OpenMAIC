/**
 * Classroom blackboard persistence API.
 *
 * GET  ?stageId=&sceneId=            → owner-scoped board for one scene
 * POST { stageId, sceneId, op }      → append one element or clear the board
 *
 * Owner scope comes from the request credential (resolveRequestOwner), never
 * from the body. Appends reconcile against the runtime seq with a bounded
 * retry so concurrent classroom writers converge instead of failing.
 */

import { NextRequest, NextResponse } from 'next/server';
import { RuntimeAppendConflictError } from '@openmaic/storage';
import { WhiteboardRuntimeNoChangeError } from '@/lib/whiteboard/runtime/types';
import { resolveRequestOwner } from '@/lib/server/identity/resolve';
import { invalidOwnerCredentialResponse } from '@/lib/server/identity/with-owner';
import {
  classroomBlackboardPayload,
  createClassroomBlackboardService,
  isValidBlackboardId,
} from '@/lib/blackboard/server';
import { validateStoredBlackboardElement } from '@/lib/blackboard/elements';

function badRequest(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 400 });
}

/** Service construction failures are 500s, never a silent session-only 200. */
async function openService(ownerId: string, sceneId: string) {
  try {
    return await createClassroomBlackboardService(ownerId, sceneId);
  } catch (error) {
    console.warn('[blackboard] persistence init failed', error);
    throw new Error('BLACKBOARD_PERSISTENCE_UNAVAILABLE');
  }
}

export async function GET(req: NextRequest) {
  const owner = await resolveRequestOwner(req);
  if (!owner.ok) return invalidOwnerCredentialResponse();

  const stageId = req.nextUrl.searchParams.get('stageId');
  const sceneId = req.nextUrl.searchParams.get('sceneId');
  if (!isValidBlackboardId(stageId) || !isValidBlackboardId(sceneId)) {
    return badRequest('stageId and sceneId are required.');
  }

  let service: Awaited<ReturnType<typeof openService>>;
  try {
    service = await openService(owner.principal.ownerId, sceneId);
  } catch {
    return NextResponse.json({ error: 'blackboard persistence unavailable' }, { status: 500 });
  }
  if (!service) {
    return NextResponse.json({ elements: [], lastSeq: null, persisted: false });
  }
  try {
    const state = await service.read(stageId);
    return NextResponse.json({
      elements: state.whiteboard?.elements ?? [],
      lastSeq: state.lastSeq,
      persisted: true,
    });
  } catch (error) {
    console.warn('[blackboard] read failed', error);
    return NextResponse.json({ error: 'blackboard read failed' }, { status: 500 });
  }
}

const MAX_APPEND_ATTEMPTS = 3;

export async function POST(req: NextRequest) {
  const owner = await resolveRequestOwner(req);
  if (!owner.ok) return invalidOwnerCredentialResponse();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest('Invalid JSON body.');
  }
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (!record) return badRequest('Body must be an object.');
  const { stageId, sceneId, op, element } = record;
  if (!isValidBlackboardId(stageId) || !isValidBlackboardId(sceneId)) {
    return badRequest('stageId and sceneId are required.');
  }
  if (op !== 'append' && op !== 'clear') {
    return badRequest('op must be append or clear.');
  }
  if (op === 'append') {
    if (!element || typeof element !== 'object' || Array.isArray(element)) {
      return badRequest('append requires an element object.');
    }
    const elementError = validateStoredBlackboardElement(element);
    if (elementError) return badRequest(`element rejected: ${elementError}`);
  }

  let service: Awaited<ReturnType<typeof openService>>;
  try {
    service = await openService(owner.principal.ownerId, sceneId);
  } catch {
    return NextResponse.json({ error: 'blackboard persistence unavailable' }, { status: 500 });
  }
  if (!service) {
    return NextResponse.json({ elements: [], lastSeq: null, persisted: false });
  }

  const payload = classroomBlackboardPayload(
    op === 'clear'
      ? { kind: 'elements_cleared' }
      : { kind: 'element_added', element: element as never },
  );

  try {
    let lastKnownSeq: number | null = null;
    for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt += 1) {
      const state = await service.read(stageId);
      lastKnownSeq = state.lastSeq;
      // Clearing an already-empty board is a no-op the model is told to
      // make (bb_clear first), so answer idempotently instead of letting
      // the runtime's no-change error turn into a 500 that blocks the
      // client's persistence queue.
      if (op === 'clear' && (state.whiteboard?.elements?.length ?? 0) === 0) {
        return NextResponse.json({
          elements: [],
          lastSeq: state.lastSeq,
          persisted: true,
        });
      }
      try {
        const appended = await service.append({
          stageId,
          expectedLastSeq: state.lastSeq,
          payload,
        });
        return NextResponse.json({
          elements: appended.state.whiteboard?.elements ?? [],
          lastSeq: appended.state.lastSeq,
          persisted: true,
        });
      } catch (error) {
        if (error instanceof RuntimeAppendConflictError) continue;
        if (op === 'clear' && error instanceof WhiteboardRuntimeNoChangeError) {
          // A concurrent clear won the race: re-read and answer with the
          // current state so clear stays idempotent.
          const current = await service.read(stageId);
          return NextResponse.json({
            elements: current.whiteboard?.elements ?? [],
            lastSeq: current.lastSeq,
            persisted: true,
          });
        }
        throw error;
      }
    }
    return NextResponse.json(
      { error: 'blackboard write conflict', lastSeq: lastKnownSeq },
      { status: 409 },
    );
  } catch (error) {
    // Validation failures (bad element shape) surface as 400; anything else
    // is a server-side failure. The client keeps its optimistic board either way.
    const message = error instanceof Error ? error.message : String(error);
    if (/schema|invalid|contract|finite|element/i.test(message)) {
      return badRequest(message);
    }
    console.warn('[blackboard] write failed', error);
    return NextResponse.json({ error: 'blackboard write failed' }, { status: 500 });
  }
}
