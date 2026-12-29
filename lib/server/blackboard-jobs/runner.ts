/**
 * The process worker of the interactive blackboard queue, started from
 * `lib/server/runtime/workers.ts` and woken by the submit route.
 *
 * It follows the render queue's loop: scan for a claimable job, act on it
 * under a heartbeat lease, and stop acting the moment the heartbeat finds
 * the lease gone. PostgreSQL decides who acts on a job; this process only
 * keeps its own count. A job left `running` by a crashed process goes stale
 * and is claimed again; a row that keeps coming back past the attempt limit
 * is failed instead of circling forever.
 *
 * One generation runs under an abort signal with a per-attempt deadline
 * (`BLACKBOARD_LLM_TIMEOUT_MS`), so a hung provider fails the job rather
 * than holding the worker.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';
import { BLACKBOARD_MAX_ATTEMPTS } from '@/lib/server/blackboard-generation/prompt';
import {
  BlackboardGenerationError,
  generateBlackboardSvg,
} from '@/lib/server/blackboard-generation/generate';
import type { TokenUsageSummary } from '@/lib/server/blackboard-generation/usage';

import {
  claimBlackboardJob,
  failBlackboardJob,
  heartbeatBlackboardJob,
  releaseBlackboardJob,
  succeedBlackboardJob,
  type BlackboardJobLease,
  type ClaimedBlackboardJob,
} from './store';

const log = createLogger('BlackboardJobRunner');

/** A lease nobody refreshes for this long belongs to a dead process. */
export const BLACKBOARD_JOB_LEASE_TTL_MS = 30_000;
export const BLACKBOARD_JOB_POLL_MS = 2000;
/** Claims a job may survive (first run plus crash re-runs) before it fails. */
export const BLACKBOARD_JOB_MAX_ATTEMPTS = BLACKBOARD_MAX_ATTEMPTS;

export interface BlackboardGenerationOutcome {
  svg: string;
  usage: TokenUsageSummary;
}

/** What the runner needs from the queue and from the generator (tests swap it). */
export interface BlackboardJobDeps {
  claim(workerId: string): Promise<ClaimedBlackboardJob | null>;
  generate(input: {
    ownerId: string;
    requirement: string;
    signal?: AbortSignal;
  }): Promise<BlackboardGenerationOutcome>;
  heartbeat(lease: BlackboardJobLease): Promise<boolean>;
  succeed(lease: BlackboardJobLease, result: BlackboardGenerationOutcome): Promise<boolean>;
  fail(
    lease: BlackboardJobLease,
    failure: { code: string; message: string; usage?: TokenUsageSummary },
  ): Promise<boolean>;
  release(lease: BlackboardJobLease): Promise<void>;
}

export const defaultBlackboardJobDeps: BlackboardJobDeps = {
  claim: (workerId) => claimBlackboardJob(workerId, { leaseTtlMs: BLACKBOARD_JOB_LEASE_TTL_MS }),
  generate: (input) => generateBlackboardSvg(input),
  heartbeat: (lease) => heartbeatBlackboardJob(lease),
  succeed: (lease, result) => succeedBlackboardJob(lease, result),
  fail: (lease, failure) => failBlackboardJob(lease, failure),
  release: async (lease) => {
    await releaseBlackboardJob(lease);
  },
};

export type BlackboardJobRunOutcome = 'succeeded' | 'failed' | 'lost' | 'released';

/**
 * Run one claimed job to its end. Exported so the contract (crash guard,
 * lease loss, failure recording) is testable without PostgreSQL.
 */
