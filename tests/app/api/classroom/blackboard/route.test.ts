import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { RuntimeAppendConflictError } from '@openmaic/storage';
import { WhiteboardRuntimeNoChangeError } from '@/lib/whiteboard/runtime/types';

const identity = vi.hoisted(() => ({
  resolveRequestOwner: vi.fn(),
  invalidOwnerCredentialResponse: vi.fn(),
}));

const persistence = vi.hoisted(() => ({
  createClassroomBlackboardService: vi.fn(),
  classroomBlackboardPayload: vi.fn((operation: unknown) => operation),
  isValidBlackboardId: (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    /^[A-Za-z0-9_.:-]+$/.test(value),
}));

vi.mock('@/lib/server/identity/resolve', () => ({
  resolveRequestOwner: identity.resolveRequestOwner,
}));
vi.mock('@/lib/server/identity/with-owner', () => ({
  invalidOwnerCredentialResponse: identity.invalidOwnerCredentialResponse,
}));
vi.mock('@/lib/blackboard/server', () => ({
  createClassroomBlackboardService: persistence.createClassroomBlackboardService,
  classroomBlackboardPayload: persistence.classroomBlackboardPayload,
  isValidBlackboardId: persistence.isValidBlackboardId,
}));

function ownerOk(ownerId: string) {
  return { ok: true, principal: { ownerId } } as never;
}

function getRequest(params: Record<string, string>): NextRequest {
  const url = new URL('http://localhost/api/classroom/blackboard');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return new NextRequest(url);
}

function postRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/classroom/blackboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

interface FakeBlackboardService {
  read: ReturnType<typeof vi.fn>;
  append: ReturnType<typeof vi.fn>;
}

function fakeService(overrides: Partial<FakeBlackboardService> = {}): FakeBlackboardService {
  const elements: unknown[] = [];
  return {
    read: vi.fn(async () => ({ lastSeq: 1, whiteboard: { elements: [...elements] } })),
    append: vi.fn(
      async (input: { stageId: string; payload: { kind: string; element?: unknown } }) => {
        if (input.payload.kind === 'element_added') elements.push(input.payload.element);
        else elements.splice(0, elements.length);
        return { state: { lastSeq: 2, whiteboard: { elements: [...elements] } } };
      },
    ),
    ...overrides,
  };
}

async function loadRoute() {
  return import('@/app/api/classroom/blackboard/route');
}

const validText = {
  id: 'bb-t1',
  type: 'text',
  content: 'hello',
  left: 10,
  top: 10,
  width: 200,
  height: 80,
  rotate: 0,
  defaultFontName: 'Arial',
  defaultColor: '#333333',
};

describe('GET /api/classroom/blackboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    identity.invalidOwnerCredentialResponse.mockReturnValue(
      Response.json({ error: 'unauthorized' }, { status: 401 }),
    );
  });

  it('rejects a request without owner credential', async () => {
    identity.resolveRequestOwner.mockResolvedValue({ ok: false, reason: 'missing' });
    const { GET } = await loadRoute();
    const response = await GET(getRequest({ stageId: 's1', sceneId: 'c1' }));
    expect(response.status).toBe(401);
    expect(persistence.createClassroomBlackboardService).not.toHaveBeenCalled();
  });

  it('400s on missing or malformed ids before opening a service', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    const { GET } = await loadRoute();
    const bad = await GET(getRequest({ stageId: '', sceneId: 'c1' }));
    expect(bad.status).toBe(400);
    const injected = await GET(getRequest({ stageId: 's1', sceneId: '../../etc' }));
    expect(injected.status).toBe(400);
    expect(persistence.createClassroomBlackboardService).not.toHaveBeenCalled();
  });

  it('scopes the read to the requesting owner', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    const service = fakeService();
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { GET } = await loadRoute();
    const response = await GET(getRequest({ stageId: 's1', sceneId: 'c1' }));
    expect(response.status).toBe(200);
    expect(persistence.createClassroomBlackboardService).toHaveBeenCalledWith('owner-A', 'c1');
    expect(await response.json()).toMatchObject({ elements: [], persisted: true });
  });

  it('reports persisted:false when the deployment has no database', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    persistence.createClassroomBlackboardService.mockResolvedValue(null);
    const { GET } = await loadRoute();
    const response = await GET(getRequest({ stageId: 's1', sceneId: 'c1' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ elements: [], lastSeq: null, persisted: false });
  });

  it('answers 500 when persistence initialization fails', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    persistence.createClassroomBlackboardService.mockRejectedValue(new Error('db down'));
    const { GET } = await loadRoute();
    const response = await GET(getRequest({ stageId: 's1', sceneId: 'c1' }));
    expect(response.status).toBe(500);
  });
});

