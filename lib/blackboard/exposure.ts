/**
 * Blackboard (bb_*) exposure gate.
 *
 * The tools are independent of the stored agent's allowedActions, but they
 * are still QA-only and explainer-only: a QA session spoken by the teacher
 * (or by an assistant when no teacher exists — the same explainer rule the
 * native child runtime uses) may draw on the blackboard; discussions,
 * lectures, students and unmarked sessions never see the tools, so the
 * blackboard prompt obligations cannot leak into those turns.
 */

import type { AgentConfig } from '@/lib/orchestration/registry/types';

export interface BlackboardExposureInput {
  /** body.config.sessionType — only an explicit 'qa' counts. */
  sessionType?: string;
  agent: AgentConfig;
  /** All agents of the request; needed to spot a missing teacher. */
  agentConfigs?: readonly AgentConfig[];
}

export function shouldExposeBlackboard(input: BlackboardExposureInput): boolean {
  if (input.sessionType !== 'qa') return false;
  if (input.agent.role === 'teacher') return true;
  if (input.agent.role === 'assistant') {
    const hasTeacher = (input.agentConfigs ?? []).some((candidate) => candidate.role === 'teacher');
    if (!hasTeacher) return true;
  }
  return false;
}
