import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/document-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store')>()),
  accessDocument: vi.fn(async () => ({ document: null })),
}));

import {
  standaloneFixtureScenes,
  standaloneFixtureStage,
} from '../fixtures/standalone-html-classroom';
import type { Scene } from '@/lib/types/stage';
import {
  exportClassroomHtml,
  resolveExportTrustedOrigin,
} from '@/lib/server/classroom-html-export';

const STAGE_ID = 'stage-html-server';
const input = { ownerId: 'owner-server', stageId: STAGE_ID, origin: 'http://test.local' };

function baseDeps(scenes: readonly unknown[]) {
  return {
    loadDocument: vi.fn(async () => ({
      stage: standaloneFixtureStage(STAGE_ID),
      scenes: scenes as Scene[],
    })),
    resolveAssetBytes: vi.fn(async () => null),
  };
}

/** The fixture's PBL scene made runnable (every milestone has a microtask) and loaded with learner state. */
function runnablePblScene() {
  const pbl = standaloneFixtureScenes(STAGE_ID).find((scene) => scene.type === 'pbl');
  if (!pbl) throw new Error('fixture pbl scene missing');
  const content = pbl.content as {
    projectV2: Record<string, unknown> & {
      milestones: { microtasks: unknown[] }[];
      threads: unknown[];
      submissions: unknown[];
      runtimeEvents: unknown[];
      uiPhase: string;
    };
  };
  const project = content.projectV2;
  project.milestones[1].microtasks.push({ id: 't2', title: 'Sketch it' });
  project.uiPhase = 'play';
  project.submissions = [{ id: 'LEARNER_SUBMISSION_MARKER' }];
  project.runtimeEvents = [{ kind: 'LEARNER_RUNTIME_MARKER' }];
  project.threads = [
    { agentId: 'a1', messages: [{ id: 'm1', content: 'LEARNER_MESSAGE_MARKER' }] },
  ];
  return { ...pbl, content: { ...content } };
}

