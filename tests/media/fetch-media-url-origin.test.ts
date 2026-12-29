import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchMediaUrl } from '@/lib/media/fetch-media-url';

const ORIGIN = 'http://app.local';

describe('fetchMediaUrl with a server origin', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFailingFetch() {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new Error('ECONNREFUSED (test has no server)');
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function requestedUrls(fetchMock: ReturnType<typeof stubFailingFetch>) {
    return fetchMock.mock.calls.map(([target]) => String(target));
  }

  // Each of these passes a literal startsWith('http://') check but normalizes
  // to an external absolute URL — the direct-fetch bypass this test forbids.
  it.each([
    ['protocol-relative', '//evil-proto.example/x.mp3'],
    ['triple slash', '///evil-triple.example/x.mp3'],
    ['uppercase scheme', 'HTTP://evil-upper.example/x.mp3'],
    ['leading whitespace', '  //evil-space.example/x.mp3'],
  ])('routes a %s URL through the proxy, never direct', async (_label, evil) => {
    const fetchMock = stubFailingFetch();
    await expect(
      fetchMediaUrl(evil, 1_000, { origin: ORIGIN, trustedOrigin: ORIGIN }),
    ).rejects.toThrow();
    const requested = requestedUrls(fetchMock);
    expect(requested).toContain(`${ORIGIN}/api/proxy-media`);
    expect(requested.some((url) => url.includes('evil.example'))).toBe(false);
  });

  it('fetches a same-origin URL directly against the origin', async () => {
    const fetchMock = stubFailingFetch();
    await expect(
      fetchMediaUrl('/api/media/ok.mp3', 1_000, { origin: ORIGIN, trustedOrigin: ORIGIN }),
    ).rejects.toThrow();
    const requested = requestedUrls(fetchMock);
    expect(requested).toContain(`${ORIGIN}/api/media/ok.mp3`);
    expect(requested.some((url) => url.includes('/api/proxy-media'))).toBe(false);
  });

  it('never direct-fetches the request origin when no trusted origin is configured', async () => {
    const fetchMock = stubFailingFetch();
    const spoofed = 'http://127.0.0.1:1';
    await expect(
      fetchMediaUrl(`${spoofed}/secret.mp3`, 1_000, { origin: spoofed }),
    ).rejects.toThrow();
    await expect(
      fetchMediaUrl('//evil-proto.example/y.mp3', 1_000, { origin: spoofed }),
    ).rejects.toThrow();
    const requested = requestedUrls(fetchMock);
    expect(requested.some((url) => url.includes('127.0.0.1:1'))).toBe(false);
    expect(requested).toContain('/api/proxy-media');
  });

  it('direct-fetches only the configured trusted origin, even when the parse base differs', async () => {
    const fetchMock = stubFailingFetch();
    await expect(
      fetchMediaUrl('/api/media/ok.mp3', 1_000, {
        origin: 'http://127.0.0.1:1',
        trustedOrigin: ORIGIN,
      }),
    ).rejects.toThrow();
    await expect(
      fetchMediaUrl(`${ORIGIN}/api/media/direct.mp3`, 1_000, {
        origin: 'http://127.0.0.1:1',
        trustedOrigin: ORIGIN,
      }),
    ).rejects.toThrow();
    const requested = requestedUrls(fetchMock);
    expect(requested.some((url) => url.includes('127.0.0.1:1'))).toBe(false);
    expect(requested).toContain(`${ORIGIN}/api/media/direct.mp3`);
    // The proxy endpoint anchors to the trusted origin, never the parse base.
    expect(requested.some((url) => url.endsWith('/api/proxy-media'))).toBe(true);
    expect(requested.some((url) => url.includes('127.0.0.1:1/api/proxy-media'))).toBe(false);
  });

  it('rejects a non-http scheme without fetching anything', async () => {
    const fetchMock = stubFailingFetch();
    await expect(fetchMediaUrl('file:///etc/passwd', 1_000, { origin: ORIGIN })).rejects.toThrow(
      'Unsupported media URL scheme: file:',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
