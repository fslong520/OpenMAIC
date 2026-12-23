/**
 * Classroom blackboard persistence (owner scoped).
 *
 * Reuses the whiteboard runtime store under its own scope kind, so the
 * blackboard lives beside — never inside — the classroom whiteboard and the
 * stage document. One board per (owner, stage, scene): the scene id is part
 * of the runtime session id, the stage is the runtime partition, and the
 * learner key is the request owner, exactly as for the native whiteboard.
 */

import 'server-only';

import { randomUUID } from 'node:crypto';
import { guardedServerRuntimeStore } from '@/lib/persistence/runtime-tombstone-guard';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import {
  createWhiteboardRuntimeService,
  type WhiteboardRuntimeService,
} from '@/lib/whiteboard/runtime/store';
import {
  WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
  type WhiteboardRuntimeOperationV1,
  type WhiteboardRuntimePayloadV1,
} from '@/lib/whiteboard/runtime/types';

export const CLASSROOM_BLACKBOARD_KIND = 'classroomBlackboard';

export function classroomBlackboardSessionId(sceneId: string): string {
  return `classroom-blackboard:${sceneId}`;
}

/**
 * Null only when the deployment has no database at all (session-only
 * blackboard, reported to clients as persisted:false). Provider or database
 * initialization failures throw so the route answers 500 instead of
 * silently dropping persistence behind a 200.
 */
export async function createClassroomBlackboardService(
  ownerId: string,
  sceneId: string,
): Promise<WhiteboardRuntimeService | null> {
  if (!process.env.DATABASE_URL) return null;
  const provider = await getServerPersistenceProvider(process.env.DATABASE_URL);
  return createWhiteboardRuntimeService({
    store: guardedServerRuntimeStore(provider.runtimeStore, provider.pool),
    scope: { kind: CLASSROOM_BLACKBOARD_KIND, sessionId: classroomBlackboardSessionId(sceneId) },
    resolveLearnerKey: () => ownerId,
  });
}

export function classroomBlackboardPayload(
  operation: WhiteboardRuntimeOperationV1,
): WhiteboardRuntimePayloadV1 {
  return {
    payloadVersion: WHITEBOARD_RUNTIME_PAYLOAD_VERSION,
    operationId: `classroom-blackboard:${randomUUID()}`,
    operation,
  };
}

/** Ids come from the app (nanoid/uuid); refuse anything else up front. */
export function isValidBlackboardId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    /^[A-Za-z0-9_.:-]+$/.test(value)
  );
}
