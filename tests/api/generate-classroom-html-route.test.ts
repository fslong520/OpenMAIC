import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import type { StoredRun } from '@/lib/server/generation/run/store';

const mocks = vi.hoisted(() => ({
  buildRequestOrigin: vi.fn(),
  readGenerationRunWithMedia: vi.fn(),
  resolveRequestOwnerId: vi.fn(),
  exportClassroomHtml: vi.fn(),
}));

vi.mock('@/lib/server/generation/run/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/generation/run/store')>()),
  readGenerationRunWithMedia: mocks.readGenerationRunWithMedia,
}));

vi.mock('@/lib/server/classroom-html-export', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/classroom-html-export')>()),
  exportClassroomHtml: mocks.exportClassroomHtml,
}));

vi.mock('@/lib/server/classroom-storage', () => ({
  buildRequestOrigin: mocks.buildRequestOrigin,
}));

vi.mock('@/lib/server/identity/resolve', async () =>
  (await import('../helpers/owner-resolution-mock')).ownerResolveModule(
    mocks.resolveRequestOwnerId,
  ),
);

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const RUN_ID = 'run-AAAAAAAAAAAAAAAA';

function completedRun(stageId: string, overrides: Partial<StoredRun> = {}): StoredRun {
  return {
    id: RUN_ID,
    ownerId: 'owner-1',
    state: 'completed',
    stageId,
    step: null,
    seq: 1,
    progress: { scenesCompleted: 3, scenesTotal: 3 },
    usage: null,
    ...overrides,
  } as unknown as StoredRun;
}

function fullExportResult(html = '<html><body>classroom</body></html>') {
  return {
    ok: true as const,
    html,
    byteSize: Buffer.byteLength(html, 'utf8'),
    missingAudioCount: 0,
    inlineFailureCount: 0,
    narrationIncluded: true,
  };
}

function getRequest(jobId: string, query = '') {
  return new NextRequest(`http://test.local/api/generate-classroom/${jobId}/html${query}`);
}

async function runGet(jobId: string, query = '') {
  const { GET } = await import('@/app/api/generate-classroom/[jobId]/html/route');
  return GET(getRequest(jobId, query), { params: Promise.resolve({ jobId }) });
}

describe('GET /api/generate-classroom/:jobId/html', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveRequestOwnerId.mockReturnValue('owner-1');
    mocks.buildRequestOrigin.mockReturnValue('http://test.local');
    mocks.exportClassroomHtml.mockResolvedValue(fullExportResult());
  });

  it('refuses a malformed job id before touching storage', async () => {
    const res = await runGet('bad id!');
    expect(res.status).toBe(400);
    expect(mocks.readGenerationRunWithMedia).not.toHaveBeenCalled();
  });

  it('answers 404 for a job the owner does not own', async () => {
    mocks.readGenerationRunWithMedia.mockResolvedValue(null);
    const res = await runGet(RUN_ID);
    expect(res.status).toBe(404);
    expect(mocks.readGenerationRunWithMedia).toHaveBeenCalledWith(RUN_ID, 'owner-1');
    expect(mocks.exportClassroomHtml).not.toHaveBeenCalled();
  });

  it('answers 409 while the job has not succeeded', async () => {
    mocks.readGenerationRunWithMedia.mockResolvedValue({
      run: completedRun('stage-html-409', { state: 'generating', stageId: null }),
      media: {},
    });
    const res = await runGet(RUN_ID);
    expect(res.status).toBe(409);
    expect(mocks.exportClassroomHtml).not.toHaveBeenCalled();
  });

  it('streams the built page as a download for the owning owner', async () => {
    mocks.readGenerationRunWithMedia.mockResolvedValue({
      run: completedRun('stage-html-200'),
      media: {},
    });
    const res = await runGet(RUN_ID);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="classroom-stage-html-200.html"',
    );
    expect(await res.text()).toContain('classroom');
    expect(mocks.exportClassroomHtml).toHaveBeenCalledWith({
      ownerId: 'owner-1',
      stageId: 'stage-html-200',
      origin: 'http://test.local',
      includeNarration: true,
    });
  });

  it('maps narration=0 to the light export', async () => {
    mocks.readGenerationRunWithMedia.mockResolvedValue({
      run: completedRun('stage-html-light'),
      media: {},
    });
    const res = await runGet(RUN_ID, '?narration=0');
    expect(res.status).toBe(200);
    expect(mocks.exportClassroomHtml).toHaveBeenCalledWith(
      expect.objectContaining({ stageId: 'stage-html-light', includeNarration: false }),
    );
  });

  it('builds once for concurrent downloads of the same page', async () => {
    mocks.readGenerationRunWithMedia.mockResolvedValue({
      run: completedRun('stage-html-dedup'),
      media: {},
    });
    let release!: (value: ReturnType<typeof fullExportResult>) => void;
    mocks.exportClassroomHtml.mockReturnValue(
      new Promise<ReturnType<typeof fullExportResult>>((resolve) => {
        release = resolve;
      }),
    );
    const first = runGet(RUN_ID);
    const second = runGet(RUN_ID);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.exportClassroomHtml).toHaveBeenCalledTimes(1);
    release(fullExportResult());
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
  });

  it('does not reuse a cached page across origins', async () => {
    mocks.readGenerationRunWithMedia.mockResolvedValue({
      run: completedRun('stage-html-origin-key'),
      media: {},
    });
    mocks.buildRequestOrigin
      .mockReturnValueOnce('http://a.test')
      .mockReturnValueOnce('http://b.test');
    await runGet(RUN_ID);
    await runGet(RUN_ID);
    expect(mocks.exportClassroomHtml).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['course_not_found', 404],
    ['too_large', 413],
    ['unsupported', 422],
    ['export_failed', 500],
  ] as const)('maps an %s failure to HTTP %i', async (reason, status) => {
    mocks.readGenerationRunWithMedia.mockResolvedValue({
      run: completedRun(`stage-html-fail-${reason}`),
      media: {},
    });
    mocks.exportClassroomHtml.mockResolvedValue({
      ok: false,
      reason,
      message: `boom ${reason}`,
    });
    const res = await runGet(RUN_ID);
    expect(res.status).toBe(status);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(typeof body.error).toBe('string');
  });
});