describe('server export: PBL v2 scenes and remote fetches', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('exports a runnable PBL v2 scene without the browser runtime sync and without learner state', async () => {
    const scenes = standaloneFixtureScenes(STAGE_ID).map((scene) =>
      scene.type === 'pbl' ? runnablePblScene() : scene,
    );
    const result = await exportClassroomHtml(input, baseDeps(scenes));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Design template travels; learner state does not.
    expect(result.html).toContain('Design a school greenhouse');
    expect(result.html).not.toContain('LEARNER_SUBMISSION_MARKER');
    expect(result.html).not.toContain('LEARNER_RUNTIME_MARKER');
    expect(result.html).not.toContain('LEARNER_MESSAGE_MARKER');
  });

  it('anchors legacy audio fetches to the origin and routes external URLs through the proxy endpoint', async () => {
    vi.stubEnv('OPENMAIC_EXPORT_TRUSTED_ORIGIN', 'http://test.local');
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new Error('ECONNREFUSED (test has no server)');
    });
    vi.stubGlobal('fetch', fetchMock);
    const slide = standaloneFixtureScenes(STAGE_ID).find((scene) => scene.type === 'slide');
    if (!slide) throw new Error('fixture slide scene missing');
    const withLegacyAudio = [
      {
        ...slide,
        actions: [
          { id: 'a1', type: 'speech', text: 'Hi', audioUrl: '/api/media/legacy.mp3' },
          { id: 'a2', type: 'speech', text: 'Yo', audioUrl: 'https://cdn.example.com/clip.mp3' },
        ],
      },
    ];
    const result = await exportClassroomHtml(input, baseDeps(withLegacyAudio));
    // Both fetches fail in this environment; the page still builds — never a
    // 500, never a swallowed location error — and the seam's two branches are
    // observable: the relative legacy URL anchors to the origin, the external
    // URL posts to the origin's SSRF-guarded proxy endpoint.
    expect(result.ok).toBe(true);
    const requested = fetchMock.mock.calls.map(([target]) => String(target));
    expect(requested).toContain('http://test.local/api/media/legacy.mp3');
    expect(requested).toContain('http://test.local/api/proxy-media');
  });

  it('never direct-fetches a forged X-Forwarded-Host origin end to end', async () => {
    // The request origin a forged X-Forwarded-Host would produce; with no
    // trusted origin configured nothing may be fetched from it — not even the
    // proxy endpoint, which stays relative and fails closed on a server.
    vi.stubEnv('OPENMAIC_EXPORT_TRUSTED_ORIGIN', '');
    vi.stubEnv('OPENMAIC_PUBLIC_ORIGIN', '');
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new Error('ECONNREFUSED (test has no server)');
    });
    vi.stubGlobal('fetch', fetchMock);
    const slide = standaloneFixtureScenes(STAGE_ID).find((scene) => scene.type === 'slide');
    if (!slide) throw new Error('fixture slide scene missing');
    const scenes = [
      {
        ...slide,
        actions: [
          { id: 'a1', type: 'speech', text: 'Hi', audioUrl: 'http://127.0.0.1:1/secret.mp3' },
          { id: 'a2', type: 'speech', text: 'Yo', audioUrl: '//evil-proto.example/y.mp3' },
        ],
      },
    ];
    const result = await exportClassroomHtml(
      { ...input, origin: 'http://127.0.0.1:1' },
      baseDeps(scenes),
    );
    expect(result.ok).toBe(true);
    const requested = fetchMock.mock.calls.map(([target]) => String(target));
    expect(requested.some((url) => url.includes('127.0.0.1:1'))).toBe(false);
    expect(requested.some((url) => url.includes('evil-proto.example'))).toBe(false);
    expect(requested).toContain('/api/proxy-media');
  });

  it('never direct-fetches forged-origin interactive assets end to end', async () => {
    vi.stubEnv('OPENMAIC_EXPORT_TRUSTED_ORIGIN', '');
    vi.stubEnv('OPENMAIC_PUBLIC_ORIGIN', '');
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new Error('ECONNREFUSED (test has no server)');
    });
    vi.stubGlobal('fetch', fetchMock);
    const interactive = {
      id: 'scene-int-forged',
      stageId: STAGE_ID,
      type: 'interactive',
      title: 'Lab',
      order: 0,
      content: {
        type: 'interactive',
        html:
          '<script src="/vendor/interactive/x.js"></script>' +
          '<script src="http://127.0.0.1:1/vendor/interactive/y.js"></script>',
      },
    } as unknown as Scene;
    const result = await exportClassroomHtml(
      { ...input, origin: 'http://127.0.0.1:1' },
      baseDeps([interactive]),
    );
    expect(result.ok).toBe(true);
    const requested = fetchMock.mock.calls.map(([target]) => String(target));
    expect(requested.some((url) => url.includes('127.0.0.1:1'))).toBe(false);
    expect(requested.every((url) => url === '/api/proxy-media')).toBe(true);
    expect(requested.length).toBeGreaterThan(0);
  });

  it('resolveExportTrustedOrigin accepts only a bare http(s) origin', () => {
    expect(
      resolveExportTrustedOrigin({ OPENMAIC_EXPORT_TRUSTED_ORIGIN: 'https://teach.example:8443' }),
    ).toBe('https://teach.example:8443');
    expect(resolveExportTrustedOrigin({ OPENMAIC_PUBLIC_ORIGIN: 'http://alias.example' })).toBe(
      'http://alias.example',
    );
    expect(
      resolveExportTrustedOrigin({ OPENMAIC_EXPORT_TRUSTED_ORIGIN: 'https://teach.example/base' }),
    ).toBeUndefined();
    expect(
      resolveExportTrustedOrigin({ OPENMAIC_EXPORT_TRUSTED_ORIGIN: 'ftp://x' }),
    ).toBeUndefined();
    expect(
      resolveExportTrustedOrigin({ OPENMAIC_EXPORT_TRUSTED_ORIGIN: 'not a url' }),
    ).toBeUndefined();
    expect(resolveExportTrustedOrigin({})).toBeUndefined();
  });
});
