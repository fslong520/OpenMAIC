/**
 * Blackboard (bb_*) exposure gate.
 *
 * The tools are independent of the stored agent's allowedActions, but they
 * are still QA-only and explainer-only: in an explicit QA session both the
 * teacher and the assistant may draw on the blackboard — real classrooms
 * often answer through the assistant even when a teacher agent exists, so
 * presence of a teacher must not gate the assistant off. Students,
 * discussions, lectures and unmarked sessions never see the tools, so the
 * blackboard prompt obligations cannot leak into those turns.
 */

import type { AgentConfig } from '@/lib/orchestration/registry/types';

export interface BlackboardExposureInput {
  /** body.config.sessionType — only an explicit 'qa' counts. */
  sessionType?: string;
  agent: AgentConfig;
}

export function shouldExposeBlackboard(input: BlackboardExposureInput): boolean {
  if (input.sessionType !== 'qa') return false;
  return input.agent.role === 'teacher' || input.agent.role === 'assistant';
}
