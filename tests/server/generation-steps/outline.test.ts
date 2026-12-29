import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StepAbortedError } from '@/lib/server/generation/steps/context';
import {
  generateOutlines,
  OutlineGenerationError,
  type OutlineEvent,
  type OutlineInput,
} from '@/lib/server/generation/steps/outline';

import { fakeModel, testLogger } from './helpers';

const mocks = vi.hoisted(() => ({
  streamLLM: vi.fn(),
  capabilities: vi.fn(),
  resolveMediaSlot: vi.fn(),
  providerFetch: vi.fn(),
}));

vi.mock('@/lib/server/provider-fetch', () => ({ providerFetch: mocks.providerFetch }));
vi.mock('@/lib/ai/llm', () => ({ streamLLM: mocks.streamLLM }));
vi.mock('@/lib/server/generation-capabilities', () => ({
  resolveServerGenerationCapabilities: mocks.capabilities,
}));
vi.mock('@/lib/server/model-config/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/model-config/media')>()),
  resolveMediaSlot: mocks.resolveMediaSlot,
}));

const model = fakeModel();

const body: Omit<OutlineInput, 'model'> = {
  requirements: { requirement: 'Teach fractions to ten-year-olds' } as OutlineInput['requirements'],
  pdfText: '',
  pdfImages: [],
  imageMapping: {},
  researchContext: '',
};

const OUTLINE_TEXT = JSON.stringify({
  languageDirective: 'Teach in English.',
  courseTitle: 'Fractions',
  outlines: [
    { id: 'o1', type: 'slide', title: 'Halves', description: 'd', keyPoints: ['a'] },
    { id: 'o2', type: 'quiz', title: 'Check', description: 'd', keyPoints: ['b'] },
  ],
});

