/**
 * The interactive game generation API contract: admission (`requirement`
 * alone, model availability checked against the `scene-content:interactive`
 * slot), the poll view with owner scoping, and the download gated on a
 * succeeded job.
 *
 * The queue is faked (it is exercised in `tests/server/game-jobs.test.ts`), so
 * these tests pin the HTTP surface: status codes, the 404 that must not reveal
 * whether a foreign job exists, and the fact that a request cannot smuggle a
 * provider/model/key override past the body parser.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import type { GameJob } from '@/lib/server/game-jobs/store';

const mocks = vi.hoisted(() => ({
  createGameJob: vi.fn(),
  findGameJobForOwner: vi.fn(),
  wakeGameJobRunner: vi.fn(),
  resolveModel: vi.fn(),
  resolveRequestOwnerId: vi.fn(),
}));

vi.mock('@/lib/server/game-jobs/store', () => ({
  createGameJob: mocks.createGameJob,
  findGameJobForOwner: mocks.findGameJobForOwner,
}));

vi.mock('@/lib/server/game-jobs/runner', () => ({
  wakeGameJobRunner: mocks.wakeGameJobRunner,
  GAME_JOB_POLL_MS: 2000,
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

/** A page that is both a document the download route serves and a game. */
const VALID_GAME_HTML = [
  '<!DOCTYPE html>',
  '<html lang="zh-CN">',
  '<head><meta charset="utf-8"><title>勾股定理练习</title></head>',
  '<body>',
  '<canvas id="game" width="800" height="450"></canvas>',
  '<script>',
  'const RULES = "choose the leg that matches the hypotenuse";',
  'let score = 0;',
  'function render(frame) { /* first frame draws the board */ }',
  'render(0);',
  '</script>',
  '</body>',
  '</html>',
].join('\n');

