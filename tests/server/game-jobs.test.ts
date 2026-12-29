/**
 * The game queue's two halves without PostgreSQL: the claim statement (fake
 * pool, asserted verbatim — `FOR UPDATE SKIP LOCKED` is what keeps two workers
 * off one job) and the runner contract (fake deps — crash guard, lease loss,
 * failure recording, shutdown hand-back).
 */
import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

import type { GameJobDeps } from '@/lib/server/game-jobs/runner';

const mocks = vi.hoisted(() => {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  // Swappable so a test can model PostgreSQL's own parameter binding.
  const state = {
    poolQuery: null as unknown as (text: string, params: unknown[]) => unknown,
    rows: [] as unknown[],
    rowCount: 0,
  };
  state.poolQuery = async (text: string, params: unknown[]) => {
    queries.push({ text, params });
    return { rows: state.rows, rowCount: state.rowCount };
  };
  return {
    queries,
    state,
    rows: [] as unknown[],
    rowCount: 0,
  };
});

vi.mock('@/lib/persistence/server-provider', () => {
  const q = (text: string, params: unknown[]) => mocks.state.poolQuery(text, params);
  return {
    getServerPersistenceProvider: async () => ({
      pool: { query: q },
      withTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          query: q,
        }),
    }),
  };
});

vi.mock('@/lib/persistence/schema-bootstrap-lock', () => ({
  withSchemaBootstrapLock: async (_pool: unknown, ensure: (q: unknown) => Promise<void>) =>
    ensure({}),
}));

vi.mock('@/lib/persistence/game-jobs', () => ({
  ensureGameJobSchema: async () => {},
}));

const storedRow = {
  id: 'job-1',
  owner_id: 'owner-1',
  requirement: 'a matching game for quadratics',
  status: 'running',
  html: null,
  usage: null,
  error_code: null,
  error_message: null,
  attempt: 2,
  lease_generation: 5,
  created_at: new Date('2026-01-01T00:00:00Z'),
  started_at: new Date('2026-01-01T00:00:01Z'),
  finished_at: null,
};

beforeEach(() => {
  // The fake query is a plain function: resetAllMocks would replace it with a
  // stub returning undefined, so only the recorded state is cleared here.
  mocks.queries.length = 0;
  mocks.state.rows = [];
  mocks.state.rowCount = 0;
  vi.stubEnv('DATABASE_URL', 'postgres://test');
});