/** Each stream call answers the next text in turn (the last one repeats). */
function streams(...texts: string[]) {
  let call = 0;
  mocks.streamLLM.mockImplementation(() => {
    const text = texts[Math.min(call++, texts.length - 1)]!;
    return {
      fullStream: (async function* () {
        // Split the answer so the outlines are parsed incrementally.
        const middle = Math.floor(text.length / 2);
        for (const chunk of [text.slice(0, middle), text.slice(middle)]) {
          if (chunk) yield { type: 'text-delta', text: chunk };
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    };
  });
}

function stepContext(events: OutlineEvent[], signal?: AbortSignal) {
  return {
    log: testLogger(),
    signal,
    emit: (event: OutlineEvent) => events.push(event),
    workspaceId: null,
    resolveVisionImages: async (images: readonly { id: string; src: string }[]) => [...images],
  };
}

describe('outline step', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.streamLLM.mockReset();
    mocks.capabilities.mockReset();
    mocks.resolveMediaSlot.mockReset();
    mocks.resolveMediaSlot.mockRejectedValue(new Error('no video slot in this test'));
    mocks.capabilities.mockResolvedValue({
      webSearch: false,
      imageGeneration: false,
      videoGeneration: false,
      tts: false,
    });
  });

  it('reports the directive, the title and each outline as the model writes them', async () => {
    streams(OUTLINE_TEXT);
    const events: OutlineEvent[] = [];
    const result = await generateOutlines({ ...body, model }, stepContext(events));

    expect(events.map((event) => event.type)).toEqual([
      'languageDirective',
      'courseTitle',
      'outline',
      'outline',
    ]);
    expect(result).toMatchObject({
      languageDirective: 'Teach in English.',
      courseTitle: 'Fractions',
      taskEngineMode: false,
      outlines: [
        { id: 'o1', order: 1, title: 'Halves' },
        { id: 'o2', order: 2, title: 'Check' },
      ],
    });
    expect(mocks.capabilities).toHaveBeenCalledWith(null);
  });

  it('retries an empty answer, reporting each retry, and then fails with the last error', async () => {
    streams('');
    const events: OutlineEvent[] = [];
    await expect(generateOutlines({ ...body, model }, stepContext(events))).rejects.toThrow(
      new OutlineGenerationError('LLM returned empty response'),
    );
    expect(mocks.streamLLM).toHaveBeenCalledTimes(3);
    expect(events).toEqual([
      { type: 'retry', attempt: 1, maxAttempts: 3 },
      { type: 'retry', attempt: 2, maxAttempts: 3 },
    ]);
  });

  it('recovers on a retry after an empty answer', async () => {
    streams('', OUTLINE_TEXT);
    const events: OutlineEvent[] = [];
    const result = await generateOutlines({ ...body, model }, stepContext(events));
    expect(events[0]).toEqual({ type: 'retry', attempt: 1, maxAttempts: 3 });
    expect(result.outlines).toHaveLength(2);
  });

  it('stops without retrying once the caller goes away', async () => {
    const controller = new AbortController();
    controller.abort();
    streams(OUTLINE_TEXT);
    await expect(
      generateOutlines({ ...body, model }, stepContext([], controller.signal)),
    ).rejects.toBeInstanceOf(StepAbortedError);
    expect(mocks.streamLLM).toHaveBeenCalledTimes(1);
  });

  it('keeps media out of the prompt when the caller opts out, whatever the slots offer', async () => {
    mocks.capabilities.mockResolvedValue({
      webSearch: false,
      imageGeneration: true,
      videoGeneration: true,
      tts: false,
    });
    streams(OUTLINE_TEXT);
    await generateOutlines({ ...body, model }, stepContext([]));
    const offered = (mocks.streamLLM.mock.calls[0]![0] as { system: string }).system;

    mocks.streamLLM.mockClear();
    streams(OUTLINE_TEXT);
    await generateOutlines(
      { ...body, model, allowImageGeneration: false, allowVideoGeneration: false },
      stepContext([]),
    );
    const optedOut = (mocks.streamLLM.mock.calls[0]![0] as { system: string }).system;
    expect(optedOut).not.toEqual(offered);
  });
  describe('video aspect ratios', () => {
    const videoOn = {
      webSearch: false,
      imageGeneration: false,
      videoGeneration: true,
      tts: false,
    };
    const slot = (providerId: string, modelId?: string) => ({
      providerId,
      ...(modelId ? { modelId } : {}),
      apiKey: 'k',
      managed: false,
      userEndpoint: false,
      origin: 'configuration' as const,
    });
    /** The ratio list the video instructions offer, from the prompt the model got. */
    async function offeredRatios(input: Partial<OutlineInput> = {}) {
      mocks.streamLLM.mockClear();
      streams(OUTLINE_TEXT);
      const ctx = stepContext([]);
      await generateOutlines({ ...body, model, ...input }, ctx);
      const system = (mocks.streamLLM.mock.calls[0]![0] as { system: string }).system;
      expect(system).not.toContain('{{videoAspectRatios}}');
      const video = system.split('### AI-Generated Video Requests')[1]?.split('\n#')[0];
      return { line: video?.match(/Allowed `aspectRatio` values: \[(.*)\]/)?.[1], ctx, video };
    }

    function mockVeo() {
      mocks.resolveMediaSlot.mockResolvedValue(slot('openrouter-video', 'google/veo-3.1'));
      mocks.providerFetch.mockResolvedValueOnce(
        Response.json({
          data: [{ id: 'google/veo-3.1', supported_aspect_ratios: ['16:9', '9:16'] }],
        }),
      );
    }

    function mediaOutline(mediaGenerations: unknown[]) {
      const answer = JSON.parse(OUTLINE_TEXT);
      answer.outlines[1] = { ...answer.outlines[1], type: 'slide', mediaGenerations };
      return JSON.stringify(answer);
    }

    beforeEach(() => {
      mocks.providerFetch.mockReset();
      mocks.capabilities.mockResolvedValue(videoOn);
    });

    it("offers only the ratios the slot's model accepts", async () => {
      mocks.resolveMediaSlot.mockResolvedValue(slot('kling', 'kling-v2-6'));
      expect((await offeredRatios()).line).toBe('"16:9", "1:1", "9:16"');
      expect(mocks.resolveMediaSlot).toHaveBeenCalledWith('video', { workspaceId: null });
    });

    it('limits the outline to the live video model’s ratios', async () => {
      mockVeo();
      expect((await offeredRatios()).line).toBe('"16:9", "9:16"');
    });

    it('rejects only the unsupported video before streaming or saving the scene', async () => {
      mockVeo();
      streams(
        mediaOutline([
          { type: 'video', elementId: 'gen_vid_1', prompt: 'A pie', aspectRatio: '4:3' },
          { type: 'video', elementId: 'gen_vid_2', prompt: 'Halves', aspectRatio: '9:16' },
          { type: 'image', elementId: 'gen_img_1', prompt: 'Slices', aspectRatio: '4:3' },
        ]),
      );
      const events: OutlineEvent[] = [];
      const result = await generateOutlines({ ...body, model }, stepContext(events));

      expect(mocks.streamLLM).toHaveBeenCalledOnce();
      expect(result.outlines.map((scene) => scene.id)).toEqual(['o1', 'o2']);
      const kept = [
        { type: 'video', prompt: 'Halves', aspectRatio: '9:16' },
        { type: 'image', prompt: 'Slices', aspectRatio: '4:3' },
      ];
      const streamed = events.filter((event) => event.type === 'outline');
      expect(streamed[1]?.data.mediaGenerations).toMatchObject(kept);
      expect(result.outlines[1]?.mediaGenerations).toMatchObject(kept);
    });

    it('applies the outline schema before checking the video model', async () => {
      mockVeo();
      streams(mediaOutline([null, { type: 'video', prompt: 'A pie', aspectRatio: '21:9' }]));
      const result = await generateOutlines({ ...body, model }, stepContext([]));

      // The schema omits unknown ratios and the step supplies the placeholder ID.
      expect(result.outlines[1]?.mediaGenerations).toEqual([
        { type: 'video', prompt: 'A pie', elementId: expect.stringMatching(/^gen_vid_/) },
      ]);
    });

    it.each([
      ['2:1', '', false],
      ['9:16', '"9:16"', true],
    ] as const)(
      'does not suggest landscape for a gateway offering only %s',
      async (ratio, expected, interactiveMode) => {
        mocks.resolveMediaSlot.mockResolvedValue({
          ...slot('openrouter-video', 'custom'),
          baseUrl: 'https://gateway.example/v1',
        });
        mocks.providerFetch.mockResolvedValueOnce(
          Response.json({ data: [{ id: 'custom', supported_aspect_ratios: [ratio] }] }),
        );
        const { line, video } = await offeredRatios({
          requirements: { ...body.requirements, interactiveMode },
        });
        expect(line).toBe(expected);
        expect(video).not.toContain('16:9');
      },
    );

    it('offers all four for a model that accepts them, a slot without a model included', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(slot('seedance', 'doubao-seedance-2-0-fast-260128'));
      expect((await offeredRatios()).line).toBe('"16:9", "4:3", "1:1", "9:16"');
      mocks.resolveMediaSlot.mockResolvedValue(slot('seedance'));
      expect((await offeredRatios()).line).toBe('"16:9", "4:3", "1:1", "9:16"');
      // Grok takes 4:3 too, and offers none of its other ratios to the outline.
      mocks.resolveMediaSlot.mockResolvedValue(slot('grok-video'));
      expect((await offeredRatios()).line).toBe('"16:9", "4:3", "1:1", "9:16"');
    });

    it('offers all four, and still plans the course, when the slot cannot be read', async () => {
      mocks.resolveMediaSlot.mockRejectedValue(new Error('slot lookup failed'));
      const { line, ctx } = await offeredRatios();
      expect(line).toBe('"16:9", "4:3", "1:1", "9:16"');
      expect(ctx.log.warn).toHaveBeenCalled();
    });

    it('fills the ratios into the interactive-mode prompt too', async () => {
      mocks.resolveMediaSlot.mockResolvedValue(slot('kling'));
      const { line } = await offeredRatios({
        requirements: { ...body.requirements, interactiveMode: true },
      });
      expect(line).toBe('"16:9", "1:1", "9:16"');
    });

    it('does not read the slot when video is off', async () => {
      mocks.capabilities.mockResolvedValue({ ...videoOn, videoGeneration: false });
      streams(OUTLINE_TEXT);
      await generateOutlines({ ...body, model }, stepContext([]));
      expect(mocks.resolveMediaSlot).not.toHaveBeenCalled();
    });
  });

  describe('interactive game floor', () => {
    const OUTLINES_WITHOUT_GAME = JSON.stringify({
      languageDirective: 'Teach in English.',
      courseTitle: 'Fractions',
      outlines: [
        {
          id: 'o1',
          type: 'interactive',
          title: 'Halves explorer',
          description: 'd',
          keyPoints: ['a'],
          widgetType: 'simulation',
          widgetOutline: { concept: 'halves' },
        },
        { id: 'o2', type: 'slide', title: 'Close', description: 'd', keyPoints: ['b'] },
      ],
    });

    it('promotes the first interactive widget scene to a game when the model plans no game', async () => {
      streams(OUTLINES_WITHOUT_GAME);
      const events: OutlineEvent[] = [];
      const result = await generateOutlines(
        { ...body, requirements: { ...body.requirements, interactiveMode: true }, model },
        stepContext(events),
      );

      const promoted = result.outlines[0]!;
      expect(promoted.widgetType).toBe('game');
      expect(promoted.widgetOutline).toMatchObject({ concept: 'halves', gameType: 'action' });
      // The slide after it is untouched, and every streamed event still shows
      // the outline as the model wrote it: the promotion corrects the return
      // value, it does not rewrite the history already sent.
      expect(result.outlines[1]!.widgetType).toBeUndefined();
      const streamed = events.filter((event) => event.type === 'outline');
      expect(streamed.length).toBeGreaterThan(0);
      for (const event of streamed) {
        if (event.type !== 'outline') continue;
        expect(event.data.widgetType ?? null).toBe(
          event.data.type === 'interactive' ? 'simulation' : null,
        );
      }
    });

    it('re-promotes a game the model set to quiz and keeps a playable gameType', async () => {
      streams(
        JSON.stringify({
          languageDirective: 'Teach in English.',
          outlines: [
            {
              id: 'o1',
              type: 'interactive',
              title: 'Choice round',
              description: 'd',
              keyPoints: ['a'],
              widgetType: 'game',
              widgetOutline: { gameType: 'quiz', challenge: 'pick one' },
            },
          ],
        }),
      );
      const result = await generateOutlines(
        { ...body, requirements: { ...body.requirements, interactiveMode: true }, model },
        stepContext([]),
      );

      const game = result.outlines[0]!;
      expect(game.widgetType).toBe('game');
      expect(game.widgetOutline).toMatchObject({ challenge: 'pick one', gameType: 'action' });
    });

    it('keeps a game the model planned with a playable gameType', async () => {
      streams(
        JSON.stringify({
          languageDirective: 'Teach in English.',
          outlines: [
            {
              id: 'o1',
              type: 'interactive',
              title: 'Landing challenge',
              description: 'd',
              keyPoints: ['a'],
              widgetType: 'game',
              widgetOutline: { gameType: 'puzzle', challenge: 'sort the steps' },
            },
          ],
        }),
      );
      const result = await generateOutlines(
        { ...body, requirements: { ...body.requirements, interactiveMode: true }, model },
        stepContext([]),
      );

      expect(result.outlines[0]!.widgetOutline).toMatchObject({ gameType: 'puzzle' });
    });

    it('leaves a standard outline without a game alone', async () => {
      streams(OUTLINES_WITHOUT_GAME);
      const result = await generateOutlines({ ...body, model }, stepContext([]));

      expect(result.outlines[0]!.widgetType).toBe('simulation');
      expect(result.outlines[0]!.widgetOutline).not.toHaveProperty('gameType');
    });

    it('promotes the first slide to a game when the course plans no interactive widget scene', async () => {
      streams(
        JSON.stringify({
          languageDirective: 'Teach in English.',
          courseTitle: 'Fractions',
          outlines: [
            { id: 'o1', type: 'slide', title: 'Intro', description: 'd', keyPoints: ['a'] },
            { id: 'o2', type: 'slide', title: 'Close', description: 'd', keyPoints: ['b'] },
          ],
        }),
      );
      const result = await generateOutlines(
        { ...body, requirements: { ...body.requirements, interactiveMode: true }, model },
        stepContext([]),
      );

      const promoted = result.outlines[0]!;
      expect(promoted.widgetType).toBe('game');
      expect(promoted.widgetOutline).toMatchObject({ gameType: 'action' });
      // The second slide is untouched.
      expect(result.outlines[1]!.widgetType).toBeUndefined();
    });
  });
});
