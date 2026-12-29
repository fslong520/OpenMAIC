/**
 * The table behind the interactive game generation queue
 * (`POST /api/generate-game`); the queue itself lives in
 * `lib/server/game-jobs/`. This module only owns the schema.
 *
 * `game_jobs` holds one row per submitted requirement. `owner_id` decides who
 * may poll and download it: every read filters on it, so a foreign id answers
 * the same 404 as an unknown one. `html` and `usage` are written once, when
 * the job succeeds; `error_code`/`error_message` carry a bounded failure
 * reason that never echoes the model output or the requirement.
 *
 * The lease columns follow the render queue: one worker holds
 * `lease_worker_id` while it generates, refreshes `lease_heartbeat_at`, and
 * every write it makes names the `lease_generation` it claimed. A row left
 * `running` by a crashed process stops refreshing and becomes claimable
 * again once the lease goes stale; `attempt` counts how often a row was
 * claimed, so a job that keeps killing its worker is failed instead of
 * circling forever.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

export const GAME_JOB_MIGRATIONS: SchemaMigrationSet = {
  store: 'game-jobs',
  migrations: [
    {
      version: 1,
      name: 'baseline',
      transaction: false,
      up: `
CREATE TABLE IF NOT EXISTS game_jobs (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  requirement         TEXT NOT NULL,
  status              TEXT NOT NULL,
  html                TEXT,
  usage               JSONB,
  error_code          TEXT,
  error_message       TEXT,
  attempt             INTEGER NOT NULL DEFAULT 0,
  lease_worker_id     TEXT,
  lease_heartbeat_at  BIGINT,
  lease_generation    INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at          TIMESTAMPTZ,
  finished_at         TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT game_jobs_status_known CHECK (status IN
    ('queued','running','succeeded','failed'))
);
CREATE INDEX IF NOT EXISTS game_jobs_status_created_idx
  ON game_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS game_jobs_owner_created_idx
  ON game_jobs (owner_id, created_at);
`,
    },
  ],
};

/** Create the table, or bring it up to date. Safe on every start. */
export async function ensureGameJobSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, GAME_JOB_MIGRATIONS);
}
