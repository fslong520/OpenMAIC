/**
 *   POST /api/generate-blackboard
 *     Queue one interactive blackboard generation: `{ requirement }` — a
 *     single knowledge point. Nothing else in the body is read, so a caller
 *     cannot override the provider, model or key: those come from the
 *     server's `chat-adapter` slot, checked here before the job exists (400
 *     with the same model error codes the classroom API answers with). 202
 *     with `jobId`, `status: "queued"`, an absolute `pollUrl`, the poll
 *     interval and an all-zero `usage`; the job itself runs in
 *     `lib/server/blackboard-jobs/`. An owner that already holds the
 *     configured number of unfinished jobs (2 by default) is refused with
 *     429 `ACTIVE_RUN_LIMIT`, so one caller cannot queue without bound
 *     behind the single global worker.
 */
import { type NextRequest } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import { buildRequestOrigin } from '@/lib/server/classroom-storage';
import { ownerApiError, withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { createLogger } from '@/lib/logger';
import { ModelConfigurationError, SlotRequirementError } from '@/lib/server/model-config/llm';
import {
  backgroundWorkspaceId,
  SlotDisabledError,
  SlotUnassignedError,
} from '@/lib/server/model-config/runtime';
import { resolveModel } from '@/lib/server/resolve-model';
import { MAX_START_BODY_BYTES, readJsonBody } from '@/lib/server/generation/run/input';
import {
  wakeBlackboardJobRunner,
  BLACKBOARD_JOB_POLL_MS,
} from '@/lib/server/blackboard-jobs/runner';
import { createBlackboardJob } from '@/lib/server/blackboard-jobs/store';
import { usageSummary } from '@/lib/usage/collector';

const log = createLogger('GenerateBlackboard API');

/** One knowledge point, not a course: a long requirement is a mistake, not a feature. */
const REQUIREMENT_MAX_LENGTH = 4000;

export const runtime = 'nodejs';

type ModelRefusal = { code: 'MISSING_MODEL' | 'MODEL_CONFIG_INVALID'; message: string };

/** Why `chat-adapter` resolves to no usable model for the owner, or null when it resolves. */
async function chatAdapterRefusal(ownerId: string): Promise<ModelRefusal | null> {
  try {
    await resolveModel({
      stage: 'chat-adapter',
      workspaceId: await backgroundWorkspaceId(ownerId),
    });
    return null;
  } catch (error) {
    if (
      error instanceof SlotUnassignedError ||
      error instanceof SlotDisabledError ||
      error instanceof SlotRequirementError
    ) {
      return { code: 'MISSING_MODEL', message: error.message };
    }
    if (error instanceof ModelConfigurationError) {
      return { code: 'MODEL_CONFIG_INVALID', message: error.message };
    }
    throw error;
  }
}

export async function POST(req: NextRequest) {
  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { ownerId } = principal;
    const body = await readJsonBody(req, MAX_START_BODY_BYTES);
    if (!body.ok) {
      return ownerApiError('INVALID_REQUEST', body.status, body.message, responseHeaders);
    }
    const raw = (body.value ?? {}) as Record<string, unknown>;
    // `requirement` is the only business field. provider/model/key fields are
    // not read at all: an unknown key can never influence the slot resolution.
    const requirement = typeof raw.requirement === 'string' ? raw.requirement.trim() : '';
    if (!requirement) {
      return ownerApiError(
        'MISSING_REQUIRED_FIELD',
        400,
        'Missing required field: requirement',
        responseHeaders,
      );
    }
    if (requirement.length > REQUIREMENT_MAX_LENGTH) {
      return ownerApiError(
        'INVALID_REQUEST',
        400,
        `requirement must be at most ${REQUIREMENT_MAX_LENGTH} characters`,
        responseHeaders,
      );
    }

    try {
      const refusal = await chatAdapterRefusal(ownerId);
      if (refusal) return ownerApiError(refusal.code, 400, refusal.message, responseHeaders);
    } catch (error) {
      log.error('Blackboard model availability check failed:', error);
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to check model availability',
        responseHeaders,
      );
    }

    try {
      const created = await createBlackboardJob({ ownerId, requirement });
      if ('refused' in created) {
        // The queue is one global worker: an owner that queued without bound
        // would spend the shared model budget and starve every other owner.
        return ownerApiError(
          'ACTIVE_RUN_LIMIT',
          429,
          'Too many blackboard generation jobs are already queued or running for this owner',
          responseHeaders,
        );
      }
      wakeBlackboardJobRunner();
      return withOwnerResponseHeaders(
        apiSuccess(
          {
            jobId: created.id,
            status: 'queued',
            pollUrl: `${buildRequestOrigin(req)}/api/generate-blackboard/${created.id}`,
            pollIntervalMs: BLACKBOARD_JOB_POLL_MS,
            usage: usageSummary(null),
          },
          202,
        ),
        responseHeaders,
      );
    } catch (error) {
      log.error(
        `Blackboard job creation failed [requirement="${requirement.slice(0, 60)}..."]:`,
        error,
      );
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to create blackboard generation job',
        responseHeaders,
      );
    }
  });
}