function job(overrides: Partial<GameJob> = {}): GameJob {
  return {
    id: 'job-1',
    ownerId: 'owner-1',
    requirement: '勾股定理的配对练习',
    status: 'queued',
    html: null,
    usage: null,
    errorCode: null,
    errorMessage: null,
    attempt: 0,
    leaseGeneration: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function post(body: unknown) {
  return import('@/app/api/generate-game/route').then(({ POST }) =>
    POST(
      new NextRequest('http://localhost/api/generate-game', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    ),
  );
}

function poll(jobId: string) {
  return import('@/app/api/generate-game/[jobId]/route').then(({ GET }) =>
    GET(new NextRequest(`http://localhost/api/generate-game/${jobId}`), {
      params: Promise.resolve({ jobId }),
    }),
  );
}

async function download(jobId: string) {
  const routeModule = await import('@/app/api/generate-game/[jobId]/html/route');
  return routeModule.GET(new NextRequest(`http://localhost/api/generate-game/${jobId}/html`), {
    params: Promise.resolve({ jobId }),
  });
}

const ZERO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
};

beforeEach(() => {
  vi.resetModules();
  // No database in these tests: `backgroundWorkspaceId` then returns the id
  // as-is instead of canonicalizing it through the owner merge table.
  vi.stubEnv('DATABASE_URL', '');
  mocks.createGameJob.mockReset();
  mocks.findGameJobForOwner.mockReset();
  mocks.wakeGameJobRunner.mockReset();
  mocks.resolveModel.mockReset();
  mocks.resolveRequestOwnerId.mockReset();
  mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
  mocks.resolveModel.mockResolvedValue({ providerId: 'openai', apiKey: 'server-key' });
  mocks.createGameJob.mockResolvedValue({ id: 'job-1' });
});

describe('POST /api/generate-game', () => {
  it('queues one requirement as the request owner and answers 202 with an absolute poll url', async () => {
    const res = await post({ requirement: '  勾股定理的配对练习  ' });
    const json = await res.json();

    expect(res.status).toBe(202);
    expect(json).toEqual({
      success: true,
      jobId: 'job-1',
      status: 'queued',
      pollUrl: 'http://localhost/api/generate-game/job-1',
      pollIntervalMs: 2000,
      usage: ZERO_USAGE,
    });
    expect(mocks.createGameJob).toHaveBeenCalledWith({
      ownerId: 'owner-1',
      requirement: '勾股定理的配对练习',
    });
    expect(mocks.wakeGameJobRunner).toHaveBeenCalledTimes(1);
  });

  it('reads requirement alone: a provider/model/key override never reaches the job', async () => {
    const res = await post({
      requirement: 'one knowledge point',
      provider: 'evil',
      model: 'evil/model',
      apiKey: 'sk-should-not-land',
      baseUrl: 'https://evil.example',
    });

    expect(res.status).toBe(202);
    const [input] = mocks.createGameJob.mock.calls[0] as [{ ownerId: string; requirement: string }];
    expect(input).toEqual({ ownerId: 'owner-1', requirement: 'one knowledge point' });
    expect(JSON.stringify(mocks.createGameJob.mock.calls)).not.toContain('sk-should-not-land');
    // The slot is resolved from the server configuration, not from the body.
    expect(mocks.resolveModel).toHaveBeenCalledWith({
      stage: 'scene-content:interactive',
      workspaceId: 'owner-1',
    });
  });

  it('refuses a missing or empty requirement', async () => {
    const missing = await post({});
    expect(missing.status).toBe(400);
    expect((await missing.json()).errorCode).toBe('MISSING_REQUIRED_FIELD');

    const blank = await post({ requirement: '   ' });
    expect(blank.status).toBe(400);
    expect((await blank.json()).errorCode).toBe('MISSING_REQUIRED_FIELD');
    expect(mocks.createGameJob).not.toHaveBeenCalled();
  });

  it('refuses a requirement longer than the documented limit', async () => {
    const res = await post({ requirement: 'a'.repeat(4001) });

    expect(res.status).toBe(400);
    expect((await res.json()).errorCode).toBe('INVALID_REQUEST');
    expect(mocks.createGameJob).not.toHaveBeenCalled();
  });

  it('refuses when the interactive content slot has no usable model', async () => {
    const { SlotUnassignedError } = await import('@/lib/server/model-config/runtime');
    mocks.resolveModel.mockRejectedValue(new SlotUnassignedError('llm'));
    const res = await post({ requirement: 'one knowledge point' });
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.errorCode).toBe('MISSING_MODEL');
    expect(mocks.createGameJob).not.toHaveBeenCalled();
  });

  it('refuses a model the configuration cannot build with MODEL_CONFIG_INVALID', async () => {
    const { ModelConfigurationError } = await import('@/lib/server/model-config/llm');
    mocks.resolveModel.mockRejectedValue(
      new ModelConfigurationError(
        'MODEL_CONFIG_INVALID',
        'A proxy can only be set by the deployment',
      ),
    );
    const res = await post({ requirement: 'one knowledge point' });

    expect(res.status).toBe(400);
    expect((await res.json()).errorCode).toBe('MODEL_CONFIG_INVALID');
    expect(mocks.createGameJob).not.toHaveBeenCalled();
  });
});

describe('GET /api/generate-game/:jobId', () => {
  it('answers 404 for a job the owner does not own, exactly like an unknown id', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(null);
    const res = await poll('job-missing');
    expect(res.status).toBe(404);

    mocks.findGameJobForOwner.mockResolvedValue(null);
    const foreign = await poll('job-someone-elses');
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await res.json());
    expect(mocks.findGameJobForOwner).toHaveBeenLastCalledWith('job-someone-elses', 'owner-1');
  });

  it('rejects a job id that is not a job id before reading storage', async () => {
    const res = await poll('../../etc/passwd');

    expect(res.status).toBe(400);
    expect((await res.json()).errorCode).toBe('INVALID_REQUEST');
    expect(mocks.findGameJobForOwner).not.toHaveBeenCalled();
  });

  it('reports a running job with the poll url, no result and no error', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({ status: 'running', startedAt: new Date('2026-01-01T00:00:01Z') }),
    );
    const json = await (await poll('job-1')).json();

    expect(json).toMatchObject({
      jobId: 'job-1',
      status: 'running',
      done: false,
      pollUrl: 'http://localhost/api/generate-game/job-1',
      pollIntervalMs: 2000,
      usage: ZERO_USAGE,
      startedAt: '2026-01-01T00:00:01.000Z',
    });
    expect(json.result).toBeUndefined();
    expect(json.error).toBeUndefined();
  });

  it('points a succeeded job at its own download url', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({
        status: 'succeeded',
        html: VALID_GAME_HTML,
        usage: { inputTokens: 1200, outputTokens: 800, totalTokens: 2000 } as never,
      }),
    );
    const json = await (await poll('job-1')).json();

    expect(json).toMatchObject({
      status: 'succeeded',
      done: true,
      result: { htmlUrl: 'http://localhost/api/generate-game/job-1/html' },
      usage: {
        inputTokens: 1200,
        outputTokens: 800,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 2000,
      },
    });
    expect(json.error).toBeUndefined();
  });

  it('reports a failed job with a bounded error code, no result, and the usage it spent', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({
        status: 'failed',
        errorCode: 'html_invalid',
        errorMessage: 'The model did not produce a playable game HTML after 3 attempts.',
        usage: {
          inputTokens: 900,
          outputTokens: 300,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 20,
          totalTokens: 1200,
        } as never,
        finishedAt: new Date('2026-01-01T00:02:00Z'),
      }),
    );
    const json = await (await poll('job-1')).json();

    expect(json).toMatchObject({
      status: 'failed',
      done: true,
      error: { code: 'html_invalid', message: expect.stringContaining('attempts') },
      usage: {
        inputTokens: 900,
        outputTokens: 300,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 20,
        totalTokens: 1200,
      },
    });
    expect(json.result).toBeUndefined();
    expect(JSON.stringify(json)).not.toContain('<canvas');
  });

  it('reports an all-zero usage for a queued job that spent nothing', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(job());
    const json = await (await poll('job-1')).json();

    expect(json.usage).toEqual(ZERO_USAGE);
  });
});

