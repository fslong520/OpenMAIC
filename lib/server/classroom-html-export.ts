/**
 * Server-side standalone-HTML export of a finished classroom
 * (`GET /api/generate-classroom/:jobId/html`).
 *
 * The browser export (`lib/export/use-export-html.ts`) and this module run the
 * same `buildStandaloneHtmlExport`; the server supplies what only a browser
 * had: a document store bound to the requesting owner, an asset resolver
 * bound to that same owner (never a shared pool — one owner's bytes must not
 * answer another owner's request), the precompiled player assets read from
 * `public/`, an in-memory KV for the document migration seam, and a DOM for
 * the rich-text helpers, installed only for the duration of one export and
 * serialized so two concurrent exports can never observe each other's
 * document.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { KVScope, KVStore } from '@openmaic/storage';
import type { Scene, Stage } from '@/lib/types/stage';

import type { StandalonePlayerStrings } from '@/lib/export/standalone-html/contract';
import { STANDALONE_PLAYER_STRING_KEYS } from '@/lib/export/standalone-html/contract';
import { StandaloneHtmlTooLargeError } from '@/lib/export/standalone-html/limits';
import { buildStandaloneHtmlExport } from '@/lib/export/standalone-html/build-standalone-html';
import enUS from '@/lib/i18n/locales/en-US.json';
import { resolveOwnedAsset } from '@/lib/persistence/resolve-server-asset';
import { pblSceneAsPersisted } from '@/lib/pbl/v2/runtime/persisted-scene';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';

/** Cap on one player asset read from `public/` (the precompiled bundles). */
const PLAYER_ASSET_MAX_BYTES = 16 * 1024 * 1024;
/** Cap on one media asset resolved from the owner's pool during export. */
const OWNER_ASSET_MAX_BYTES = 128 * 1024 * 1024;
/** How long one built page is reused for repeat downloads of the same course. */
const EXPORT_CACHE_TTL_MS = 5 * 60_000;
const EXPORT_CACHE_MAX_ENTRIES = 8;

/**
 * In-memory KV for the document-migration seam. Server exports never persist
 * migration state: the store is the source of truth and this only satisfies
 * the seam's optional KV dependency, which otherwise requires a browser
 * `localStorage`.
 */
class MemoryKvStore implements KVStore {
  private readonly entries = new Map<string, unknown>();

  async get<T>(key: string, _scope?: KVScope): Promise<T | null> {
    return (this.entries.get(key) as T | undefined) ?? null;
  }

  async set<T>(key: string, value: T, _scope?: KVScope): Promise<void> {
    this.entries.set(key, value);
  }

  async remove(key: string, _scope?: KVScope): Promise<void> {
    this.entries.delete(key);
  }

  async keys(prefix = '', _scope?: KVScope): Promise<string[]> {
    return [...this.entries.keys()].filter((key) => key.startsWith(prefix));
  }
}

/**
 * The ONLY origin a server export may fetch directly: a deployment-configured
 * value, never derived from request headers (a forged X-Forwarded-Host must
 * not become a same-origin trust anchor). Unset or malformed values mean
 * "unconfigured": direct http(s) fetches are then refused entirely and every
 * remote resource goes through the SSRF-guarded proxy (which fails closed on
 * a server without a trusted origin to anchor its endpoint).
 */
