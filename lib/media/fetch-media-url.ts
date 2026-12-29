import { fetchProxiedMediaUrl } from './proxy-media-cache';

async function waitForRenderedMedia(url: string, maxWaitMs: number): Promise<void> {
  if (typeof document === 'undefined' || typeof location === 'undefined') return;
  const target = new URL(url, location.href).href;
  const element = [
    ...document.querySelectorAll<HTMLImageElement | HTMLMediaElement>(
      'img[src],video[src],audio[src]',
    ),
  ].find((candidate) => {
    const source = candidate.currentSrc || candidate.getAttribute('src');
    return source ? new URL(source, location.href).href === target : false;
  });
  if (!element) return;
  if (element.tagName === 'IMG' && (element as HTMLImageElement).complete) return;
  if (element.tagName !== 'IMG' && (element as HTMLMediaElement).readyState >= 2) return;

  await new Promise<void>((resolve) => {
    const events = element.tagName === 'IMG' ? ['load', 'error'] : ['loadeddata', 'error'];
    const finish = () => {
      window.clearTimeout(timer);
      for (const event of events) element.removeEventListener(event, finish);
      resolve();
    };
    const timer = window.setTimeout(finish, maxWaitMs);
    for (const event of events) element.addEventListener(event, finish, { once: true });
  });
}

/**
 * Fetch a media URL through the same-origin media proxy when it is remote.
 * A plain browser fetch is CORS-blocked for cross-origin media exactly where
 * a media element would still play, and the proxy carries the SSRF guard and
 * its response limit. Same-origin absolute URLs go direct: the proxy's SSRF
 * guard rejects loopback and private-network targets unless the deployment
 * opts in, and a self-hosted deployment's own media routes are exactly that.
 * Local schemes (data:, relative) go direct. Always bounded; the caller maps
 * the response.
 *
 * Cross-origin requests route through the shared proxy-media negative cache:
 * a 4xx verdict for a URL is remembered for the session and later calls
 * short-circuit without a network request, so callers that re-probe the same
 * URL on every load/play tick (legacy asset conversion, exports) cannot spam
 * the proxy with a URL the upstream has permanently refused.
 */
export async function fetchMediaUrl(
  url: string,
  timeoutMs: number,
  options: {
    cache?: RequestCache;
    waitForRenderedMedia?: boolean;
    /** Parse base for relative URLs in a server export; never a trust anchor. */
    origin?: string;
    /** Configured trusted deployment origin (server only): the only origin a direct http(s) fetch may reach. */
    trustedOrigin?: string;
  } = {},
): Promise<Response> {
  const init = { signal: AbortSignal.timeout(timeoutMs) };
  const directInit: RequestInit = { ...init, ...(options.cache ? { cache: options.cache } : {}) };
  const fetchDirect = (target: string) =>
    (options.waitForRenderedMedia ? waitForRenderedMedia(url, 2_000) : Promise.resolve()).then(() =>
      fetch(target, directInit),
    );

  if (!options.origin) {
    // Browser semantics, unchanged: the literal http(s) check, `location` for
    // same-origin, everything else fetched straight from the page.
    if (url.startsWith('http://') || url.startsWith('https://')) {
      const sameOrigin =
        typeof location !== 'undefined' && new URL(url, location.href).origin === location.origin;
      if (sameOrigin) return fetchDirect(url);
      return fetchProxiedMediaUrl(url, init);
    }
    return fetchDirect(url);
  }

  // Server export: normalize FIRST. A literal startsWith check misses
  // protocol-relative (`//evil`), extra slashes (`///evil`), uppercase schemes
  // (`HTTP://evil`) and leading whitespace — each of which `new URL` resolves
  // to an external absolute URL that a direct fetch would then reach without
  // the proxy's SSRF guard.
  let target: URL;
  try {
    target = new URL(url, options.origin);
  } catch {
    throw new TypeError(`Unparseable media URL: ${JSON.stringify(url)}`);
  }
  if (target.protocol === 'data:' || target.protocol === 'blob:') return fetchDirect(target.href);
  if (target.protocol === 'http:' || target.protocol === 'https:') {
    // Trust anchor: ONLY the configured trusted origin may be reached by a
    // direct fetch. The request-derived origin above is a parse base, never
    // a same-origin decision — a forged X-Forwarded-Host changes no answer.
    if (options.trustedOrigin && target.origin === options.trustedOrigin) {
      return fetchDirect(target.href);
    }
    // Everything else goes through the SSRF-guarded proxy (anchored to the
    // trusted origin; unconfigured servers fail closed on the relative URL).
    return fetchProxiedMediaUrl(target.href, init, {
      trustedOrigin: options.trustedOrigin,
    });
  }
  // file:/ftp:/any other scheme never reaches fetch.
  throw new TypeError(`Unsupported media URL scheme: ${target.protocol}`);
}
