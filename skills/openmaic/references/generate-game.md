# Generate A Single-Knowledge-Point Playable Game

`POST {url}/api/generate-game` generates one playable mini-game for one
knowledge point: a self-contained HTML page with a browser game the learner
plays right away (a quiz, a match-up, a sorting task — whatever the
requirement asks for). It is a lightweight playable answer, not a lesson and
not an animation.

> **Scope boundary.** The game API is not a substitute for a whole classroom,
> and the classroom API is not a lightweight substitute for one playable
> exercise. Game: exactly one knowledge point, one playable page, no
> materials, no multi-scene output. Blackboard: one concept explained as a
> short animated SVG board, no gameplay. Classroom: whole lessons, multiple
> concepts, courseware, outlines, multi-scene output, material uploads — see
> [generate-flow.md](generate-flow.md) and
> [generate-blackboard.md](generate-blackboard.md).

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

Use the game API when the requirement is **one clearly defined knowledge
point the learner should practise by playing**: one concept turned into one
interactive exercise with a win condition, a score or a finished state.

Do not use it when:

- the requirement names 2 or more knowledge points;
- the words 一节课 / 课程 / 课件 / 整章 (lesson / course / courseware / chapter)
  appear;
- the user wants an explanation instead of gameplay (a visual walk-through is
  a blackboard, not a game);
- the user wants slides, an outline, narration order, or several scenes;
- the user wants to upload materials (PDF, Markdown, Office files) as sources.

When unsure, ask one short clarifying question — never start a whole classroom
to answer a one-sentence exercise request.

One-liner examples:

- "做一个勾股定理的练习小游戏" → game.
- "解释勾股定理" → blackboard.
- "做一节勾股定理的课，带练习和测验" → classroom.

## Request Contract

```text
POST {url}/api/generate-game
```

```json
{
  "requirement": "A quick matching game that pairs each quadratic function with its vertex"
}
```

- `requirement` (string, required) — the single knowledge point and the game
  to play. The game language follows the requirement. Missing or empty after
  trimming answers `400`; at most 4000 characters.
- Nothing else is a request field. No `materialIds`, no `language`, no
  request-time `model` / `provider` / API-key overrides: the server's model
  configuration decides, exactly as for classroom and blackboard generation.
  Extra fields are ignored or refused by the server's validation; do not rely
  on them.

The submission answers `202` with the job, in the same shape as the classroom
and blackboard APIs:

```json
{
  "success": true,
  "jobId": "9c1f7b60-2f4e-4a63-8b0d-6d5e2a1c9f11",
  "status": "queued",
  "pollUrl": "http://localhost:3000/api/generate-game/9c1f7b60-2f4e-4a63-8b0d-6d5e2a1c9f11",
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
generated from (missing or empty requirement, a requirement over 4000
characters) or a model the job needs is not configured — surface the server's
error; never try to fix it with request parameters.

Each owner may hold only a limited number of unfinished game jobs at once (2
by default). Beyond that the submission answers `429 ACTIVE_RUN_LIMIT`: wait
for a running job to finish, then submit again. Classroom, blackboard and
game jobs each count against their own limit and do not block one another.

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
5. Do not submit a second game job while this one is queued or running.

The reliability rules in [generate-flow.md](generate-flow.md#reliability-rules)
apply to game jobs the same way.

## Result Fields

On `succeeded`, the final poll carries `result`:

| Field | Meaning |
| --- | --- |
| `result.htmlUrl` | Self-contained playable game HTML page (the deliverable to open in a browser). |

`usage` is the LLM token usage reported by the provider: `inputTokens`,
`outputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `reasoningTokens`,
`totalTokens` (`totalTokens = inputTokens + outputTokens`). All six fields are
always present, in the `202` and with every poll, in every state, and are `0`
until the job has spent tokens (a `failed` job's attempts are counted too, so
a failure can carry non-zero usage). Report the numbers as returned; do not
invent values for fields the response does not contain. These are LLM token
counts from the provider, not billing amounts.

## Downloading The Game

```text
GET {url}/api/generate-game/{jobId}/html
```

The download carries the game as one attachment file, with the same owner
credential used for the polls. The page runs its own inline JavaScript and
does not load anything from the network: the response's Content-Security-Policy
allows inline script and eval and forbids remote sources, so the file works
offline once saved.

- Owner-scoped and available only after the job reached `succeeded`.
- A foreign or unknown job id answers `404`, the same answer as an unknown
  job.
- A job that has not succeeded answers `409`.

## Returning The Result

Give the user the game link as a raw absolute URL on its own line — no bold,
markdown link syntax, code formatting or tables (same rule as the classroom
URL).

If `usage` is present, quoting it is optional; if the user asks about token
cost, report the six fields as returned.

## Failure And Errors

- A `failed` job carries `error` and its `jobId`. Surface both to the user
  verbatim rather than paraphrasing the error away.
- Treat `failed` as terminal and report it; a new attempt is a new
  submission, which needs the user's confirmation.
- `401`/`404` are credential/owner problems, not job problems: fix the bearer
  header or the cookie jar, do not resubmit.
- Model or provider configuration errors point at `openmaic.yml` / `.env.local`
  or the web app's model settings — see
  [provider-keys.md](provider-keys.md#recognizing-configuration-errors).

## Confirmation Requirements

- No second confirmation is needed once the user has clearly asked for the
  game.
- Ask one short clarifying question first when the scope is ambiguous (more
  than one knowledge point, or lesson-sized wording) before submitting
  anything.
