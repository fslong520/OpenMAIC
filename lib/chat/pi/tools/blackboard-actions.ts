/**
 * Classroom blackboard tools (bb_*) for QA turns.
 *
 * Blackboard writes are dispatched as `action` events carrying the bb_*
 * action name plus the request's sceneId; the client routes them to the
 * dedicated blackboard store (never the stage whiteboard ActionEngine).
 * Persistence happens client-side through /api/classroom/blackboard with
 * owner scope. Tools are exposed in QA requests regardless of the stored
 * agent's allowedActions: the blackboard is an independent channel, not a
 * DSL action, so existing agent configs keep working without migration.
 */

import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { nanoid } from 'nanoid';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { StatelessChatRequest } from '@/lib/types/chat';
import type { SendEvent } from '../types';
import {
  isBlackboardAction,
  validateBlackboardParams,
  type BlackboardActionName,
} from '@/lib/blackboard/elements';
import { shouldExposeBlackboard } from '@/lib/blackboard/exposure';

const OptionalNumber = Type.Optional(Type.Number());
const OptionalString = Type.Optional(Type.String());

const BbWriteTextParams = Type.Object(
  {
    content: Type.String(),
    x: Type.Number(),
    y: Type.Number(),
    width: OptionalNumber,
    height: OptionalNumber,
    color: OptionalString,
  },
  { additionalProperties: false },
);

const BbWriteLatexParams = Type.Object(
  {
    latex: Type.String(),
    x: Type.Number(),
    y: Type.Number(),
    width: OptionalNumber,
    height: OptionalNumber,
    color: OptionalString,
  },
  { additionalProperties: false },
);

const BbWriteShapeParams = Type.Object(
  {
    shape: Type.Union([
      Type.Literal('rectangle'),
      Type.Literal('circle'),
      Type.Literal('triangle'),
    ]),
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number(),
    height: Type.Number(),
    fillColor: OptionalString,
  },
  { additionalProperties: false },
);

const BbWriteLineParams = Type.Object(
  {
    startX: Type.Number(),
    startY: Type.Number(),
    endX: Type.Number(),
    endY: Type.Number(),
    color: OptionalString,
    width: OptionalNumber,
    style: Type.Optional(Type.Union([Type.Literal('solid'), Type.Literal('dashed')])),
    points: Type.Optional(
      Type.Union([
        Type.Tuple([Type.Literal(''), Type.Literal('arrow')]),
        Type.Tuple([Type.Literal('arrow'), Type.Literal('')]),
        Type.Tuple([Type.Literal('arrow'), Type.Literal('arrow')]),
        Type.Tuple([Type.Literal(''), Type.Literal('')]),
      ]),
    ),
  },
  { additionalProperties: false },
);

const BbWriteTableParams = Type.Object(
  {
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number(),
    height: Type.Number(),
    data: Type.Array(Type.Array(Type.String(), { minItems: 1 }), { minItems: 1 }),
  },
  { additionalProperties: false },
);

const BbWriteCodeParams = Type.Object(
  {
    language: Type.String(),
    code: Type.String(),
    x: Type.Number(),
    y: Type.Number(),
    width: OptionalNumber,
    height: OptionalNumber,
    fileName: OptionalString,
  },
  { additionalProperties: false },
);

const BbClearParams = Type.Object({}, { additionalProperties: false });

const BbWriteSvgParams = Type.Object(
  {
    svg: Type.String(),
  },
  { additionalProperties: false },
);

const BLACKBOARD_TOOL_SCHEMAS = {
  bb_write_text: BbWriteTextParams,
  bb_write_latex: BbWriteLatexParams,
  bb_write_shape: BbWriteShapeParams,
  bb_write_line: BbWriteLineParams,
  bb_write_table: BbWriteTableParams,
  bb_write_code: BbWriteCodeParams,
  bb_write_svg: BbWriteSvgParams,
  bb_clear: BbClearParams,
} as const;

