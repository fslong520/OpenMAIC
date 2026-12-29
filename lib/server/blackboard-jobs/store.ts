/**
 * The rows of the interactive blackboard generation queue: admission (the
 * submit route), the owner's reads (the poll and the two downloads), and the
 * lease-fenced writes of the runner that generates each job. Schema:
 * `lib/persistence/blackboard-jobs.ts`.
 *
 * Claiming follows the render queue: one `FOR UPDATE SKIP LOCKED` statement
 * decides which worker acts, so two processes can never generate the same
 * job, and every write names the `lease_generation` it claimed — a worker
 * that lost its lease (its heartbeat went stale, another process took the
 * job over) fails its own write instead of clobbering the new holder.
 */
import { randomUUID } from 'node:crypto';
import type { ConnectableQueryable } from '@openmaic/storage/server/reference';

import { ensureBlackboardJobSchema } from '@/lib/persistence/blackboard-jobs';
import { withSchemaBootstrapLock } from '@/lib/persistence/schema-bootstrap-lock';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { TokenUsageSummary } from '@/lib/server/blackboard-generation/usage';

export type BlackboardJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface BlackboardJob {
  id: string;
  ownerId: string;
  requirement: string;
  status: BlackboardJobStatus;
  svg: string | null;
  usage: TokenUsageSummary | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempt: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface BlackboardJobLease {
  jobId: string;
  workerId: string;
  generation: number;
}

export interface ClaimedBlackboardJob {
  job: BlackboardJob;
  lease: BlackboardJobLease;
}

interface BlackboardJobRow extends Record<string, unknown> {
  id: string;
  owner_id: string;
  requirement: string;
  status: BlackboardJobStatus;
  svg: string | null;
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
  id, owner_id, requirement, status, svg, usage, error_code, error_message,
  attempt, lease_generation, created_at, started_at, finished_at`;

const SCHEMA_STATE_KEY = Symbol.for('openmaic.blackboard-jobs.schema');
const schemaState = globalThis as typeof globalThis & {
  [SCHEMA_STATE_KEY]?: { connectionString: string; ready: Promise<void> };
};

/** Provision the table on first use (same lazy pattern as the render queue). */
export async function blackboardJobsPersistence() {
  const connectionString = process.env.DATABASE_URL ?? '';
  const persistence = await getServerPersistenceProvider(connectionString);
  const cached = schemaState[SCHEMA_STATE_KEY];
  if (!cached || cached.connectionString !== connectionString) {
    const ready = withSchemaBootstrapLock(
      persistence.pool as unknown as ConnectableQueryable,
      ensureBlackboardJobSchema,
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
export function resetBlackboardJobSchemaForTests(): void {
  delete schemaState[SCHEMA_STATE_KEY];
}

function mapJob(row: BlackboardJobRow): BlackboardJob {
  return {
    id: row.id,
    ownerId: row.owner_id,
    requirement: row.requirement,
    status: row.status,
    svg: row.svg,
    usage: row.usage ?? null,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    attempt: row.attempt,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/**
 * Unfinished jobs (queued + running) one owner may hold at once. The runner
 * is a single global worker, so an owner that queued without bound would
 * burn the shared model budget and starve every other owner. Overridable with
 * `BLACKBOARD_MAX_ACTIVE_JOBS_PER_OWNER`.
 */
export function blackboardMaxActiveJobsPerOwner(): number {
  const raw = Number(process.env.BLACKBOARD_MAX_ACTIVE_JOBS_PER_OWNER);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 2;
}

/**
 * Queue one requirement for its owner, or refuse it when the owner already
 * holds {@link blackboardMaxActiveJobsPerOwner} unfinished jobs. The count
 * and the insert share one transaction under an admission lock, so two
 * simultaneous submissions cannot both take the last slot (the render
 * queue's admission pattern).
 */
export async function createBlackboardJob(input: {
  ownerId: string;
  requirement: string;
}): Promise<{ id: string } | { refused: 'active_limit' }> {
  const { withTransaction } = await blackboardJobsPersistence();
  return withTransaction(async (tx) => {
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('blackboard-jobs.admission', 0))",
    );
    const counts = await tx.query<{ active: string }>(
      `SELECT count(*)::text AS active FROM blackboard_jobs
        WHERE owner_id = $1 AND status IN ('queued','running')`,
      [input.ownerId],
    );
    if (Number(counts.rows[0]?.active ?? 0) >= blackboardMaxActiveJobsPerOwner()) {
      return { refused: 'active_limit' as const };
    }
    const id = randomUUID();
    await tx.query(
      `INSERT INTO blackboard_jobs (id, owner_id, requirement, status)
       VALUES ($1, $2, $3, 'queued')`,
      [id, input.ownerId, input.requirement],
    );
    return { id };
  });
}

/** The owner's job, or null — a foreign id answers exactly like an unknown one. */
export async function readBlackboardJob(
  jobId: string,
  ownerId: string,
): Promise<BlackboardJob | null> {
  const { pool } = await blackboardJobsPersistence();
  const result = await pool.query<BlackboardJobRow>(
    `SELECT ${COLUMNS} FROM blackboard_jobs WHERE id = $1 AND owner_id = $2`,
    [jobId, ownerId],
  );
  const row = result.rows[0];
  return row ? mapJob(row) : null;
}

/**
 * The oldest job this worker may act on: a queued one, or a `running` one
 * whose lease went stale (its process died). Each claim bumps
 * `lease_generation` and `attempt`, fencing the previous holder.
 */
export async function claimBlackboardJob(
  workerId: string,
  options: { leaseTtlMs: number },
): Promise<ClaimedBlackboardJob | null> {
  const { withTransaction } = await blackboardJobsPersistence();
  const staleBefore = Date.now() - options.leaseTtlMs;
  return withTransaction(async (tx) => {
    const locked = await tx.query<Pick<BlackboardJobRow, 'id' | 'status' | 'attempt'>>(
      `SELECT id, status, attempt FROM blackboard_jobs
        WHERE status = 'queued'
           OR (status = 'running'
               AND (lease_worker_id IS NULL OR lease_heartbeat_at < $1))
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [staleBefore],
    );
    const candidate = locked.rows[0];
    if (!candidate) return null;
    const updated = await tx.query<BlackboardJobRow>(
      `UPDATE blackboard_jobs
          SET status = 'running', lease_worker_id = $2, lease_heartbeat_at = $3,
              lease_generation = lease_generation + 1, attempt = attempt + 1,
              started_at = COALESCE(started_at, now()), updated_at = now()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [candidate.id, workerId, Date.now()],
    );
    const row = updated.rows[0];
    if (!row) return null;
    return {
      job: mapJob(row),
      lease: { jobId: row.id, workerId, generation: row.lease_generation },
    };
  });
}

const HELD = 'id = $1 AND lease_worker_id = $2 AND lease_generation = $3';
const leaseParams = (lease: BlackboardJobLease) => [lease.jobId, lease.workerId, lease.generation];

/** Refresh the lease; false once another worker holds the job. */
export async function heartbeatBlackboardJob(lease: BlackboardJobLease): Promise<boolean> {
  const { pool } = await blackboardJobsPersistence();
  const result = await pool.query(
    `UPDATE blackboard_jobs SET lease_heartbeat_at = $4 WHERE ${HELD} AND status = 'running'`,
    [...leaseParams(lease), Date.now()],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Store the generated document and the tokens it cost. Fenced by the lease. */
export async function succeedBlackboardJob(
  lease: BlackboardJobLease,
  result: { svg: string; usage: TokenUsageSummary },
): Promise<boolean> {
  const { pool } = await blackboardJobsPersistence();
  const update = await pool.query(
    `UPDATE blackboard_jobs
        SET status = 'succeeded', svg = $4, usage = $5,
            error_code = NULL, error_message = NULL,
            finished_at = now(), updated_at = now(),
            lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE ${HELD} AND status = 'running'`,
    [...leaseParams(lease), result.svg, JSON.stringify(result.usage)],
  );
  return (update.rowCount ?? 0) > 0;
}

/** Record a bounded failure (and whatever the attempts already consumed). */
export async function failBlackboardJob(
  lease: BlackboardJobLease,
  failure: { code: string; message: string; usage?: TokenUsageSummary },
): Promise<boolean> {
  const { pool } = await blackboardJobsPersistence();
  const update = await pool.query(
    `UPDATE blackboard_jobs
        SET status = 'failed', error_code = $4, error_message = $5,
            usage = COALESCE(usage, $6::jsonb),
            finished_at = now(), updated_at = now(),
            lease_worker_id = NULL, lease_heartbeat_at = NULL
      WHERE ${HELD} AND status = 'running'`,
    [
      ...leaseParams(lease),
      failure.code,
      failure.message.slice(0, 500),
      failure.usage ? JSON.stringify(failure.usage) : null,
    ],
  );
  return (update.rowCount ?? 0) > 0;
}

/** Hand a claimed job back (worker shutdown) so another process picks it up. */
export async function releaseBlackboardJob(lease: BlackboardJobLease): Promise<boolean> {
  const { pool } = await blackboardJobsPersistence();
  const result = await pool.query(
    `UPDATE blackboard_jobs
        SET status = 'queued', lease_worker_id = NULL, lease_heartbeat_at = NULL,
            updated_at = now()
      WHERE ${HELD} AND status = 'running'`,
    leaseParams(lease),
  );
  return (result.rowCount ?? 0) > 0;
}
