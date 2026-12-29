/**
 * `callLLM` source labels and attempt budget of the game content generator.
 *
 * The prompt itself lives in the generation package
 * (`packages/@openmaic/generation/templates/game-content/`, loaded by
 * `generateWidgetContent` through `buildPrompt`): this module only names the
 * label the shared usage collector and the model logs record, and how many
 * times one job may ask before it gives up.
 */

/** `callLLM` source label for these calls (usage rows and logs). */
export const GAME_GENERATION_SOURCE = 'game-content';

/** Attempts per job: the first try plus retries fed a validation error. */
export const GAME_MAX_ATTEMPTS = 3;

/** Default per-attempt deadline; `GAME_LLM_TIMEOUT_MS` overrides it. */
export const DEFAULT_GAME_LLM_TIMEOUT_MS = 180_000;

export function gameLlmTimeoutMs(): number {
  const raw = Number(process.env.GAME_LLM_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_GAME_LLM_TIMEOUT_MS;
}
