/**
 * The blackboard queue's two halves without PostgreSQL: the claim statement
 * (fake pool, asserted verbatim — `FOR UPDATE SKIP LOCKED` is what keeps two
 * workers off one job) and the runner contract (fake deps — crash guard, lease
 * loss, failure recording, shutdown hand-back).
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { BlackboardJobDeps } from '@/lib/server/blackboard-jobs/runner';

const mocks = vi.hoisted(() => ({
  queries: [] as Array<{ text: string; params: unknown[] }>,
  rows: [] as unknown[],
  rowCount: 0,
}));

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({
    pool: {
      query: async (text: string, params: unknown[]) => {
        mocks.queries.push({ text, params });
        return { rows: mocks.rows, rowCount: mocks.rowCount };
      },
    },
    withTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        query: async (text: string, params: unknown[]) => {
          mocks.queries.push({ text, params });
          return { rows: mocks.rows, rowCount: mocks.rowCount };
        },
      }),
  }),
}));

vi.mock('@/lib/persistence/schema-bootstrap-lock', () => ({
  withSchemaBootstrapLock: async (_pool: unknown, ensure: (q: unknown) => Promise<void>) =>
    ensure({}),
}));

vi.mock('@/lib/persistence/blackboard-jobs', () => ({
  ensureBlackboardJobSchema: async () => {},
}));

const storedRow = {
  id: 'job-1',
  owner_id: 'owner-1',
  requirement: 'why the sky is blue',
  status: 'running',
  svg: null,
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
  vi.resetModules();
  mocks.queries.length = 0;
  mocks.rows = [];
  mocks.rowCount = 0;
  vi.stubEnv('DATABASE_URL', 'postgres://test');
});

describe('blackboard job store', () => {
  it('claims with FOR UPDATE SKIP LOCKED so only one worker takes a job', async () => {
    mocks.rows = [storedRow];
    const { claimBlackboardJob } = await import('@/lib/server/blackboard-jobs/store');
    const claim = await claimBlackboardJob('worker-1', { leaseTtlMs: 30_000 });

    const select = mocks.queries[0];
    expect(select.text).toContain('FOR UPDATE SKIP LOCKED');
    expect(select.text).toContain("status = 'queued'");
    expect(select.text).toContain('lease_heartbeat_at < $1');
    expect(select.params).toEqual([expect.any(Number)]);

    const update = mocks.queries[1];
    expect(update.text).toContain('lease_generation = lease_generation + 1');
    expect(update.text).toContain('attempt = attempt + 1');
    expect(update.params).toEqual(['job-1', 'worker-1', expect.any(Number)]);

    expect(claim).toMatchObject({
      job: { id: 'job-1', ownerId: 'owner-1', status: 'running', attempt: 2 },
      lease: { jobId: 'job-1', workerId: 'worker-1', generation: 5 },
    });
  });

  it('answers null when no row is claimable', async () => {
    mocks.rows = [];
    const { claimBlackboardJob } = await import('@/lib/server/blackboard-jobs/store');
    expect(await claimBlackboardJob('worker-1', { leaseTtlMs: 30_000 })).toBeNull();
    expect(mocks.queries).toHaveLength(1);
  });

  it('reads a job only for its owner', async () => {
    const { readBlackboardJob } = await import('@/lib/server/blackboard-jobs/store');
    mocks.rows = [storedRow];
    expect(await readBlackboardJob('job-1', 'owner-1')).toMatchObject({ id: 'job-1' });
    expect(mocks.queries[0].params).toEqual(['job-1', 'owner-1']);
    expect(mocks.queries[0].text).toContain('AND owner_id = $2');

    mocks.rows = [];
    expect(await readBlackboardJob('job-1', 'someone-else')).toBeNull();
  });

  it('fences the terminal writes on the lease it claimed', async () => {
    const { succeedBlackboardJob, failBlackboardJob } =
      await import('@/lib/server/blackboard-jobs/store');
    mocks.rowCount = 1;
    const lease = { jobId: 'job-1', workerId: 'worker-1', generation: 5 };
    await succeedBlackboardJob(lease, { svg: '<svg/>', usage: { totalTokens: 0 } as never });
    expect(mocks.queries[0].text).toContain('lease_worker_id = $2 AND lease_generation = $3');
    expect(mocks.queries[0].text).toContain("status = 'succeeded'");

    await failBlackboardJob(lease, { code: 'llm_timeout', message: 'deadline' });
    expect(mocks.queries[1].text).toContain("status = 'failed'");
    expect(mocks.queries[1].params.slice(3)).toEqual(['llm_timeout', 'deadline', null]);
  });

  it('refuses a submission once the owner already holds the active-job limit', async () => {
    const { createBlackboardJob, blackboardMaxActiveJobsPerOwner } =
      await import('@/lib/server/blackboard-jobs/store');
    mocks.rows = [{ active: String(blackboardMaxActiveJobsPerOwner()) }];
    const refused = await createBlackboardJob({ ownerId: 'owner-1', requirement: 'idea' });

    expect(refused).toEqual({ refused: 'active_limit' });
    // Count and insert share one transaction under the admission lock, so two
    // simultaneous submissions cannot both take the last slot.
    const [, count] = mocks.queries;
    expect(count.text).toContain("status IN ('queued','running')");
    expect(count.params).toEqual(['owner-1']);
    expect(mocks.queries.some((query) => query.text.includes('INSERT INTO blackboard_jobs'))).toBe(
      false,
    );
    expect(mocks.queries[0].text).toContain('pg_advisory_xact_lock');
  });

  it('queues a job while the owner is under the limit', async () => {
    const { createBlackboardJob } = await import('@/lib/server/blackboard-jobs/store');
    mocks.rows = [{ active: '0' }];
    const created = await createBlackboardJob({ ownerId: 'owner-1', requirement: 'idea' });

    expect(created).toHaveProperty('id');
    const insert = mocks.queries.find((query) =>
      query.text.includes('INSERT INTO blackboard_jobs'),
    );
    expect(insert?.params).toEqual([expect.any(String), 'owner-1', 'idea']);
  });
});

function fakeClaim(attempt: number) {
  return {
    job: {
      id: 'job-1',
      ownerId: 'owner-1',
      requirement: 'why the sky is blue',
      status: 'running' as const,
      svg: null,
      usage: null,
      errorCode: null,
      errorMessage: null,
      attempt,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
    },
    lease: { jobId: 'job-1', workerId: 'w', generation: 1 },
  };
}

type FakeDeps = { [K in keyof BlackboardJobDeps]: Mock };

function fakeDeps(overrides: Partial<FakeDeps> = {}): FakeDeps {
  return {
    claim: vi.fn(async () => null),
    generate: vi.fn(async () => ({ svg: '<svg/>', usage: { totalTokens: 0 } as never })),
    heartbeat: vi.fn(async () => true),
    succeed: vi.fn(async () => true),
    fail: vi.fn(async () => true),
    release: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('blackboard job runner', () => {
  it('stores the generated document under the lease it holds', async () => {
    const { executeClaimedBlackboardJob } = await import('@/lib/server/blackboard-jobs/runner');
    const deps = fakeDeps();
    const outcome = await executeClaimedBlackboardJob(fakeClaim(1), deps);

    expect(outcome).toBe('succeeded');
    expect(deps.generate).toHaveBeenCalledWith({
      ownerId: 'owner-1',
      requirement: 'why the sky is blue',
      signal: expect.any(AbortSignal),
    });
    expect(deps.succeed).toHaveBeenCalledWith(fakeClaim(1).lease, {
      svg: '<svg/>',
      usage: expect.anything(),
    });
    expect(deps.fail).not.toHaveBeenCalled();
  });

  it('records a bounded failure with the usage already spent', async () => {
    const { executeClaimedBlackboardJob } = await import('@/lib/server/blackboard-jobs/runner');
    const { BlackboardGenerationError } =
      await import('@/lib/server/blackboard-generation/generate');
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 } as never;
    const deps = fakeDeps({
      generate: vi.fn(async () => {
        throw new BlackboardGenerationError('svg_invalid', 'not a valid board SVG', usage);
      }),
    });

    const outcome = await executeClaimedBlackboardJob(fakeClaim(1), deps);
    expect(outcome).toBe('failed');
    expect(deps.succeed).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(fakeClaim(1).lease, {
      code: 'svg_invalid',
      message: 'not a valid board SVG',
      usage,
    });
  });

  it('never lets an unexpected error carry its raw message to the client', async () => {
    const { executeClaimedBlackboardJob } = await import('@/lib/server/blackboard-jobs/runner');
    const deps = fakeDeps({
      generate: vi.fn(async () => {
        throw new Error('provider said: secret prompt fragment');
      }),
    });
    await executeClaimedBlackboardJob(fakeClaim(1), deps);
    expect(deps.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'generation_failed' }),
    );
    expect(JSON.stringify(deps.fail.mock.calls)).not.toContain('secret prompt fragment');
  });

  it('fails a job that keeps killing its worker instead of circling forever', async () => {
    const { executeClaimedBlackboardJob, BLACKBOARD_JOB_MAX_ATTEMPTS } =
      await import('@/lib/server/blackboard-jobs/runner');
    const deps = fakeDeps();
    const outcome = await executeClaimedBlackboardJob(
      fakeClaim(BLACKBOARD_JOB_MAX_ATTEMPTS + 1),
      deps,
    );

    expect(outcome).toBe('failed');
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'worker_crashed' }),
    );
  });

  it('hands the job back on shutdown instead of failing it', async () => {
    const { executeClaimedBlackboardJob } = await import('@/lib/server/blackboard-jobs/runner');
    const shutdown = new AbortController();
    const deps = fakeDeps({
      generate: vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
        shutdown.abort();
        expect(signal?.aborted).toBe(true);
        throw new Error('aborted by shutdown');
      }),
    });

    const outcome = await executeClaimedBlackboardJob(fakeClaim(1), deps, shutdown.signal);
    expect(outcome).toBe('released');
    expect(deps.fail).not.toHaveBeenCalled();
    expect(deps.release).toHaveBeenCalledWith(fakeClaim(1).lease);
  });

  it('stops acting when the heartbeat finds the lease taken over', async () => {
    const { executeClaimedBlackboardJob } = await import('@/lib/server/blackboard-jobs/runner');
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

    const outcome = await executeClaimedBlackboardJob(fakeClaim(1), deps, undefined, {
      heartbeatIntervalMs: 5,
    });
    expect(outcome).toBe('lost');
    expect(deps.succeed).not.toHaveBeenCalled();
    expect(deps.fail).not.toHaveBeenCalled();
  });
});
