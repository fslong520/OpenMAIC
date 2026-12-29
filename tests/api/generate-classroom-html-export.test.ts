import { beforeEach, describe, expect, it, vi } from 'vitest';

import { accessDocument } from '@/lib/document-store';

const mocks = vi.hoisted(() => ({
  getOwnerScopedDocumentStore: vi.fn(),
}));

vi.mock('@/lib/server/agent-runtime/owner-scoped-documents', () => ({
  getOwnerScopedDocumentStore: mocks.getOwnerScopedDocumentStore,
}));

vi.mock('@/lib/document-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store')>()),
  accessDocument: vi.fn(async () => ({ document: null })),
}));

vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: vi.fn(
    async (_stageId: string, scenes: unknown) => scenes,
  ),
}));

import {
  standaloneFixtureScenes,
  standaloneFixtureStage,
} from '../fixtures/standalone-html-classroom';
import { exportClassroomHtml } from '@/lib/server/classroom-html-export';

const STAGE_ID = 'stage-html-export';

const input = {
  ownerId: 'owner-html',
  stageId: STAGE_ID,
  origin: 'http://test.local',
};

function deps(scenes = standaloneFixtureScenes(STAGE_ID)) {
  return {
    loadDocument: vi.fn(async () => ({ stage: standaloneFixtureStage(STAGE_ID), scenes })),
    // No media in this test's ownership scope: the owner-bound pool answers
    // nothing, exactly like a course whose media lives elsewhere.
    resolveAssetBytes: vi.fn(async () => null),
  };
}

describe('server-side classroom HTML export', () => {
  beforeEach(() => {
    mocks.getOwnerScopedDocumentStore.mockReset();
  });

  it('passes the owner-bound store into documentDeps on the production path', async () => {
    const fakeStore = {
      loadDocument: vi.fn(async () => ({
        stage: standaloneFixtureStage(STAGE_ID),
        scenes: standaloneFixtureScenes(STAGE_ID),
      })),
    };
    mocks.getOwnerScopedDocumentStore.mockResolvedValue(fakeStore);
    const result = await exportClassroomHtml(input, {
      resolveAssetBytes: async () => null,
    });
    expect(result.ok).toBe(true);
    expect(mocks.getOwnerScopedDocumentStore).toHaveBeenCalledWith('owner-html');
    expect(fakeStore.loadDocument).toHaveBeenCalledWith(STAGE_ID);
    const calls = vi.mocked(accessDocument).mock.calls;
    expect(calls.at(-1)?.[1]?.store).toBe(fakeStore);
  });

  it('builds the full page without IndexedDB and restores the DOM global', async () => {
    expect((globalThis as { document?: unknown }).document).toBeUndefined();
    const result = await exportClassroomHtml(input, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.html).toContain('<html');
    expect(result.html).toContain('Photosynthesis');
    expect(result.byteSize).toBeGreaterThan(10_000);
    expect(result.narrationIncluded).toBe(true);
    // The document swap is scoped to the export: nothing leaks afterwards.
    expect((globalThis as { document?: unknown }).document).toBeUndefined();
  });

  it('builds the light page when narration is off', async () => {
    const result = await exportClassroomHtml({ ...input, includeNarration: false }, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.narrationIncluded).toBe(false);
    expect(result.html).toContain('<html');
  });

  it('reports a deleted course instead of building', async () => {
    const result = await exportClassroomHtml(input, { ...deps(), loadDocument: async () => null });
    expect(result).toEqual({
      ok: false,
      reason: 'course_not_found',
      message: 'The classroom course no longer exists.',
    });
  });
});
