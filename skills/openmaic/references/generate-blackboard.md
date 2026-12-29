# Generate A Single-Knowledge-Point Blackboard

`POST {url}/api/generate-blackboard` generates one interactive blackboard for one
knowledge point: a self-contained HTML page with a short animated SVG
explanation (typically 3–5 beats). It is a lightweight visual answer, not a
lesson.

> **Scope boundary.** The blackboard API is not a substitute for a whole
> classroom, and the classroom API is not a lightweight substitute for one
> knowledge point. Blackboard: exactly one concept, no materials, no multi-scene
> output. Classroom: whole lessons, multiple concepts, courseware, outlines,
> multi-scene output, material uploads — see [generate-flow.md](generate-flow.md).

## Preconditions

Same as the classroom flow: the service is healthy at the selected `url`, and
provider configuration lives server-side.

> **Live Demo mode**: send `Authorization: Bearer <access-code>` on every
> request. See [live-demo.md](live-demo.md).
>
> **Self-hosted with `ACCESS_CODE`**: verify once and reuse the same cookie jar
> (`curl -c cookies.txt -b cookies.txt ... /api/access-code/verify`) on the
> submission, every poll and every download — it also carries the owner cookie.
> The cookie lasts 7 days; over plain HTTP (other than localhost) the server
> needs `COOKIE_SECURE=0` or the client never sends it back.

## Which Requests Belong Here

Use the blackboard API when the requirement is **one clearly defined knowledge
point**: a single concept, a single question, or one short visual demonstration
explained from scratch.

Do not use it when:

- the requirement names 2 or more knowledge points;
- the words 一节课 / 课程 / 课件 / 整章 (lesson / course / courseware / chapter)
  appear;
- the user wants slides, quizzes, interactive scenes, narration order, or an
  outline;
- the user wants to upload materials (PDF, Markdown, Office files) as sources.

When unsure, ask one short clarifying question — never start a whole classroom
to answer a one-sentence question — or generate the blackboard and tell the
user it can be upgraded to a full classroom.

One-liner examples:

- "解释勾股定理" → blackboard.
- "做一节勾股定理的课，带练习和测验" → classroom.
- "讲讲光合作用，顺便把七年级下册第三章配齐" → classroom.

## Request Contract

```text
POST {url}/api/generate-blackboard
```

```json
{
  "requirement": "Explain how a zipper closes, as a short animated board"
}
```

- `requirement` (string, required) — the single knowledge point to explain.
  The board language follows the requirement.
- Nothing else is a request field. No `materialIds`, no `language`, no
  request-time `model` / `provider` / API-key overrides: the server's model
  configuration decides, exactly as for classroom generation. Extra fields are
  ignored or refused by the server's validation; do not rely on them.

The submission answers `202` with the job, in the same shape as the classroom
API:

```json
{
  "success": true,
  "jobId": "6f9d2c1e-8a44-4b7f-9c21-2d5e8a0b1c73",
  "status": "queued",
  "pollUrl": "http://localhost:3000/api/generate-blackboard/6f9d2c1e-8a44-4b7f-9c21-2d5e8a0b1c73",
  "pollIntervalMs": 2000,
  "usage": {
    "inputTokens": 0,
    "outputTokens": 0,
    "cacheReadTokens": 0,
    "cacheCreationTokens": 0,
    "reasoningTokens": 0,
    "totalTokens": 0
  }
}
```

Job ids are UUIDs. `pollIntervalMs` is the server's minimum gap between polls
(2 seconds); waiting longer is fine and preferred. `usage` is already in the
`202` and comes back with every poll, in every state.

Treat the `202` as job submission only. Expect `400` when the body cannot be
generated from (empty requirement, refused fields) or a model the job needs is
not configured — surface the server's error; never try to fix it with
request parameters.

## Keep One Owner Across Requests

The same owner rules as the classroom API apply, without exception:

- Live Demo: the same bearer access code on submission, polls and downloads.
- Self-hosted: one cookie jar on every request (fixed owner hosts resolve the
  owner from your credential automatically).
- Polls and downloads made as a different owner get `404`, the same answer as
  an unknown job.

## Polling Loop

1. Save `jobId`, `pollUrl`, `pollIntervalMs`.
2. Poll `GET {pollUrl}` with the same owner credential; treat `queued` and
   `running` as in progress; stop at `succeeded` or `failed` (`done: true`).
3. Prefer about 60 seconds between polls even if `pollIntervalMs` is shorter,
   and cap active polling in one agent turn to about 10 minutes — then report
   the `jobId` and `pollUrl` so a later turn can continue without resubmitting.
4. A transient network error or `5xx` on a poll: wait about 60 seconds and
   retry the same `pollUrl`. A `404` is terminal — check the credential, then
   stop and report the `jobId`; do not resubmit without the user's
   confirmation.
5. Do not submit a second job while this one is queued or running.

The reliability rules in [generate-flow.md](generate-flow.md#reliability-rules)
apply to blackboard jobs the same way.

## Result Fields

On `succeeded`, the final poll carries `result`:

| Field | Meaning |
| --- | --- |
| `result.htmlUrl` | Self-contained interactive blackboard HTML page (the deliverable to open in a browser). |
| `result.svgUrl` | The animation as a downloadable SVG file. |
| `result.width`, `result.height` | Board canvas size in pixels (`1000` × `563`, the same coordinate system as the classroom whiteboard). |
| `usage` | LLM token usage reported by the provider: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `reasoningTokens`, `totalTokens` (`totalTokens = inputTokens + outputTokens`). Returned with the `202` and with every poll, in every state. |

Notes:

- `usage` never goes missing: all six fields are always present, and are `0`
  until the job has spent tokens (a `failed` job's attempts are counted too, so
  a failure can carry non-zero usage). Report the numbers as returned; do not
  invent values for fields the response does not contain.
- `htmlUrl` and `svgUrl` are owner-scoped: download them with the same bearer
  or cookie used for the polls. A `404` on download means a different owner.
- These are LLM token counts from the provider, not billing amounts.

## Returning The Result

Give the user the HTML link as a raw absolute URL on its own line — no bold,
markdown link syntax, code formatting or tables (same rule as the classroom
URL). Offer the SVG URL separately when the user wants a file.

If `usage` is present, quoting it is optional; if the user asks about token
cost, report the six fields as returned.

## Failure And Errors

- A `failed` job carries `error` and its `jobId`. Surface both to the user
  verbatim rather than paraphrasing the error away.
- No step-retry endpoint is documented for blackboard jobs: treat `failed` as
  terminal and report it; a new attempt is a new submission, which needs the
  user's confirmation. (If the implementation later exposes a retry endpoint,
  the code is the source of truth.)
- `401`/`404` are credential/owner problems, not job problems: fix the bearer
  header or the cookie jar, do not resubmit.
- Model or provider configuration errors point at `openmaic.yml` / `.env.local`
  or the web app's model settings — see
  [provider-keys.md](provider-keys.md#recognizing-configuration-errors).

## Confirmation Requirements

- No second confirmation is needed once the user has clearly asked for the
  blackboard.
- Ask one short clarifying question first when the scope is ambiguous (more
  than one knowledge point, or lesson-sized wording) before submitting
  anything.