const BLACKBOARD_TOOL_LABELS: Record<BlackboardActionName, { label: string; description: string }> =
  {
    bb_write_text: {
      label: 'Blackboard text',
      description:
        'Write a short plain-text box on the classroom blackboard (per-scene board, 1000x563 coordinates, keep boxes inside x=40..960, y=40..523). No HTML/markup in content. Short labels and key points only — never paragraphs; for a whole step-by-step demo prefer bb_write_svg. Parameters: { content: string, x: number, y: number, width?: number, height?: number, color?: string (hex) }',
    },
    bb_write_latex: {
      label: 'Blackboard LaTeX',
      description:
        'Write a LaTeX formula on the classroom blackboard (1000x563 coordinates). Use for equations and derivations. Parameters: { latex: string, x: number, y: number, width?: number, height?: number, color?: string }',
    },
    bb_write_shape: {
      label: 'Blackboard shape',
      description:
        'Write a shape (rectangle/circle/triangle) on the classroom blackboard (1000x563 coordinates). Parameters: { shape: "rectangle"|"circle"|"triangle", x: number, y: number, width: number, height: number, fillColor?: string }',
    },
    bb_write_line: {
      label: 'Blackboard line',
      description:
        'Write a line or arrow on the classroom blackboard (1000x563 coordinates). Use for connections, flows and annotations. Parameters: { startX: number, startY: number, endX: number, endY: number, color?: string, width?: number, style?: "solid"|"dashed", points?: ["","arrow"]|[ "arrow",""]|["arrow","arrow"]|["",""] }',
    },
    bb_write_table: {
      label: 'Blackboard table',
      description:
        'Write a table on the classroom blackboard (1000x563 coordinates). Use for structured comparison data. Parameters: { x: number, y: number, width: number, height: number, data: string[][] (first row is the header) }',
    },
    bb_write_code: {
      label: 'Blackboard code',
      description:
        'Write a code block on the classroom blackboard (1000x563 coordinates). Parameters: { language: string, code: string (use \\n for newlines), x: number, y: number, width?: number, height?: number, fileName?: string }',
    },
    bb_write_svg: {
      label: 'Blackboard SVG animation',
      description:
        'Draw the WHOLE classroom blackboard as one animated SVG demo (transparent background, 1000x563, root viewBox="0 0 1000 563"). Preferred for explanations and step-by-step demos: built-in SMIL/CSS animation reveals the content in 3-5 beats over 6-12 seconds and holds the final state. Call it ONCE after bb_clear for a demo — do not stack raw text/shape elements for the same explanation. No scripts, no event handlers (on*=), no external URLs, no <foreignObject>/<iframe>/<image>, no javascript: — hard limit 30000 characters, keep it ≤15000. Parameters: { svg: string }',
    },
    bb_clear: {
      label: 'Clear blackboard',
      description:
        'Clear the classroom blackboard of the current scene. Use only when starting an unrelated topic. Parameters: {}',
    },
  };

export interface BlackboardToolOptions {
  body: StatelessChatRequest;
  agent: AgentConfig;
  messageId: string;
  send: SendEvent;
  abortSignal?: AbortSignal;
  /** Legacy child runtime counts dispatched bb_* actions for the Director. */
  onActionDone?: () => void;
}

/**
 * Build the bb_* tools for one turn. The caller gates exposure on the QA
 * session marker and the explainer role (see shouldExposeBlackboard); this
 * builder itself never consults allowedActions.
 */
export function buildBlackboardTools(opts: BlackboardToolOptions): AgentTool[] {
  if (!shouldExposeBlackboard({ sessionType: opts.body.config.sessionType, agent: opts.agent })) {
    return [];
  }
  const sceneId = opts.body.storeState.currentSceneId;
  const tools: AgentTool[] = [];

  for (const name of Object.keys(BLACKBOARD_TOOL_SCHEMAS) as BlackboardActionName[]) {
    const schema = BLACKBOARD_TOOL_SCHEMAS[name];
    const { label, description } = BLACKBOARD_TOOL_LABELS[name];
    tools.push({
      name,
      label,
      description,
      parameters: schema,
      executionMode: 'sequential',
      execute: async (_toolCallId, params) => {
        const fail = (text: string) => ({
          content: [{ type: 'text' as const, text }],
          details: { skipped: true, actionName: name },
          isError: true,
        });
        if (!sceneId) {
          return fail(
            `Action ${name} skipped: there is no current scene page. Explain in text instead.`,
          );
        }
        const validationError = validateBlackboardParams(name, params);
        if (validationError) {
          // Server-side diagnostic: distinguishes "the model never called
          // the tool" from "the tool rejected it" in real-device logs.
          // The validator messages are bounded and never echo the SVG body.
          console.warn('[blackboard] action rejected', name, validationError);
          return fail(`Action ${name} skipped: ${validationError}`);
        }

        opts.abortSignal?.throwIfAborted();
        const actionParams: Record<string, unknown> = { ...(params as object), sceneId };
        if (name !== 'bb_clear') actionParams.elementId = nanoid();

        const actionId = nanoid();
        console.info('[blackboard] action sent', name);
        await opts.send({
          type: 'action',
          data: {
            actionId,
            actionName: name,
            params: actionParams,
            agentId: opts.agent.id,
            messageId: opts.messageId,
          },
        });
        opts.onActionDone?.();
        return {
          content: [{ type: 'text' as const, text: `Action ${name} was sent to the client.` }],
          details: { actionId, actionName: name, sceneId, params: actionParams },
        };
      },
    });
  }

  return tools;
}

/** Names this module owns; kept for tests and exposure checks. */
export function blackboardToolNames(): BlackboardActionName[] {
  return Object.keys(BLACKBOARD_TOOL_SCHEMAS) as BlackboardActionName[];
}

export { isBlackboardAction };
