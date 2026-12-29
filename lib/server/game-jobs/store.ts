/**
 * The rows of the interactive game generation queue: admission (the submit
 * route), the owner's reads (the poll and the download), and the
 * lease-fenced writes of the runner that generates each job. Schema:
 * `lib/persistence/game-jobs.ts`.
 *
 * Claiming follows the render queue: one `FOR UPDATE SKIP LOCKED` statement
 * decides which worker acts, so two processes can never generate the same
 * job, and every write names the `lease_generation` it claimed — a worker
 * that lost its lease (its heartbeat went stale, another process took the
 * job over) fails its own write instead of clobbering the new holder.
 */
import { randomUUID } from 'node:crypto';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';

import { ensureGameJobSchema } from '@/lib/persistence/game-jobs';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { TokenUsageSummary } from '@/lib/server/game-generation/usage';

export type GameJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface GameJob {
  id: string;
  ownerId: string;
  requirement: string;
  status: GameJobStatus;
  html: string | null;
  usage: TokenUsageSummary | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempt: number;
  leaseGeneration: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface GameJobLease {
  jobId: string;
  workerId: string;
  generation: number;
}

export interface ClaimedGameJob {
  job: GameJob;
  lease: GameJobLease;
}

interface GameJobRow extends Record<string, unknown> {
  id: string;
  owner_id: string;
  requirement: string;
  status: GameJobStatus;
  html: string | null;
  usage: TokenUsageSummary | null;
  error_code: string | null;
  error_message: string | null;
  attempt: number;
  lease_generation: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

const COLUMNS = `
  id, owner_id, requirement, status, html, usage, error_code, error_message,
  attempt, lease_generation, created_at, started_at, finished_at`;

const SCHEMA_STATE_KEY = Symbol.for('openmaic.game-jobs.schema');
const schemaState = globalThis as typeof globalThis & {
  [SCHEMA_STATE_KEY]?: { connectionString: string; ready: Promise<void> };
};

/** Provision the table on first use (same lazy pattern as the render queue). */
export async function gameJobsPersistence() {
  const connectionString = process.env.DATABASE_URL ?? '';
  const persistence = await getServerPersistenceProvider(connectionString);
  const cached = schemaState[SCHEMA_STATE_KEY];
  if (!cached || cached.connectionString !== connectionString) {
    const ready = withSchemaBootstrapLock(
      persistence.pool as unknown as ConnectableQueryable,
      ensureGameJobSchema,
    );
    schemaState[SCHEMA_STATE_KEY] = { connectionString, ready };
    ready.catch(() => {
      if (schemaState[SCHEMA_STATE_KEY]?.ready === ready) delete schemaState[SCHEMA_STATE_KEY];
    });
  }
  await schemaState[SCHEMA_STATE_KEY]!.ready;
  return persistence;
}

/** Forget the provisioned schema (tests that drop it). */
export function resetGameJobSchemaForTests(): void {
  delete schemaState[SCHEMA_STATE_KEY];
}
function mapJob(row: GameJobRow): GameJob {
  return {
    id: row.id,
    ownerId: row.owner_id,
    requirement: row.requirement,
    status: row.status,
    html: row.html,
    usage: (row.usage ?? null) as TokenUsageSummary | null,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    attempt: row.attempt,
    leaseGeneration: row.lease_generation,
    createdAt: new Date(row.created_at),
    startedAt: row.started_at ? new Date(row.started_at) : null,
    finishedAt: row.finished_at ? new Date(row.finished_at) : null,
  };
}

export class InvalidGameJobIdError extends Error {
  constructor() {
    super('Invalid game generation job id');
    this.name = 'InvalidGameJobIdError';
  }
}

/**
 * A job's default cap on how many unfinished jobs one owner may hold, as
 * `GAME_MAX_ACTIVE_JOBS_PER_OWNER`. The queue is one global worker: an owner
 * that queued without bound would spend the shared model budget and starve
 * every other owner.
 */
export function gameMaxActiveJobsPerOwner(): number {
  const raw = Number(process.env.GAME_MAX_ACTIVE_JOBS_PER_OWNER);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2;
}

/** The job for its owner, or `null` when it does not exist (or is not theirs). */
export async function findGameJobForOwner(jobId: string, ownerId: string): Promise<GameJob | null> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) return null;
  const { pool } = await gameJobsPersistence();
  const result = await pool.query(
    `SELECT ${COLUMNS} FROM game_jobs WHERE id = $1::text AND owner_id = $2::text LIMIT 1`,
    [jobId, ownerId],
  );
  const row = result.rows[0];
  return row ? mapJob(row as GameJobRow) : null;
}