describe('game job store', () => {
  it('claims with FOR UPDATE SKIP LOCKED so only one worker takes a job', async () => {
    mocks.state.rows = [storedRow];
    const { claimGameJob } = await import('@/lib/server/game-jobs/store');
    const claim = await claimGameJob('worker-1', { leaseTtlMs: 30_000 });

    // The selection and the update that takes the job run in one transaction:
    // two workers cannot both take the row `SKIP LOCKED` is about to hand out.
    const select = mocks.queries[0];
    expect(select.text).toContain('FOR UPDATE SKIP LOCKED');
    expect(select.text).toContain("status = 'queued'");
    expect(select.text).toContain('lease_heartbeat_at < $1');
    // A row a dead process left `running` with a stale lease is claimable
    // too; one whose lease is still beating is not.
    expect(select.text).toContain("status = 'running'");
    expect(select.text).toContain('lease_worker_id IS NULL');
    expect(select.params).toEqual([expect.any(Number)]);

    const update = mocks.queries[1];
    expect(update.text).toContain('lease_generation = lease_generation + 1');
    expect(update.text).toContain('attempt = attempt + 1');
    // The heartbeat timestamp is the one the next claim compares against.
    expect(update.text).toContain('lease_heartbeat_at = $3');
    expect(update.params).toEqual(['job-1', 'worker-1', expect.any(Number)]);

    expect(claim).toMatchObject({
      job: { id: 'job-1', ownerId: 'owner-1', status: 'running', attempt: 2 },
      lease: { jobId: 'job-1', workerId: 'worker-1', generation: 5 },
    });
  });

  it('answers null when no row is claimable', async () => {
    mocks.state.rows = [];
    const { claimGameJob } = await import('@/lib/server/game-jobs/store');
    expect(await claimGameJob('worker-1', { leaseTtlMs: 30_000 })).toBeNull();
    // The selection found nothing, so the update never ran.
    expect(mocks.queries).toHaveLength(1);
  });

  it('binds every statement placeholder, so PostgreSQL can type them', async () => {
    // PostgreSQL refuses `could not determine data type of parameter $N` for a
    // parameter no statement references. This fake pool raises that same error
    // while the claim runs, so a regression that leaves a placeholder unbound
    // turns this test red instead of reaching production.
    const { claimGameJob } = await import('@/lib/server/game-jobs/store');
    mocks.rows = [storedRow];
    mocks.state.rows = [storedRow];
    const original = mocks.state.poolQuery;
    const impl = async (text: string, params: unknown[]) => {
      const bound = new Set([...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));
      const unbound = (params ?? []).map((_, index) => index + 1).filter((n) => !bound.has(n));
      if (unbound.length > 0) {
        throw new Error(`could not determine data type of parameter $${unbound[0]}`);
      }
      return original(text, params);
    };
    mocks.state.poolQuery = impl;
    try {
      await expect(claimGameJob('worker-1', { leaseTtlMs: 30_000 })).resolves.toMatchObject({
        job: { id: 'job-1', status: 'running' },
      });
    } finally {
      mocks.state.poolQuery = original;
    }
  });

  it('reads a job for its owner only, and never for a malformed id', async () => {
    const { findGameJobForOwner } = await import('@/lib/server/game-jobs/store');
    mocks.rows = [storedRow];
    mocks.state.rows = [storedRow];
    expect(await findGameJobForOwner('job-1', 'owner-1')).toMatchObject({ id: 'job-1' });
    expect(mocks.queries[0].params).toEqual(['job-1', 'owner-1']);
    expect(mocks.queries[0].text).toContain('AND owner_id = $2');

    mocks.state.rows = [];
    expect(await findGameJobForOwner('job-1', 'someone-else')).toBeNull();

    // A malformed id is answered without touching storage at all.
    const before = mocks.queries.length;
    expect(await findGameJobForOwner('../../etc/passwd', 'owner-1')).toBeNull();
    expect(mocks.queries).toHaveLength(before);
  });

  it('answers a malformed job id without reading storage at all', async () => {
    const { readGameJob } = await import('@/lib/server/game-jobs/store');
    await expect(readGameJob('../../etc/passwd')).rejects.toThrow('Invalid game generation job id');
    expect(mocks.queries).toHaveLength(0);
  });

  it('fences the terminal writes on the lease it claimed', async () => {
    const { succeedGameJob, failGameJob } = await import('@/lib/server/game-jobs/store');
    mocks.state.rowCount = 1;
    const lease = { jobId: 'job-1', workerId: 'worker-1', generation: 5 };
    await succeedGameJob(lease, { html: '<!DOCTYPE html>', usage: { totalTokens: 0 } as never });
    expect(mocks.queries[0].text).toContain('lease_worker_id = $2 AND lease_generation = $3');
    expect(mocks.queries[0].text).toContain("status = 'succeeded'");

    await failGameJob(lease, { code: 'llm_timeout', message: 'deadline' });
    expect(mocks.queries[1].text).toContain("status = 'failed'");
    expect(mocks.queries[1].params.slice(3)).toEqual(['llm_timeout', 'deadline', null]);
  });

  it("refreshes a live lease and refuses one that is no longer this worker's", async () => {
    const { heartbeatGameJob } = await import('@/lib/server/game-jobs/store');
    mocks.state.rowCount = 1;
    const lease = { jobId: 'job-1', workerId: 'worker-1', generation: 5 };

    expect(await heartbeatGameJob(lease)).toBe(true);
    const query = mocks.queries[0];
    expect(query.text).toContain('lease_heartbeat_at = $4');
    expect(query.text).toContain('AND lease_generation = $3');
    expect(query.params).toEqual(['job-1', 'worker-1', 5, expect.any(Number)]);

    mocks.state.rowCount = 0;
    expect(await heartbeatGameJob(lease)).toBe(false);
  });

  it('refuses a submission once the owner already holds the active-job limit', async () => {
    const { createGameJob, gameMaxActiveJobsPerOwner } =
      await import('@/lib/server/game-jobs/store');
    mocks.state.rows = [{ active: String(gameMaxActiveJobsPerOwner()) }];
    const refused = await createGameJob({ ownerId: 'owner-1', requirement: 'idea' });

    expect(refused).toEqual({ refused: 'active_limit' });
    // Count and insert share one transaction under the admission lock, so two
    // simultaneous submissions cannot both take the last slot.
    const [, count] = mocks.queries;
    expect(count.text).toContain("status IN ('queued','running')");
    expect(count.params).toEqual(['owner-1']);
    expect(mocks.queries.some((query) => query.text.includes('INSERT INTO game_jobs'))).toBe(false);
    expect(mocks.queries[0].text).toContain('pg_advisory_xact_lock');
  });

  it('queues a job while the owner is under the limit', async () => {
    const { createGameJob } = await import('@/lib/server/game-jobs/store');
    mocks.state.rows = [{ active: '0' }];
    const created = await createGameJob({ ownerId: 'owner-1', requirement: 'idea' });

    expect(created).toHaveProperty('id');
    const insert = mocks.queries.find((query) => query.text.includes('INSERT INTO game_jobs'));
    expect(insert?.params).toEqual([expect.any(String), 'owner-1', 'idea']);
  });

  it('reads GAME_MAX_ACTIVE_JOBS_PER_OWNER, defaulting to two', async () => {
    const { gameMaxActiveJobsPerOwner } = await import('@/lib/server/game-jobs/store');
    expect(gameMaxActiveJobsPerOwner()).toBe(2);

    vi.stubEnv('GAME_MAX_ACTIVE_JOBS_PER_OWNER', '5');
    expect(gameMaxActiveJobsPerOwner()).toBe(5);

    vi.stubEnv('GAME_MAX_ACTIVE_JOBS_PER_OWNER', 'not-a-number');
    expect(gameMaxActiveJobsPerOwner()).toBe(2);
  });
});

