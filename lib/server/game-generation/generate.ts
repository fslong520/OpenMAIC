/**
 * One game job's work: ask the `scene-content:interactive` slot for a whole
 * playable HTML game, extract the document, and feed a validation error back
 * to the model for another attempt.
 *
 * The content itself comes from the generation package's widget generator
 * (`generateWidgetContent`): it selects the packaged `game-content` prompt,
 * runs the JavaScript syntax gate over the reply and post-processes the page
 * before it is returned, so this module only drives the retries, the model
 * resolution and the usage meter.
 *
 * The model, provider and key come from the server's slot configuration only
 * — a request cannot override them (`POST /api/generate-game` accepts
 * `requirement` alone). Every attempt runs under an abort signal with a hard
 * deadline, so a hung provider costs one bounded wait instead of a stuck
 * worker; the job then fails with `llm_timeout`.
 *
 * Token usage is the shared collector's: `callLLM` feeds the meter active on
 * this async context, so wrapping the job in `withUsageMeter` totals exactly
 * what these attempts consumed — including a job that fails after burning
 * tokens (`GameGenerationError.usage`).
 */
import { generateWidgetContent, type SceneOutline } from '@openmaic/generation';

import { createGenerationAiCall } from '@/lib/server/generation/ai-call';
import { createLogger } from '@/lib/logger';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';
import { resolveModel } from '@/lib/server/resolve-model';
import { usageSummary, withUsageMeter } from '@/lib/usage/collector';
import { GAME_MAX_ATTEMPTS, gameLlmTimeoutMs } from './prompt';
import type { TokenUsageSummary } from './usage';

const log = createLogger('GameGeneration');

export type GameUsageSummary = TokenUsageSummary;

/** A failure the job records as `error { code, message }`. Never echoes model output. */
export class GameGenerationError extends Error {
  readonly code: string;
  readonly usage: GameUsageSummary;

  constructor(code: string, message: string, usage: GameUsageSummary = usageSummary(null)) {
    super(message);
    this.name = 'GameGenerationError';
    this.code = code;
    this.usage = usage;
  }
}

export interface GenerateGameResult {
  html: string;
  usage: GameUsageSummary;
  attempts: number;
}

export interface GenerateGameOptions {
  ownerId: string;
  requirement: string;
  /** Cancels the whole job (worker shutdown). */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * The outline the widget generator reads: one interactive game page whose
 * concept is the submitted requirement. `gameType` stays `action` — the
 * packaged prompt treats it as the playable default and the requirement
 * itself names the game to play.
 */
function gameOutline(requirement: string): SceneOutline {
  return {
    id: 'game',
    type: 'interactive',
    widgetType: 'game',
    widgetOutline: { gameType: 'action', concept: requirement },
    title: requirement.slice(0, 200),
    description: requirement,
    keyPoints: [],
    order: 1,
  };
}

/** Bounded, model-facing failure text; the document itself never appears in it. */
function failureMessage(code: string, detail?: string): string {
  switch (code) {
    case 'llm_timeout':
      return 'The model did not answer within the generation deadline.';
    case 'llm_failed':
      return 'The model call failed before a game document was produced.';
    case 'model_unavailable':
      return detail ?? 'No usable model is configured for this workspace.';
    case 'html_missing':
      return 'The model reply contained no HTML document.';
    case 'html_invalid':
      return detail
        ? `The model did not produce a playable game HTML after ${GAME_MAX_ATTEMPTS} attempts (${detail}).`
        : `The model did not produce a playable game HTML after ${GAME_MAX_ATTEMPTS} attempts.`;
    default:
      return detail ?? 'Game generation failed.';
  }
}

export async function generateGameHtml(options: GenerateGameOptions): Promise<GenerateGameResult> {
  const timeoutMs = options.timeoutMs ?? gameLlmTimeoutMs();

  try {
    return await withUsageMeter(async (meter) => {
      // The running total, readable when an attempt fails: `withUsageMeter`
      // collects on the async context, so a thrown error still carries it.
      const spent = (): GameUsageSummary => usageSummary(meter.snapshot());
      let attempt = 0;
      let lastDetail: string | undefined;

      while (attempt < GAME_MAX_ATTEMPTS) {
        if (options.signal?.aborted) throw options.signal.reason as Error;
        attempt += 1;

        // Resolved once outside the loop: a slot that cannot resolve is a
        // configuration problem, not an attempt the model can retry.
        let model;
        try {
          model = await resolveModel({
            stage: 'scene-content:interactive',
            workspaceId: await backgroundWorkspaceId(options.ownerId),
          });
        } catch (error) {
          log.warn('[game] interactive content slot did not resolve:', error);
          throw new GameGenerationError(
            'model_unavailable',
            failureMessage('model_unavailable', error instanceof Error ? error.message : undefined),
            spent(),
          );
        }

        const aiCall = createGenerationAiCall(model, 'scene-content:interactive', {
          abortSignal: options.signal,
        });
        const timeout = new AbortController();
        const forwardAbort = () => timeout.abort(options.signal?.reason);
        options.signal?.addEventListener('abort', forwardAbort, { once: true });
        const timer = setTimeout(
          () => timeout.abort(new Error('game generation attempt timed out')),
          timeoutMs,
        );
        try {
          const content = await generateWidgetContent(
            gameOutline(options.requirement),
            aiCall,
            '',
            { onFailure: (failure) => (lastDetail = failure.code) },
          );
          if (!content?.html) {
            // The generator already logged why; feed the code back for
            // another attempt instead of failing the whole job at once.
            log.warn(
              `[game] widget generator returned no document (attempt ${attempt}, cause: ${lastDetail ?? 'unknown'})`,
            );
            continue;
          }
          return {
            html: content.html,
            usage: spent(),
            attempts: attempt,
          };
        } catch (error) {
          if (options.signal?.aborted && error === options.signal.reason) throw error;
          if (timeout.signal.aborted) {
            throw new GameGenerationError('llm_timeout', failureMessage('llm_timeout'), spent());
          }
          if (error instanceof GameGenerationError) throw error;
          // Model/provider failures stay in the log only: their text can hold
          // fragments, and the stored job error must not.
          log.warn(`[game] model call failed (attempt ${attempt}):`, error);
          throw new GameGenerationError('llm_failed', failureMessage('llm_failed'), spent());
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', forwardAbort);
        }
      }

      throw new GameGenerationError(
        'html_invalid',
        failureMessage('html_invalid', lastDetail),
        spent(),
      );
    });
  } catch (error) {
    if (error instanceof GameGenerationError) throw error;
    log.warn('[game] generation aborted outside an attempt:', error);
    throw new GameGenerationError(
      'generation_failed',
      'Game generation failed unexpectedly.',
      usageSummary(null),
    );
  }
}
