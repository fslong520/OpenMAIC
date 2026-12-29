/**
 * One blackboard job's work: ask the `chat-adapter` slot for a whole-board
 * animated SVG, extract the document, validate it, and feed a validation
 * error back to the model for another attempt.
 *
 * The model, provider and key come from the server's slot configuration
 * only — a request cannot override them (`POST /api/generate-blackboard`
 * accepts `requirement` alone). Every attempt runs under an abort signal
 * with a hard deadline, so a hung provider costs one bounded wait instead of
 * a stuck worker; the job then fails with `llm_timeout`.
 *
 * Token usage is the shared collector's: `callLLM` feeds the meter active on
 * this async context, so wrapping the job in `withUsageMeter` totals exactly
 * what these attempts consumed — including a job that fails after burning
 * tokens (`BlackboardGenerationError.usage`).
 */
import { callLLM } from '@/lib/ai/llm';
import { validateSvgDocument } from '@/lib/blackboard/svg';
import { createLogger } from '@/lib/logger';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';
import { resolveModel } from '@/lib/server/resolve-model';
import { usageSummary, withUsageMeter } from '@/lib/usage/collector';
import {
  BLACKBOARD_GENERATION_SOURCE,
  BLACKBOARD_MAX_ATTEMPTS,
  blackboardSystemPrompt,
  blackboardUserPrompt,
} from './prompt';
import { extractSvgDocument } from './svg-extract';
import type { TokenUsageSummary } from './usage';

const log = createLogger('BlackboardSvgGeneration');

/** Default per-attempt deadline; `BLACKBOARD_LLM_TIMEOUT_MS` overrides it. */
export const DEFAULT_BLACKBOARD_LLM_TIMEOUT_MS = 180_000;

export function blackboardLlmTimeoutMs(): number {
  const raw = Number(process.env.BLACKBOARD_LLM_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BLACKBOARD_LLM_TIMEOUT_MS;
}

export type BlackboardUsageSummary = TokenUsageSummary;

/** A failure the job records as `error { code, message }`. Never echoes model output. */
export class BlackboardGenerationError extends Error {
  readonly code: string;
  readonly usage: BlackboardUsageSummary;

  constructor(code: string, message: string, usage: BlackboardUsageSummary = usageSummary(null)) {
    super(message);
    this.name = 'BlackboardGenerationError';
    this.code = code;
    this.usage = usage;
  }
}

export interface GenerateBlackboardResult {
  svg: string;
  usage: BlackboardUsageSummary;
  attempts: number;
}

export interface GenerateBlackboardOptions {
  ownerId: string;
  requirement: string;
  /** Cancels the whole job (worker shutdown). */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Bounded, model-facing failure text; the document itself never appears in it. */
function failureMessage(code: string, detail?: string): string {
  switch (code) {
    case 'llm_timeout':
      return 'The model did not answer within the generation deadline.';
    case 'llm_failed':
      return 'The model call failed before a board document was produced.';
    case 'model_unavailable':
      return detail ?? 'No usable model is configured for this workspace.';
    case 'svg_missing':
      return 'The model reply contained no <svg> document.';
    case 'svg_invalid':
      return detail
        ? `The model did not produce a valid board SVG after ${BLACKBOARD_MAX_ATTEMPTS} attempts (${detail}).`
        : `The model did not produce a valid board SVG after ${BLACKBOARD_MAX_ATTEMPTS} attempts.`;
    default:
      return detail ?? 'Blackboard generation failed.';
  }
}

export async function generateBlackboardSvg(
  options: GenerateBlackboardOptions,
): Promise<GenerateBlackboardResult> {
  const timeoutMs = options.timeoutMs ?? blackboardLlmTimeoutMs();

  let model: Awaited<ReturnType<typeof resolveModel>>;
  try {
    model = await resolveModel({
      stage: 'chat-adapter',
      workspaceId: await backgroundWorkspaceId(options.ownerId),
    });
  } catch (error) {
    // Slot/config refusals are raised again by the admission check; the
    // message is the resolver's own bounded text, never a key or a body.
    throw new BlackboardGenerationError(
      'model_unavailable',
      failureMessage('model_unavailable', error instanceof Error ? error.message : undefined),
      usageSummary(null),
    );
  }

  const system = blackboardSystemPrompt();

  try {
    return await withUsageMeter(async (meter) => {
      // The running total, readable when an attempt fails: `withUsageMeter`
      // only returns on success, so the failure path reads the same snapshot.
      const spent = () => usageSummary(meter.snapshot());
      let feedback: string | undefined;
      let lastDetail: string | undefined;

      for (let attempt = 1; attempt <= BLACKBOARD_MAX_ATTEMPTS; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const forwardAbort = () => controller.abort();
        options.signal?.addEventListener('abort', forwardAbort, { once: true });
        try {
          const result = await callLLM(
            {
              model: model.model,
              system,
              prompt: blackboardUserPrompt(options.requirement, feedback),
              maxOutputTokens: model.modelInfo?.outputWindow,
              maxRetries: 0,
              abortSignal: controller.signal,
            },
            BLACKBOARD_GENERATION_SOURCE,
            undefined,
            model.thinkingConfig,
            { serverManaged: model.serverManaged },
          );

          const svg = extractSvgDocument(result.text);
          if (!svg) {
            lastDetail = undefined;
            feedback = 'the reply contained no <svg>...</svg> document';
            continue;
          }
          const validationError = validateSvgDocument(svg);
          if (validationError) {
            // Bounded validator text (never the document body) goes back to
            // the model; only a summary reaches the stored job error.
            lastDetail = validationError;
            feedback = validationError;
            continue;
          }
          return { svg, usage: spent(), attempts: attempt };
        } catch (error) {
          if (controller.signal.aborted) {
            const timedOut = !options.signal?.aborted;
            throw new BlackboardGenerationError(
              timedOut ? 'llm_timeout' : 'cancelled',
              timedOut
                ? failureMessage('llm_timeout')
                : 'The blackboard generation job was cancelled.',
              spent(),
            );
          }
          // The provider error stays in the server log: it can echo request
          // fragments, and the stored job error must not.
          log.warn(`[blackboard-svg] model call failed (attempt ${attempt}):`, error);
          throw new BlackboardGenerationError('llm_failed', failureMessage('llm_failed'), spent());
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', forwardAbort);
        }
      }

      throw new BlackboardGenerationError(
        'svg_invalid',
        failureMessage('svg_invalid', lastDetail),
        spent(),
      );
    });
  } catch (error) {
    if (error instanceof BlackboardGenerationError) throw error;
    log.warn('[blackboard-svg] generation aborted outside an attempt:', error);
    throw new BlackboardGenerationError(
      'generation_failed',
      'Blackboard generation failed unexpectedly.',
      usageSummary(null),
    );
  }
}