export function resolveExportTrustedOrigin(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env.OPENMAIC_EXPORT_TRUSTED_ORIGIN || env.OPENMAIC_PUBLIC_ORIGIN;
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return undefined;
    if (parsed.search || parsed.hash) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export type ClassroomHtmlExportFailureReason =
  | 'course_not_found'
  | 'too_large'
  | 'unsupported'
  | 'export_failed';

export type ClassroomHtmlExportOutcome =
  | {
      ok: true;
      html: string;
      byteSize: number;
      missingAudioCount: number;
      inlineFailureCount: number;
      narrationIncluded: boolean;
    }
  | { ok: false; reason: ClassroomHtmlExportFailureReason; message: string };

export interface ClassroomHtmlExportInput {
  ownerId: string;
  stageId: string;
  /** Absolute origin of this request; PBL scenes link back to the online classroom. */
  origin: string;
  /** Defaults to true (narration and media embedded); `false` builds the light page. */
  includeNarration?: boolean;
}

export interface ClassroomHtmlExportDeps {
  /** Course loader seam for tests; production reads the owner-bound store. */
  loadDocument?: (
    input: ClassroomHtmlExportInput,
  ) => Promise<{ stage: Stage; scenes: Scene[] } | null>;
  /**
   * Store passed to the export as `documentDeps.store` — the migration seam
   * refuses to run without one. Production derives it from `ownerId`; tests
   * that inject `loadDocument` may inject this alongside.
   */
  documentStore?: Awaited<ReturnType<typeof getOwnerScopedDocumentStore>>;
  /** Owner-bound asset resolver; production resolves through the asset pool. */
  resolveAssetBytes?: (ref: string) => Promise<Blob | null>;
  /** Player asset reader; production reads `public/` from disk. */
  fetchAsset?: (assetPath: string) => Promise<string>;
}

/** English player strings from the shipped locale (the API has no UI locale). */
function playerStrings(): StandalonePlayerStrings {
  const source = (enUS as { export?: { htmlPlayer?: Partial<Record<string, string>> } }).export
    ?.htmlPlayer;
  return Object.fromEntries(
    STANDALONE_PLAYER_STRING_KEYS.map((key) => [key, source?.[key] ?? key]),
  ) as StandalonePlayerStrings;
}

/** Read one precompiled player asset from `public/`, refusing path escapes. */
async function readPlayerAsset(assetPath: string): Promise<string> {
  const publicRoot = path.join(process.cwd(), 'public');
  const target = path.resolve(publicRoot, assetPath);
  if (target !== publicRoot && !target.startsWith(publicRoot + path.sep)) {
    throw new Error(`Standalone player asset path escapes public/: ${assetPath}`);
  }
  const stat = await readFile(target).catch(() => null);
  if (!stat) throw new Error(`Standalone player asset unavailable: ${assetPath}`);
  if (stat.byteLength > PLAYER_ASSET_MAX_BYTES) {
    throw new Error(`Standalone player asset too large: ${assetPath}`);
  }
  return stat.toString('utf8');
}

/** Owner-bound pool resolver: one owner's ids resolve to one owner's bytes. */
function createOwnerAssetResolver(ownerId: string) {
  return async (ref: string): Promise<Blob | null> => {
    try {
      const resolution = await resolveOwnedAsset(
        ref,
        ownerId,
        process.env.DATABASE_URL ?? '',
        OWNER_ASSET_MAX_BYTES,
      );
      if (resolution.status !== 'resolved') return null;
      return new Blob([new Uint8Array(resolution.buffer)], { type: resolution.mimeType });
    } catch {
      return null;
    }
  };
}

let documentSwapQueue: Promise<unknown> = Promise.resolve();
let sharedExportDocument: Document | undefined;

/**
 * Run `work` with a `globalThis.document` (linkedom), serialized across
 * concurrent exports and restored in `finally`, so a caller's in-flight
 * browser code can never see another export's document — or this one's —
 * after it finishes.
 */
async function withExportDocument<T>(work: () => Promise<T>): Promise<T> {
  const run = documentSwapQueue.then(async () => {
    if (!sharedExportDocument) {
      const { parseHTML } = await import('linkedom');
      sharedExportDocument = parseHTML('<!doctype html><html><head></head><body></body></html>')
        .document as unknown as Document;
    }
    const global = globalThis as { document?: Document };
    const hadDocument = 'document' in global;
    const previous = global.document;
    global.document = sharedExportDocument;
    try {
      return await work();
    } finally {
      if (hadDocument) global.document = previous;
      else delete global.document;
    }
  });
  // Keep the queue alive after failures; the caller still sees the error.
  documentSwapQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function loadOwnerCourse(input: ClassroomHtmlExportInput): Promise<{
  store: Awaited<ReturnType<typeof getOwnerScopedDocumentStore>>;
  stage: Stage;
  scenes: Scene[];
} | null> {
  const store = await getOwnerScopedDocumentStore(input.ownerId);
  const document = await store.loadDocument(input.stageId);
  if (!document) return null;
  return { store, stage: document.stage as Stage, scenes: document.scenes as Scene[] };
}

/** Classify an export failure into the route's HTTP status buckets. */
function classifyFailure(error: unknown): {
  reason: ClassroomHtmlExportFailureReason;
  message: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof StandaloneHtmlTooLargeError) {
    return { reason: 'too_large', message };
  }
  if (/indexeddb|dexie|localstorage|pbl/i.test(message)) {
    return { reason: 'unsupported', message };
  }
  return { reason: 'export_failed', message };
}

export async function exportClassroomHtml(
  input: ClassroomHtmlExportInput,
  deps: ClassroomHtmlExportDeps = {},
): Promise<ClassroomHtmlExportOutcome> {
  const includeNarration = input.includeNarration !== false;
  let store: Awaited<ReturnType<typeof getOwnerScopedDocumentStore>> | undefined =
    deps.documentStore;
  let loaded: { stage: Stage; scenes: Scene[] } | null;
  try {
    if (deps.loadDocument) {
      loaded = await deps.loadDocument(input);
    } else {
      const course = await loadOwnerCourse(input);
      loaded = course;
      store = course?.store;
    }
  } catch (error) {
    const classified = classifyFailure(error);
    return { ok: false, ...classified };
  }
  if (!loaded) {
    return {
      ok: false,
      reason: 'course_not_found',
      message: 'The classroom course no longer exists.',
    };
  }

  const resolveAssetBytes = deps.resolveAssetBytes ?? createOwnerAssetResolver(input.ownerId);
  const fetchAsset = deps.fetchAsset ?? readPlayerAsset;
  const classroomUrl = `${input.origin}/classroom/${input.stageId}`;

  try {
    const built = await withExportDocument(() =>
      buildStandaloneHtmlExport(loaded.stage, loaded.scenes, {
        strings: playerStrings(),
        lang: loaded.stage.languageDirective || 'zh-CN',
        classroomUrl,
        includeNarration,
        useExporterSdk: false,
        // The server never packages PBL v3 project resources: package-client's
        // module chain reaches React/i18n, which the RSC route runtime cannot
        // evaluate, and a downloaded page opens without the online project.
        pblProjects: false,
        // The browser prepares scenes by syncing the PBL runtime, which needs
        // a learner key only a browser holds; on the server the same strip to
        // the design template is applied directly — learner state never enters
        // a downloaded page, and no runtime store is touched.
        preparePBLScenes: async (_stageId, scenesToPrepare) =>
          scenesToPrepare.map(pblSceneAsPersisted),
        origin: input.origin,
        trustedOrigin: resolveExportTrustedOrigin(),
        format: 'html',
        fetchAsset,
        resolveAssetBytes,
        documentDeps: {
          // The migration seam resolves the store from deps and refuses to
          // run without one; the owner-bound store is both the reader above
          // and the seam's destination, so one owner's document is the only
          // document this export can touch.
          store,
          kv: new MemoryKvStore(),
          lockManager: null,
        },
      }),
    );
    const html = await built.blob.text();
    return {
      ok: true,
      html,
      byteSize: built.byteSize,
      missingAudioCount: built.missingAudioCount,
      inlineFailureCount: built.inlineFailures.length,
      narrationIncluded: includeNarration,
    };
  } catch (error) {
    const classified = classifyFailure(error);
    return { ok: false, ...classified };
  }
}

interface CachedExport {
  outcome: Promise<ClassroomHtmlExportOutcome>;
  storedAt: number;
}

const exportCache = new Map<string, CachedExport>();

/**
 * Build (or reuse) one page per `owner + stage + narration`. Concurrent
 * downloads of the same page share a single build; a failed build is not
 * cached, and the cache stays small so repeated downloads of many courses
 * cannot grow without bound.
 */
export function getCachedClassroomHtmlExport(
  key: string,
  build: () => Promise<ClassroomHtmlExportOutcome>,
): Promise<ClassroomHtmlExportOutcome> {
  const hit = exportCache.get(key);
  if (hit && Date.now() - hit.storedAt < EXPORT_CACHE_TTL_MS) return hit.outcome;
  const outcome = build();
  exportCache.set(key, { outcome, storedAt: Date.now() });
  void outcome.then((result) => {
    if (!result.ok) exportCache.delete(key);
  });
  if (exportCache.size > EXPORT_CACHE_MAX_ENTRIES) {
    const oldest = exportCache.keys().next().value;
    if (oldest !== undefined) exportCache.delete(oldest);
  }
  return outcome;
}
