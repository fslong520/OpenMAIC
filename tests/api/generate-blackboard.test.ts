/**
 * The blackboard generation API contract: admission (`requirement` alone,
 * model availability checked against the `chat-adapter` slot), the poll view
 * with owner scoping, and the two downloads gated on a succeeded job.
 *
 * The queue is faked (it is exercised in `tests/server/blackboard-jobs.test.ts`),
 * so these tests pin the HTTP surface: status codes, the 404 that must not
 * reveal whether a foreign job exists, and the fact that a request cannot
 * smuggle a provider/model/key override past the body parser.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import type { BlackboardJob } from '@/lib/server/blackboard-jobs/store';

const mocks = vi.hoisted(() => ({
  createBlackboardJob: vi.fn(),
  readBlackboardJob: vi.fn(),
  wakeBlackboardJobRunner: vi.fn(),
  resolveModel: vi.fn(),
  resolveRequestOwnerId: vi.fn(),
}));

vi.mock('@/lib/server/blackboard-jobs/store', () => ({
  createBlackboardJob: mocks.createBlackboardJob,
  readBlackboardJob: mocks.readBlackboardJob,
}));

vi.mock('@/lib/server/blackboard-jobs/runner', () => ({
  wakeBlackboardJobRunner: mocks.wakeBlackboardJobRunner,
  BLACKBOARD_JOB_POLL_MS: 2000,
}));

vi.mock('@/lib/server/resolve-model', () => ({ resolveModel: mocks.resolveModel }));

vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="563" viewBox="0 0 1000 563"><text x="40" y="80">hi</text></svg>';

function job(overrides: Partial<BlackboardJob> = {}): BlackboardJob {
  return {
    id: 'job-1',
    ownerId: 'owner-1',
    requirement: 'why the sky is blue',
    status: 'queued',
    svg: null,
    usage: null,
    errorCode: null,
    errorMessage: null,
    attempt: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function post(body: unknown) {
  return import('@/app/api/generate-blackboard/route').then(({ POST }) =>
    POST(
      new NextRequest('http://localhost/api/generate-blackboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    ),
  );
}

function poll(jobId: string) {
  return import('@/app/api/generate-blackboard/[jobId]/route').then(({ GET }) =>
    GET(new NextRequest(`http://localhost/api/generate-blackboard/${jobId}`), {
      params: Promise.resolve({ jobId }),
    }),
  );
}

async function download(jobId: string, kind: 'html' | 'svg') {
  const routeModule =
    kind === 'html'
      ? await import('@/app/api/generate-blackboard/[jobId]/html/route')
      : await import('@/app/api/generate-blackboard/[jobId]/svg/route');
  return routeModule.GET(
    new NextRequest(`http://localhost/api/generate-blackboard/${jobId}/${kind}`),
    {
      params: Promise.resolve({ jobId }),
    },
  );
}

beforeEach(() => {
  vi.resetModules();
  // No database in these tests: `backgroundWorkspaceId` then returns the id
  // as-is instead of canonicalizing it through the owner merge table.
  vi.stubEnv('DATABASE_URL', '');
  mocks.createBlackboardJob.mockReset();
  mocks.readBlackboardJob.mockReset();
  mocks.wakeBlackboardJobRunner.mockReset();
  mocks.resolveModel.mockReset();
  mocks.resolveRequestOwnerId.mockReset();
  mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
  mocks.resolveModel.mockResolvedValue({ providerId: 'openai', apiKey: 'server-key' });
  mocks.createBlackboardJob.mockResolvedValue({ id: 'job-1' });
});

describe('POST /api/generate-blackboard', () => {
  it('queues one requirement as the request owner and answers 202 with an absolute poll url', async () => {
    const res = await post({ requirement: '  why the sky is blue  ' });
    const json = await res.json();

    expect(res.status).toBe(202);
    expect(json).toEqual({
      success: true,
      jobId: 'job-1',
      status: 'queued',
      pollUrl: 'http://localhost/api/generate-blackboard/job-1',
      pollIntervalMs: 2000,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
    });
    expect(mocks.createBlackboardJob).toHaveBeenCalledWith({
      ownerId: 'owner-1',
      requirement: 'why the sky is blue',
    });
    expect(mocks.wakeBlackboardJobRunner).toHaveBeenCalledTimes(1);
  });

  it('reads requirement alone: a provider/model/key override never reaches the job', async () => {
    const res = await post({
      requirement: 'one idea',
      provider: 'evil',
      model: 'evil/model',
      apiKey: 'sk-should-not-land',
      baseUrl: 'https://evil.example',
    });

    expect(res.status).toBe(202);
    const [input] = mocks.createBlackboardJob.mock.calls[0] as [
      { ownerId: string; requirement: string },
    ];
    expect(input).toEqual({ ownerId: 'owner-1', requirement: 'one idea' });
    expect(JSON.stringify(mocks.createBlackboardJob.mock.calls)).not.toContain(
      'sk-should-not-land',
    );
    // The slot is resolved from the server configuration, not from the body.
    expect(mocks.resolveModel).toHaveBeenCalledWith({
      stage: 'chat-adapter',
      workspaceId: 'owner-1',
    });
  });

  it('refuses a missing requirement', async () => {
    const res = await post({});
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.errorCode).toBe('MISSING_REQUIRED_FIELD');
    expect(mocks.createBlackboardJob).not.toHaveBeenCalled();
  });

  it('refuses when the chat-adapter slot has no usable model', async () => {
    const { SlotUnassignedError } = await import('@/lib/server/model-config/runtime');
    mocks.resolveModel.mockRejectedValue(new SlotUnassignedError('llm'));
    const res = await post({ requirement: 'one idea' });
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.errorCode).toBe('MISSING_MODEL');
    expect(mocks.createBlackboardJob).not.toHaveBeenCalled();
  });
});

describe('GET /api/generate-blackboard/:jobId', () => {
  it('answers 404 for a job the owner does not own, exactly like an unknown id', async () => {
    mocks.readBlackboardJob.mockResolvedValue(null);
    const res = await poll('job-missing');
    expect(res.status).toBe(404);

    mocks.readBlackboardJob.mockResolvedValue(null);
    const foreign = await poll('job-someone-elses');
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await res.json());
    expect(mocks.readBlackboardJob).toHaveBeenLastCalledWith('job-someone-elses', 'owner-1');
  });

  it('reports a queued job as not done, without a result', async () => {
    mocks.readBlackboardJob.mockResolvedValue(job());
    const json = await (await poll('job-1')).json();

    expect(json).toMatchObject({ jobId: 'job-1', status: 'queued', done: false });
    expect(json.result).toBeUndefined();
    expect(json.error).toBeUndefined();
  });

  it('reports a succeeded job with absolute download urls, board size and usage', async () => {
    mocks.readBlackboardJob.mockResolvedValue(
      job({
        status: 'succeeded',
        svg: VALID_SVG,
        usage: {
          inputTokens: 1200,
          outputTokens: 800,
          cacheReadTokens: 100,
          cacheCreationTokens: 0,
          reasoningTokens: 50,
          totalTokens: 2000,
        },
        finishedAt: new Date('2026-01-01T00:01:00Z'),
      }),
    );
    const json = await (await poll('job-1')).json();

    expect(json).toMatchObject({
      status: 'succeeded',
      done: true,
      result: {
        htmlUrl: 'http://localhost/api/generate-blackboard/job-1/html',
        svgUrl: 'http://localhost/api/generate-blackboard/job-1/svg',
        width: 1000,
        height: 563,
      },
      usage: { inputTokens: 1200, outputTokens: 800, totalTokens: 2000 },
    });
    expect(json.error).toBeUndefined();
  });

  it('reports a failed job with a bounded error code and no result', async () => {
    mocks.readBlackboardJob.mockResolvedValue(
      job({
        status: 'failed',
        errorCode: 'llm_timeout',
        errorMessage: 'The model did not answer within the generation deadline.',
      }),
    );
    const json = await (await poll('job-1')).json();

    expect(json).toMatchObject({
      status: 'failed',
      done: true,
      error: { code: 'llm_timeout', message: expect.stringContaining('deadline') },
    });
    expect(json.result).toBeUndefined();
  });
});

describe('the downloads', () => {
  it('refuses a job that has not succeeded', async () => {
    mocks.readBlackboardJob.mockResolvedValue(job({ status: 'running' }));
    const html = await download('job-1', 'html');
    expect(html.status).toBe(409);

    mocks.readBlackboardJob.mockResolvedValue(job({ status: 'queued' }));
    const svg = await download('job-1', 'svg');
    expect(svg.status).toBe(409);
  });

  it('serves the self-contained page without splicing the document into the markup', async () => {
    mocks.readBlackboardJob.mockResolvedValue(job({ status: 'succeeded', svg: VALID_SVG }));
    const res = await download('job-1', 'html');
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(body).toContain('data:image/svg+xml;charset=utf-8,');
    expect(body).not.toContain('<svg xmlns');
    expect(body).toContain('id="replay"');
  });

  it('serves the validated document as image/svg+xml', async () => {
    mocks.readBlackboardJob.mockResolvedValue(job({ status: 'succeeded', svg: VALID_SVG }));
    const res = await download('job-1', 'svg');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe(VALID_SVG);
  });

  it('refuses to serve a stored document that no longer validates', async () => {
    mocks.readBlackboardJob.mockResolvedValue(
      job({
        status: 'succeeded',
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>',
      }),
    );
    const res = await download('job-1', 'svg');
    expect(res.status).toBe(500);
  });
});

describe('admission limit and usage visibility', () => {
  it('refuses a submission once the owner holds the active-job limit (429)', async () => {
    mocks.createBlackboardJob.mockResolvedValue({ refused: 'active_limit' });
    const res = await post({ requirement: 'one more idea' });
    const json = await res.json();

    expect(res.status).toBe(429);
    expect(json.errorCode).toBe('ACTIVE_RUN_LIMIT');
    expect(mocks.wakeBlackboardJobRunner).not.toHaveBeenCalled();
  });

  it('queues inside the limit and answers 202', async () => {
    const res = await post({ requirement: 'one idea' });
    expect(res.status).toBe(202);
    expect((await res.json()).status).toBe('queued');
  });

  it('shows the usage a failed job already spent', async () => {
    mocks.readBlackboardJob.mockResolvedValue(
      job({
        status: 'failed',
        errorCode: 'svg_invalid',
        errorMessage: 'The model did not produce a valid board SVG after 3 attempts.',
        usage: {
          inputTokens: 900,
          outputTokens: 300,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 20,
          totalTokens: 1200,
        },
        finishedAt: new Date('2026-01-01T00:02:00Z'),
      }),
    );
    const json = await (await poll('job-1')).json();

    expect(json.status).toBe('failed');
    expect(json.done).toBe(true);
    expect(json.usage).toEqual({
      inputTokens: 900,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 20,
      totalTokens: 1200,
    });
    expect(json.error.code).toBe('svg_invalid');
    expect(json.result).toBeUndefined();
  });

  it('reports an all-zero usage for a queued job that spent nothing', async () => {
    mocks.readBlackboardJob.mockResolvedValue(job());
    const json = await (await poll('job-1')).json();

    expect(json.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    });
  });
});