/** How many of this owner's jobs are queued or running right now. */
export async function countActiveGameJobs(ownerId: string): Promise<number> {
  const { pool } = await gameJobsPersistence();
  const result = await pool.query(
    `SELECT count(*)::int AS active FROM game_jobs
      WHERE owner_id = $1::text AND status IN ('queued','running')`,
    [ownerId],
  );
  const value = (result.rows[0] as { active: number } | undefined)?.active;
  return typeof value === 'number' ? value : Number(result.rows[0]?.active ?? 0);
}

export type CreateGameJobInput = { ownerId: string; requirement: string };

/**
 * Queue a job for the owner, unless they already hold the active-job limit.
 * The count and the insert share one transaction under an advisory lock, so
 * two simultaneous submissions cannot both take the last slot.
 */
export async function createGameJob(
  input: CreateGameJobInput,
): Promise<{ id: string } | { refused: 'active_limit' }> {
  const { withTransaction } = await gameJobsPersistence();
  // The lock belongs to the transaction that counts and inserts: one taken on
  // the pool commits the moment its own statement does, so the count below
  // would run unlocked and two simultaneous submissions could both take the
  // last slot. Holding it for the whole transaction is what makes the count
  // and the insert one atomic admission.
  return withTransaction(async (tx) => {
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('openmaic-game-jobs-admission', 0))`,
    );
    const count = await tx.query(
      `SELECT count(*)::int AS active FROM game_jobs
        WHERE owner_id = $1::text AND status IN ('queued','running')`,
      [input.ownerId],
    );
    const active = Number((count.rows[0] as { active: number } | undefined)?.active ?? 0);
    if (active >= gameMaxActiveJobsPerOwner()) return { refused: 'active_limit' as const };

    const id = randomUUID();
    await tx.query(
      `INSERT INTO game_jobs (id, owner_id, requirement, status) VALUES ($1, $2, $3, 'queued')`,
      [id, input.ownerId, input.requirement],
    );
    return { id };
  });
}

/** A job by id, whatever its owner; the route applies the owner's own filter. */
export async function readGameJob(jobId: string): Promise<GameJob | null> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) throw new InvalidGameJobIdError();
  const { pool } = await gameJobsPersistence();
  const result = await pool.query(
    `SELECT ${COLUMNS} FROM game_jobs WHERE id = $1::text AND status IN ('queued','running','succeeded','failed') ORDER BY created_at DESC LIMIT 1`,
    [jobId],
  );
  const row = result.rows[0];
  return row ? mapJob(row as GameJobRow) : null;
}

export interface GameJobClaimOptions {
  leaseTtlMs?: number;
}

/**
 * The oldest claimable job for this worker. A row another worker holds a
 * live lease on is skipped, while one a dead process left `running` with a
 * stale lease is claimed again — otherwise the job would wait for a status
 * change that never comes; the attempt limit then fails it instead of
 * circling forever. The update fences on the lease generation it just
 * claimed, so a stale worker's later write cannot land.
 *
 * The `FOR UPDATE SKIP LOCKED` selection and the update that takes the job
 * run inside one transaction: two workers cannot both take the row the lock
 * is about to hand out, and every placeholder in both statements is bound —
 * PostgreSQL refuses a statement whose parameters it cannot type.
 */
export async function claimGameJob(
  workerId: string,
  options: GameJobClaimOptions = {},
): Promise<ClaimedGameJob | null> {
  const { withTransaction } = await gameJobsPersistence();
  const leaseTtlMs = options.leaseTtlMs ?? 30_000;
  const staleBefore = Date.now() - leaseTtlMs;
  return withTransaction(async (tx) => {
    const locked = await tx.query<{ id: string }>(
      `SELECT id FROM game_jobs
        WHERE status = 'queued'
           OR (status = 'running'
               AND (lease_worker_id IS NULL OR lease_heartbeat_at < $1))
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
      [staleBefore],
    );
    const candidate = locked.rows[0];
    if (!candidate) return null;

    const updated = await tx.query<GameJobRow>(
      `UPDATE game_jobs
          SET status = 'running', lease_worker_id = $2,
              lease_generation = lease_generation + 1, attempt = attempt + 1,
              lease_heartbeat_at = $3, started_at = now(), updated_at = now()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [candidate.id, workerId, Date.now()],
    );
    const row = updated.rows[0];
    if (!row) return null;
    const job = mapJob(row);
    return {
      job,
      lease: { jobId: job.id, workerId, generation: job.leaseGeneration },
    };
  });
}

/** Refresh the lease; `false` means the lease is gone (taken over or expired). */
export async function heartbeatGameJob(lease: GameJobLease): Promise<boolean> {
  const { pool } = await gameJobsPersistence();
  const result = await pool.query(
    `UPDATE game_jobs SET lease_heartbeat_at = $4, updated_at = now()
      WHERE id = $1 AND lease_worker_id = $2 AND lease_generation = $3 AND status = 'running'`,
    [lease.jobId, lease.workerId, lease.generation, Date.now()],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Store the generated page under the lease that claimed the job. */
export async function succeedGameJob(
  lease: GameJobLease,
  result: { html: string; usage: TokenUsageSummary },
): Promise<boolean> {
  const { pool } = await gameJobsPersistence();
  const update = await pool.query(
    `UPDATE game_jobs
        SET status = 'succeeded', html = $4, usage = $5, finished_at = now(),
            updated_at = now(),
            lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE id = $1 AND lease_worker_id = $2 AND lease_generation = $3 AND status = 'running'`,
    [lease.jobId, lease.workerId, lease.generation, result.html, JSON.stringify(result.usage)],
  );
  return (update.rowCount ?? 0) > 0;
}

/** Record a bounded failure under the lease that claimed the job. */
export async function failGameJob(
  lease: GameJobLease,
  failure: { code: string; message: string; usage?: TokenUsageSummary },
): Promise<boolean> {
  const { pool } = await gameJobsPersistence();
  const update = await pool.query(
    `UPDATE game_jobs
        SET status = 'failed', error_code = $4, error_message = $5,
            usage = COALESCE(usage, $6::jsonb), finished_at = now(), updated_at = now(),
            lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE id = $1 AND lease_worker_id = $2 AND lease_generation = $3 AND status = 'running'`,
    [
      lease.jobId,
      lease.workerId,
      lease.generation,
      failure.code,
      failure.message.slice(0, 500),
      failure.usage ? JSON.stringify(failure.usage) : null,
    ],
  );
  return (update.rowCount ?? 0) > 0;
}

/** Hand a claimed job back (worker shutdown) so another process picks it up. */
export async function releaseGameJob(lease: GameJobLease): Promise<boolean> {
  const { pool } = await gameJobsPersistence();
  const result = await pool.query(
    `UPDATE game_jobs
        SET status = 'queued', lease_worker_id = NULL, lease_heartbeat_at = NULL,
            updated_at = now()
      WHERE id = $1 AND lease_worker_id = $2 AND lease_generation = $3 AND status = 'running'`,
    [lease.jobId, lease.workerId, lease.generation],
  );
  return (result.rowCount ?? 0) > 0;
}