export async function executeClaimedBlackboardJob(
  claim: ClaimedBlackboardJob,
  deps: BlackboardJobDeps,
  shutdown?: AbortSignal,
  options: { heartbeatIntervalMs?: number } = {},
): Promise<BlackboardJobRunOutcome> {
  // This claim is one too many: the job already consumed every allowed run,
  // each of which left the row `running` with a stale lease.
  if (claim.job.attempt > BLACKBOARD_JOB_MAX_ATTEMPTS) {
    await deps.fail(claim.lease, {
      code: 'worker_crashed',
      message: `The generation worker stopped ${BLACKBOARD_JOB_MAX_ATTEMPTS} times on this job.`,
    });
    log.warn(`blackboard job ${claim.job.id} abandoned after ${claim.job.attempt} claims`);
    return 'failed';
  }

  const controller = new AbortController();
  const forwardShutdown = () => controller.abort();
  shutdown?.addEventListener('abort', forwardShutdown, { once: true });
  let leaseLost = false;
  const heartbeat = setInterval(
    () => {
      void deps
        .heartbeat(claim.lease)
        .then((held) => {
          if (!held && !controller.signal.aborted) {
            leaseLost = true;
            controller.abort();
          }
        })
        .catch((error) => log.warn(`blackboard job ${claim.job.id} heartbeat failed`, error));
    },
    options.heartbeatIntervalMs ?? Math.max(1_000, Math.floor(BLACKBOARD_JOB_LEASE_TTL_MS / 3)),
  );
  heartbeat.unref?.();

  try {
    const result = await deps.generate({
      ownerId: claim.job.ownerId,
      requirement: claim.job.requirement,
      signal: controller.signal,
    });
    if (leaseLost) return 'lost';
    if (shutdown?.aborted) {
      await deps.release(claim.lease);
      return 'released';
    }
    const held = await deps.succeed(claim.lease, result);
    if (held) log.info(`blackboard job ${claim.job.id} succeeded`);
    return held ? 'succeeded' : 'lost';
  } catch (error) {
    if (leaseLost) return 'lost';
    if (shutdown?.aborted) {
      await deps.release(claim.lease);
      return 'released';
    }
    const usage = error instanceof BlackboardGenerationError ? error.usage : undefined;
    const code = error instanceof BlackboardGenerationError ? error.code : 'generation_failed';
    const message =
      error instanceof BlackboardGenerationError
        ? error.message
        : 'Blackboard generation failed unexpectedly.';
    // The full error stays in the log; the stored message is bounded above.
    log.warn(`blackboard job ${claim.job.id} failed [${code}]:`, error);
    const held = await deps.fail(claim.lease, { code, message, ...(usage ? { usage } : {}) });
    return held ? 'failed' : 'lost';
  } finally {
    clearInterval(heartbeat);
    shutdown?.removeEventListener('abort', forwardShutdown);
  }
}

export interface BlackboardJobRunnerHandle {
  workerId: string;
  /** Scan now (a job was just queued). */
  wake(): void;
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

export interface BlackboardJobRunnerOptions {
  workerId?: string;
  deps?: BlackboardJobDeps;
  pollIntervalMs?: number;
  leaseTtlMs?: number;
  concurrency?: number;
}

const RUNNER_KEY = Symbol.for('openmaic.blackboard-jobs.runner');
const runnerState = globalThis as typeof globalThis & {
  [RUNNER_KEY]?: BlackboardJobRunnerHandle;
};

/** Ask this process's runner to scan now (a job was just submitted). */
export function wakeBlackboardJobRunner(): void {
  runnerState[RUNNER_KEY]?.wake();
}

export function startBlackboardJobRunner(
  options: BlackboardJobRunnerOptions = {},
): BlackboardJobRunnerHandle {
  const existing = runnerState[RUNNER_KEY];
  if (existing) return existing;

  const workerId = options.workerId ?? `${process.pid}:${randomUUID()}`;
  const leaseTtlMs = options.leaseTtlMs ?? BLACKBOARD_JOB_LEASE_TTL_MS;
  const deps =
    options.deps ??
    ({
      ...defaultBlackboardJobDeps,
      claim: (worker: string) => claimBlackboardJob(worker, { leaseTtlMs }),
    } satisfies BlackboardJobDeps);
  const pollIntervalMs = options.pollIntervalMs ?? BLACKBOARD_JOB_POLL_MS;
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const shutdown = new AbortController();
  const running = new Set<string>();
  let stopping = false;
  let scanning = false;
  let rescan = false;

  const scan = async (): Promise<void> => {
    if (stopping) return;
    if (scanning) {
      rescan = true;
      return;
    }
    scanning = true;
    try {
      do {
        rescan = false;
        while (running.size < concurrency && !stopping) {
          let claim: ClaimedBlackboardJob | null = null;
          try {
            claim = await deps.claim(workerId);
          } catch (error) {
            log.warn('claiming a blackboard job failed', error);
            break;
          }
          if (!claim) break;
          const jobId = claim.job.id;
          if (running.has(jobId)) break;
          const done = executeClaimedBlackboardJob(claim, deps, shutdown.signal)
            .catch((error) => log.error(`blackboard job ${jobId} crashed the runner`, error))
            .finally(() => running.delete(jobId));
          running.add(jobId);
          void done;
        }
      } while (rescan && !stopping);
    } finally {
      scanning = false;
    }
  };

  const timer = setInterval(() => void scan(), pollIntervalMs);
  timer.unref?.();
  void scan();

  const handle: BlackboardJobRunnerHandle = {
    workerId,
    wake() {
      void scan();
    },
    async stop() {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      shutdown.abort();
      const deadline = Date.now() + 30_000;
      while (running.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (runnerState[RUNNER_KEY] === handle) delete runnerState[RUNNER_KEY];
    },
  };
  runnerState[RUNNER_KEY] = handle;
  return handle;
}