function fakeClaim(attempt: number) {
  return {
    job: {
      id: 'job-1',
      ownerId: 'owner-1',
      requirement: 'a matching game for quadratics',
      status: 'running' as const,
      html: null,
      usage: null,
      errorCode: null,
      errorMessage: null,
      attempt,
      leaseGeneration: attempt,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
    },
    lease: { jobId: 'job-1', workerId: 'w', generation: 1 },
  };
}

type FakeDeps = { [K in keyof GameJobDeps]: Mock };

function fakeDeps(overrides: Partial<FakeDeps> = {}): FakeDeps {
  return {
    claim: vi.fn(async () => null),
    generate: vi.fn(async () => ({ html: '<!DOCTYPE html>', usage: { totalTokens: 0 } as never })),
    heartbeat: vi.fn(async () => true),
    succeed: vi.fn(async () => true),
    fail: vi.fn(async () => true),
    release: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('game job runner', () => {
  it('stores the generated page under the lease it holds', async () => {
    const { executeClaimedGameJob } = await import('@/lib/server/game-jobs/runner');
    const deps = fakeDeps();
    const outcome = await executeClaimedGameJob(fakeClaim(1), deps);

    expect(outcome).toBe('succeeded');
    expect(deps.generate).toHaveBeenCalledWith({
      ownerId: 'owner-1',
      requirement: 'a matching game for quadratics',
      signal: expect.any(AbortSignal),
    });
    expect(deps.succeed).toHaveBeenCalledWith(fakeClaim(1).lease, {
      html: '<!DOCTYPE html>',
      usage: expect.anything(),
    });
    expect(deps.fail).not.toHaveBeenCalled();
  });

  it('records a bounded failure with the usage already spent', async () => {
    const { executeClaimedGameJob } = await import('@/lib/server/game-jobs/runner');
    const { GameGenerationError } = await import('@/lib/server/game-generation/generate');
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 } as never;
    const deps = fakeDeps({
      generate: vi.fn(async () => {
        throw new GameGenerationError(
          'html_invalid',
          'The model did not produce a playable game HTML after 3 attempts.',
          usage,
        );
      }),
    });

    const outcome = await executeClaimedGameJob(fakeClaim(1), deps);
    expect(outcome).toBe('failed');
    expect(deps.succeed).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(fakeClaim(1).lease, {
      code: 'html_invalid',
      message: 'The model did not produce a playable game HTML after 3 attempts.',
      usage,
    });
  });

  it('never lets an unexpected error carry its raw message to the client', async () => {
    const { executeClaimedGameJob } = await import('@/lib/server/game-jobs/runner');
    const deps = fakeDeps({
      generate: vi.fn(async () => {
        throw new Error('provider said: secret prompt fragment');
      }),
    });
    await executeClaimedGameJob(fakeClaim(1), deps);
    expect(deps.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'generation_failed' }),
    );
    expect(JSON.stringify(deps.fail.mock.calls)).not.toContain('secret prompt fragment');
  });

  it('fails a job that keeps killing its worker instead of circling forever', async () => {
    const { executeClaimedGameJob, GAME_JOB_MAX_ATTEMPTS } =
      await import('@/lib/server/game-jobs/runner');
    const deps = fakeDeps();
    const outcome = await executeClaimedGameJob(fakeClaim(GAME_JOB_MAX_ATTEMPTS + 1), deps);

    expect(outcome).toBe('failed');
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'worker_crashed' }),
    );
  });

  it('hands the job back on shutdown instead of failing it', async () => {
    const { executeClaimedGameJob } = await import('@/lib/server/game-jobs/runner');
    const shutdown = new AbortController();
    const deps = fakeDeps({
      generate: vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
        shutdown.abort();
        expect(signal?.aborted).toBe(true);
        throw new Error('aborted by shutdown');
      }),
    });

    const outcome = await executeClaimedGameJob(fakeClaim(1), deps, shutdown.signal);
    expect(outcome).toBe('released');
    expect(deps.fail).not.toHaveBeenCalled();
    expect(deps.release).toHaveBeenCalledWith(fakeClaim(1).lease);
  });

  it('stops acting when the heartbeat finds the lease taken over', async () => {
    const { executeClaimedGameJob } = await import('@/lib/server/game-jobs/runner');
    const deps = fakeDeps({
      heartbeat: vi.fn(async () => false),
      generate: vi.fn(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('lease lost')), {
              once: true,
            });
          }),
      ),
    });

    const outcome = await executeClaimedGameJob(fakeClaim(1), deps, undefined, {
      heartbeatIntervalMs: 5,
    });
    expect(outcome).toBe('lost');
    expect(deps.succeed).not.toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalled();
  });
});

