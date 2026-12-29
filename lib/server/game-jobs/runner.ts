/**
 * The process worker of the interactive game queue, started from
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
 * (`GAME_LLM_TIMEOUT_MS`), so a hung provider fails the job rather than
 * holding the worker.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '@/lib/logger';
import { GAME_MAX_ATTEMPTS } from '@/lib/server/game-generation/prompt';
import { GameGenerationError, generateGameHtml } from '@/lib/server/game-generation/generate';
import type { TokenUsageSummary } from '@/lib/server/game-generation/usage';

import {
  claimGameJob,
  failGameJob,
  heartbeatGameJob,
  releaseGameJob,
  succeedGameJob,
  type GameJobLease,
  type ClaimedGameJob,
} from './store';

const log = createLogger('GameJobRunner');

/** A lease nobody refreshes for this long belongs to a dead process. */
export const GAME_JOB_LEASE_TTL_MS = 30_000;
export const GAME_JOB_POLL_MS = 2000;
/** Claims a job may survive (first run plus crash re-runs) before it fails. */
export const GAME_JOB_MAX_ATTEMPTS = GAME_MAX_ATTEMPTS;

export interface GameGenerationOutcome {
  html: string;
  usage: TokenUsageSummary;
}

/** What the runner needs from the queue and from the generator (tests swap it). */
export interface GameJobDeps {
  claim(workerId: string): Promise<ClaimedGameJob | null>;
  generate(input: {
    ownerId: string;
    requirement: string;
    signal?: AbortSignal;
  }): Promise<GameGenerationOutcome>;
  heartbeat(lease: GameJobLease): Promise<boolean>;
  succeed(lease: GameJobLease, result: GameGenerationOutcome): Promise<boolean>;
  fail(
    lease: GameJobLease,
    failure: { code: string; message: string; usage?: TokenUsageSummary },
  ): Promise<boolean>;
  release(lease: GameJobLease): Promise<void>;
}

export const defaultGameJobDeps: GameJobDeps = {
  claim: (workerId) => claimGameJob(workerId, { leaseTtlMs: GAME_JOB_LEASE_TTL_MS }),
  generate: (input) => generateGameHtml(input),
  heartbeat: (lease) => heartbeatGameJob(lease),
  succeed: (lease, result) => succeedGameJob(lease, result),
  fail: (lease, failure) => failGameJob(lease, failure),
  release: async (lease) => {
    await releaseGameJob(lease);
  },
};

export type GameJobRunOutcome = 'succeeded' | 'failed' | 'lost' | 'released';

/**
 * Run one claimed job to its end. Exported so the contract (crash guard,
 * lease loss, failure recording) is testable without PostgreSQL.
 */