describe('POST /api/classroom/blackboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    identity.invalidOwnerCredentialResponse.mockReturnValue(
      Response.json({ error: 'unauthorized' }, { status: 401 }),
    );
  });

  it('400s an element that fails the stored-element whitelist', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    const service = fakeService();
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();

    const smuggled = await POST(
      postRequest({
        stageId: 's1',
        sceneId: 'c1',
        op: 'append',
        element: { ...validText, html: '<b>x</b>' },
      }),
    );
    expect(smuggled.status).toBe(400);

    const unknownType = await POST(
      postRequest({
        stageId: 's1',
        sceneId: 'c1',
        op: 'append',
        element: { id: 'x', type: 'video' },
      }),
    );
    expect(unknownType.status).toBe(400);

    const badOp = await POST(postRequest({ stageId: 's1', sceneId: 'c1', op: 'wipe' }));
    expect(badOp.status).toBe(400);
    expect(service.append).not.toHaveBeenCalled();
  });

  it('persists an append under the requesting owner only', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-B'));
    const service = fakeService();
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();
    const response = await POST(
      postRequest({ stageId: 's1', sceneId: 'c1', op: 'append', element: validText }),
    );
    expect(response.status).toBe(200);
    expect(persistence.createClassroomBlackboardService).toHaveBeenCalledWith('owner-B', 'c1');
    expect(service.append).toHaveBeenCalledWith(
      expect.objectContaining({ stageId: 's1', expectedLastSeq: 1 }),
    );
    expect(await response.json()).toMatchObject({ persisted: true, lastSeq: 2 });
  });

  it('persists a whole-board svg element and rejects a scripted one', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-B'));
    const service = fakeService();
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();

    const svgDoc =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 563" width="1000" height="563">' +
      '<rect x="40" y="40" width="200" height="100" fill="#ffd166"/></svg>';
    const validImage = {
      id: 'bb-s1',
      type: 'image',
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgDoc)}`,
      left: 0,
      top: 0,
      width: 1000,
      height: 563,
      rotate: 0,
      fixedRatio: true,
    };
    const ok = await POST(
      postRequest({ stageId: 's1', sceneId: 'c1', op: 'append', element: validImage }),
    );
    expect(ok.status).toBe(200);

    const scripted = await POST(
      postRequest({
        stageId: 's1',
        sceneId: 'c1',
        op: 'append',
        element: {
          ...validImage,
          id: 'bb-s2',
          src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg><script>alert(1)</script></svg>')}`,
        },
      }),
    );
    expect(scripted.status).toBe(400);

    const remote = await POST(
      postRequest({
        stageId: 's1',
        sceneId: 'c1',
        op: 'append',
        element: { ...validImage, id: 'bb-s3', src: 'https://evil.example/x.svg' },
      }),
    );
    expect(remote.status).toBe(400);
    expect(service.append).toHaveBeenCalledTimes(1);
  });

  it('clears an already-empty board idempotently without appending', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-B'));
    const service = fakeService(); // starts with elements: []
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();

    const res = await POST(postRequest({ stageId: 's1', sceneId: 'c1', op: 'clear' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ elements: [], persisted: true });
    expect(service.append).not.toHaveBeenCalled();
  });

  it('still clears a non-empty board', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-B'));
    const service = fakeService();
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();

    const added = await POST(
      postRequest({ stageId: 's1', sceneId: 'c1', op: 'append', element: validText }),
    );
    expect(added.status).toBe(200);

    const cleared = await POST(postRequest({ stageId: 's1', sceneId: 'c1', op: 'clear' }));
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ elements: [] });
    expect(service.append).toHaveBeenCalledTimes(2);
  });

  it('answers 200 when a concurrent clear hits the runtime no-change error', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-B'));
    const service = fakeService({
      read: vi.fn(async () => ({ lastSeq: 3, whiteboard: { elements: [{ id: 'keep' }] } })),
      append: vi.fn(async () => {
        throw new WhiteboardRuntimeNoChangeError('whiteboard_empty');
      }),
    });
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();

    const res = await POST(postRequest({ stageId: 's1', sceneId: 'c1', op: 'clear' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      elements: [{ id: 'keep' }],
      lastSeq: 3,
      persisted: true,
    });
  });

  it('returns 409 when the op log keeps conflicting', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    const service = fakeService({
      append: vi.fn(async () => {
        throw new RuntimeAppendConflictError('s1', 1, 9);
      }),
    });
    persistence.createClassroomBlackboardService.mockResolvedValue(service);
    const { POST } = await loadRoute();
    const response = await POST(
      postRequest({ stageId: 's1', sceneId: 'c1', op: 'append', element: validText }),
    );
    expect(response.status).toBe(409);
    expect(service.append.mock.calls).toHaveLength(3);
  });

  it('answers 500 when persistence initialization fails', async () => {
    identity.resolveRequestOwner.mockResolvedValue(ownerOk('owner-A'));
    persistence.createClassroomBlackboardService.mockRejectedValue(new Error('db down'));
    const { POST } = await loadRoute();
    const response = await POST(postRequest({ stageId: 's1', sceneId: 'c1', op: 'clear' }));
    expect(response.status).toBe(500);
  });
});