describe('GET /api/generate-game/:jobId/html', () => {
  it('refuses a job that has not succeeded', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(job({ status: 'running' }));
    expect((await download('job-1')).status).toBe(409);

    mocks.findGameJobForOwner.mockResolvedValue(job({ status: 'queued' }));
    expect((await download('job-1')).status).toBe(409);
  });

  it('answers 404 for a foreign job, exactly like an unknown id', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(null);
    const unknown = await download('job-missing');
    expect(unknown.status).toBe(404);

    const foreign = await download('job-someone-elses');
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await unknown.json());
  });

  it('serves the complete page with the standalone CSP, attachment and no caching', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({ status: 'succeeded', html: VALID_GAME_HTML }),
    );
    const res = await download('job-1');
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(res.headers.get('content-disposition')).toContain('game-job-1.html');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'unsafe-inline' 'unsafe-eval' data: blob:");
    expect(csp).toContain("connect-src 'none'");
    // The page itself is served byte for byte: a canvas game, its rules and
    // its first frame are in the body the client receives.
    expect(body).toBe(VALID_GAME_HTML);
    expect(body).toContain('<canvas id="game"');
    expect(body).toContain('const RULES');
    expect(body).toContain('render(0);');
  });

  it('refuses a stored row that is no longer a servable document', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({ status: 'succeeded', html: 'not a document' }),
    );
    const res = await download('job-1');

    expect(res.status).toBe(409);
    expect((await res.json()).errorCode).toBe('GENERATION_FAILED');
  });

  it('refuses a page whose inline script is cut off before its closing tag', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({
        status: 'succeeded',
        html: '<!DOCTYPE html><html><head><title>cut off</title><script>const a = 1;</head></html>',
      }),
    );
    const res = await download('job-1');

    expect(res.status).toBe(409);
    expect((await res.json()).errorCode).toBe('GENERATION_FAILED');
  });

  it('refuses a document with no script at all: not a playable game', async () => {
    mocks.findGameJobForOwner.mockResolvedValue(
      job({
        status: 'succeeded',
        html: '<!DOCTYPE html><html><head><title>static</title></head><body>hi</body></html>',
      }),
    );
    const res = await download('job-1');

    expect(res.status).toBe(409);
  });
});

describe('admission limit', () => {
  it('refuses a submission once the owner holds the active-job limit (429)', async () => {
    mocks.createGameJob.mockResolvedValue({ refused: 'active_limit' });
    const res = await post({ requirement: 'one more knowledge point' });
    const json = await res.json();

    expect(res.status).toBe(429);
    expect(json.errorCode).toBe('ACTIVE_RUN_LIMIT');
    expect(mocks.wakeGameJobRunner).not.toHaveBeenCalled();
  });
});