/**
 * The two halves a fake pool cannot show: a lease whose owner died, and two
 * submissions racing for the last slot. Both need real connections, so this
 * block runs only against the contract database and unmocks the persistence
 * layer the unit tests fake above.
 */
describe.skipIf(!process.env.PG_CONTRACT_URL)('game jobs on PostgreSQL', () => {
  const contractUrl = process.env.PG_CONTRACT_URL;
  const TEST_SCHEMA = `openmaic_game_jobs_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let databaseUrl: string;
  let store: typeof import('@/lib/server/game-jobs/store');
  let runner: typeof import('@/lib/server/game-jobs/runner');

  beforeAll(async () => {
    const url = new URL(contractUrl!);
    url.searchParams.set('options', `-c search_path=${TEST_SCHEMA}`);
    databaseUrl = url.href;
    admin = new Pool({ connectionString: contractUrl!, options: `-c search_path=${TEST_SCHEMA}` });
    await admin.query(`CREATE SCHEMA ${TEST_SCHEMA}`);

    vi.doUnmock('@/lib/persistence/server-provider');
    vi.doUnmock('@/lib/persistence/schema-bootstrap-lock');
    vi.doUnmock('@/lib/persistence/game-jobs');
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('ASSET_S3_BUCKET', '');
    store = await import('@/lib/server/game-jobs/store');
    runner = await import('@/lib/server/game-jobs/runner');
    // Provision `game_jobs` in this schema before anything claims from it.
    await store.gameJobsPersistence();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    try {
      await admin.query(`DROP SCHEMA ${TEST_SCHEMA} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  beforeEach(async () => {
    // Every test starts from an empty queue: `claimGameJob` has no owner
    // filter, so a leftover row would decide the next claim.
    await admin.query('DELETE FROM game_jobs');
    vi.stubEnv('DATABASE_URL', databaseUrl);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function insertStaleRunning(ownerId: string, attempt: number): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO game_jobs (id, owner_id, requirement, status, attempt, lease_generation,
                              lease_worker_id, lease_heartbeat_at, created_at, started_at)
       VALUES ($1, $2, 'a game for quadratics', 'running', $3, 1, 'crashed-worker', $4, now(), now())`,
      [id, ownerId, attempt, Date.now() - 60_000],
    );
    return id;
  }

  it('reclaims the row a crashed worker left running, and only once', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const jobId = await insertStaleRunning(ownerId, 1);

    const claim = await store.claimGameJob('worker-2', { leaseTtlMs: 30_000 });
    expect(claim).toMatchObject({
      job: { id: jobId, status: 'running', attempt: 2, leaseGeneration: 2 },
      lease: { jobId, workerId: 'worker-2', generation: 2 },
    });
    // The reclaimed lease beats now, so a second worker gets nothing.
    expect(await store.claimGameJob('worker-3', { leaseTtlMs: 30_000 })).toBeNull();

    // A running row whose lease is still beating is nobody's to take.
    await admin.query(
      `INSERT INTO game_jobs (id, owner_id, requirement, status, attempt, lease_generation,
                              lease_worker_id, lease_heartbeat_at, created_at, started_at)
       VALUES ($1, $2, 'a live game', 'running', 1, 1, 'healthy-worker', $3, now(), now())`,
      [randomUUID(), `owner-${randomUUID()}`, Date.now()],
    );
    expect(await store.claimGameJob('worker-4', { leaseTtlMs: 30_000 })).toBeNull();
  });

  it('fails a reclaimed row that has spent every allowed attempt', async () => {
    const ownerId = `owner-${randomUUID()}`;
    await insertStaleRunning(ownerId, runner.GAME_JOB_MAX_ATTEMPTS);

    const claim = await store.claimGameJob('worker-2', { leaseTtlMs: 30_000 });
    if (!claim) throw new Error('the stale row was not claimable');
    expect(claim.job.attempt).toBe(runner.GAME_JOB_MAX_ATTEMPTS + 1);

    const deps = fakeDeps();
    await expect(runner.executeClaimedGameJob(claim, deps)).resolves.toBe('failed');
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'worker_crashed' }),
    );
  });

  it('refuses the second of two submissions racing for the last slot', async () => {
    vi.stubEnv('GAME_MAX_ACTIVE_JOBS_PER_OWNER', '1');
    const ownerId = `owner-${randomUUID()}`;

    // Hold the admission lock from a third connection so both submissions are
    // in flight at once; releasing it is what lets them race.
    const holder = await admin.connect();
    await holder.query('BEGIN');
    await holder.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('openmaic-game-jobs-admission', 0))`,
    );
    const racing = Promise.all([
      store.createGameJob({ ownerId, requirement: 'first' }),
      store.createGameJob({ ownerId, requirement: 'second' }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await holder.query('COMMIT');
    holder.release();

    const results = await racing;
    expect(results.filter((result) => 'id' in result)).toHaveLength(1);
    expect(results.filter((result) => 'refused' in result)).toHaveLength(1);
    expect(await store.countActiveGameJobs(ownerId)).toBe(1);
  });
});