export async function executeClaimedGameJob(
  claim: ClaimedGameJob,
  deps: GameJobDeps,
  shutdown?: AbortSignal,
  options: { heartbeatIntervalMs?: number } = {},
): Promise<GameJobRunOutcome> {
  // This claim is one too many: the job already consumed every allowed run,
  // each of which left the row `running` with a stale lease.
  if (claim.job.attempt > GAME_JOB_MAX_ATTEMPTS) {
    await deps.fail(claim.lease, {
      code: 'worker_crashed',
      message: `The game job was claimed more than ${GAME_JOB_MAX_ATTEMPTS} times.`,
      usage: claim.job.usage ?? undefined,
    });
    return 'failed';
  }

  const controller = new AbortController();
  const forwardShutdown = () => controller.abort();
  shutdown?.addEventListener('abort', forwardShutdown, { once: true });
  // Two ways this run stops being the one that may write: the lease went
  // stale (another process owns the job) or this worker is shutting down.
  // Both are checked before any write, so a lost lease can never be
  // clobbered by a worker that no longer holds it.
  let leaseLost = false;
  const beat = setInterval(
    () => {
      void deps
        .heartbeat(claim.lease)
        .then((held) => {
          if (!held && !controller.signal.aborted) {
            leaseLost = true;
            controller.abort();
          }
        })
        .catch((error) => log.warn(`[game-job] heartbeat failed [job=${claim.job.id}]`, error));
    },
    options.heartbeatIntervalMs ?? Math.max(1_000, Math.floor(GAME_JOB_LEASE_TTL_MS / 3)),
  );
  beat.unref?.();

  try {
    let outcome: GameJobRunOutcome;
    try {
      const result = await deps.generate({
        ownerId: claim.job.ownerId,
        requirement: claim.job.requirement,
        signal: controller.signal,
      });
      if (leaseLost) outcome = 'lost';
      else if (shutdown?.aborted) {
        await deps.release(claim.lease);
        outcome = 'released';
      } else {
        outcome = (await deps.succeed(claim.lease, result)) ? 'succeeded' : 'lost';
      }
    } catch (error) {
      if (leaseLost) {
        log.warn(`[game-job] lease lost while generating [job=${claim.job.id}]`);
        outcome = 'lost';
      } else if (shutdown?.aborted) {
        // Hand the job back rather than failing it: another process may pick
        // it up the moment the lease goes stale.
        await deps.release(claim.lease);
        outcome = 'released';
      } else if (error instanceof GameGenerationError) {
        // A generation error is the job's own outcome: record it under the
        // lease, but only while the lease is still ours.
        outcome = (await deps.fail(claim.lease, {
          code: error.code,
          message: error.message,
          usage: error.usage,
        }))
          ? 'failed'
          : 'lost';
      } else {
        log.warn(`[game-job] unexpected error [job=${claim.job.id}]:`, error);
        // The full error stays in the log; the stored message is bounded above.
        outcome = (await deps.fail(claim.lease, {
          code: 'generation_failed',
          message: 'Game generation failed unexpectedly.',
        }))
          ? 'failed'
          : 'lost';
      }
    }
    return outcome;
  } finally {
    clearInterval(beat);
    shutdown?.removeEventListener('abort', forwardShutdown);
  }
}

export interface GameJobRunnerHandle {
  /** The id this process claims with; useful in logs. */
  workerId: string;
  /** Ask the runner to scan now (a route just queued a job). */
  wake(): void;
  /** Stop scanning and let in-flight jobs finish. */
  stop(): Promise<void>;
}

const runnerState = globalThis as typeof globalThis & {
  gameJobRunner?: GameJobRunnerHandle;
};

export function startGameJobRunner({
  pollIntervalMs = GAME_JOB_POLL_MS,
  deps = defaultGameJobDeps,
}: {
  pollIntervalMs?: number;
  deps?: GameJobDeps;
} = {}): GameJobRunnerHandle {
  // The submit route must not queue behind a runner this process already
  // started: one runner per process, reusing the first one's handle.
  if (runnerState.gameJobRunner) return runnerState.gameJobRunner;

  const workerId = randomUUID();
  const shutdown = new AbortController();
  const running = new Set<string>();
  let stopping = false;
  let scanning = false;
  let rescan = false;

  const scan = async (): Promise<void> => {
    if (stopping) return;
    if (scanning) {
      // A scan started while another is running: queue one more pass instead
      // of dropping the wake (the submit route relies on it).
      rescan = true;
      return;
    }
    scanning = true;
    try {
      do {
        rescan = false;
        while (!stopping && !shutdown.signal.aborted) {
          let claim: ClaimedGameJob | null = null;
          try {
            claim = await deps.claim(workerId);
          } catch (error) {
            log.error('[game-job] claim failed:', error);
            return;
          }
          if (!claim) break;
          const jobId = claim.job.id;
          if (running.has(jobId)) {
            // The claim came back for a job this process is already
            // generating: hand it straight back instead of double-running it.
            await deps.release(claim.lease).catch(() => undefined);
            break;
          }
          const done = executeClaimedGameJob(claim, deps, shutdown.signal)
            .catch((error) => {
              log.error(`[game-job] runner failed [job=${jobId}]:`, error);
            })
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

  const handle: GameJobRunnerHandle = {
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
      if (runnerState.gameJobRunner === handle) delete runnerState.gameJobRunner;
    },
  };
  runnerState.gameJobRunner = handle;
  return handle;
}

/**
 * Wake the runner this process already started, if any. The submit route
 * calls it right after queueing a job so the wait is one poll interval at
 * most even when the timer has not fired yet.
 */
export function wakeGameJobRunner(): void {
  runnerState.gameJobRunner?.wake();
}
