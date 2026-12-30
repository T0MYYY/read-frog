// @vitest-environment jsdom

import type { SubtitlesScheduler } from "../subtitles-scheduler"
import type { SubtitlesFetcher } from "@/utils/subtitles/fetchers/types"
import { DEFAULT_PROVIDER_CONFIG } from "@read-frog/providers"
import { afterEach, expect, it, vi } from "vitest"
import { getObjectWithoutAPIKeys } from "@/utils/config/api"
import { migrateConfigWithRepairs } from "@/utils/config/migration"
import { CONFIG_SCHEMA_VERSION, DEFAULT_CONFIG } from "@/utils/constants/config"
import * as port from "@/utils/content-script/background-stream-client"
import * as glossary from "@/utils/glossary/active-matcher"
import * as message from "@/utils/message"
import { instructionBlockText } from "@/utils/prompts/instructions"
import * as rf from "@/utils/subtitles/processor/translator"
import { AdapterLifecycle } from "../adapter/adapter-context"
import { SubtitlesSession } from "../adapter/subtitles-session"
import { JointPipeline } from "../joint-pipeline"
import { SegmentationPipeline } from "../segmentation-pipeline"

const setupProvider = { ...DEFAULT_PROVIDER_CONFIG.deepseek, apiKey: "fixture-only", enabled: true }
const snapshot = (segments: unknown[], terms: unknown[] = []) => ({
  output: JSON.stringify({ segments, terms }),
  thinking: { status: "complete" as const, text: "" },
})
function setup(n = 150) {
  const track = Array.from({ length: n }, (_, i) => ({
    start: i * 1000,
    end: (i + 1) * 1000,
    text: "word" + i,
  }))
  const video = document.createElement("video")
  const commit = vi.fn<(...args: unknown[]) => void>()
  const pipeline = new JointPipeline(
    {
      rawFragments: track,
      getVideoElement: () => video,
      getSourceLanguage: () => "en",
      onChunkSegmented: commit,
    },
    setupProvider,
  )
  return { track, video, commit, pipeline }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each(
  [CONFIG_SCHEMA_VERSION - 1, CONFIG_SCHEMA_VERSION].flatMap((schemaVersion) =>
    (["deepseek", "anthropic"] as const).map((name) => ({ schemaVersion, name })),
  ),
)(
  "imports a v$schemaVersion RF export and runs the selected $name model once",
  async ({ schemaVersion, name }) => {
    const provider = { ...DEFAULT_PROVIDER_CONFIG[name], apiKey: "fixture-only", enabled: true }
    const config = {
      ...DEFAULT_CONFIG,
      language: { ...DEFAULT_CONFIG.language, targetCode: "zh-Hans" },
      providersConfig: [
        ...DEFAULT_CONFIG.providersConfig.filter((p) => p.id !== provider.id),
        provider,
      ],
      videoSubtitles: {
        ...DEFAULT_CONFIG.videoSubtitles,
        providerId: provider.id,
        aiSegmentation: true,
      },
    }
    const file = JSON.parse(JSON.stringify({ config, schemaVersion }))
    const { config: restored } = await migrateConfigWithRepairs(file.config, file.schemaVersion)
    const stripped = await migrateConfigWithRepairs(
      getObjectWithoutAPIKeys(file.config),
      file.schemaVersion,
    )
    expect(stripped.config.providersConfig.find((p) => p.id === provider.id)).not.toHaveProperty(
      "apiKey",
      provider.apiKey,
    )
    expect(restored.videoSubtitles.providerId).toBe(provider.id)
    const { track, video } = setup(2)
    const log = vi.spyOn(console, "info")
    const scheduler = {
      getVideoElement: () => video,
      getState: () => "idle",
      supplementSubtitles: vi.fn<(...args: unknown[]) => void>(),
      reconcileTranslatedCuesAfterRecut: vi.fn<(...args: unknown[]) => void>(),
      setState: vi.fn<(...args: unknown[]) => void>(),
    }
    const session = new SubtitlesSession({
      config: {
        platform: "youtube",
        selectors: { video: "video", playerContainer: ".player" },
        events: {},
      },
      lifecycle: new AdapterLifecycle(),
      getScheduler: () => scheduler as unknown as SubtitlesScheduler,
      getFetcher: () => ({ getSourceLanguage: () => "en" }) as SubtitlesFetcher,
      sourceCache: { sourceProcessedSubtitles: track },
    })
    const stream = vi
      .spyOn(port, "streamBackgroundText")
      .mockResolvedValue(snapshot([{ source: "word0 word1", translation: "译文" }]))
    const regular = vi.spyOn(rf, "translateSubtitles").mockResolvedValue([])
    const summary = vi.spyOn(rf, "fetchSubtitlesSummary").mockResolvedValue(null)
    session.sessionSubtitles = track
    try {
      await session.processTranslatedSubtitles(restored)
      expect(session.segmentationPipeline).toBeInstanceOf(JointPipeline)
      await vi.waitFor(() =>
        expect(scheduler.supplementSubtitles).toHaveBeenCalledWith([
          { start: 0, end: 2000, text: "word0 word1", translation: "译文" },
        ]),
      )
      session.translationCoordinator!.requestTick()
      expect(stream).toHaveBeenCalledTimes(1)
      expect(stream.mock.calls[0]![0]).toMatchObject({
        providerKind: "local",
        jointSubtitles: "json",
        providerId: provider.id,
        providerConfig: { apiKey: provider.apiKey, model: provider.model },
        maxOutputTokens: name === "anthropic" ? 8192 : 3072,
      })
      expect(log).toHaveBeenCalledWith("[Subtitles] START")
      expect(log).toHaveBeenCalledWith(
        "[Subtitles] APPLIED 0-2s retry=false reason=complete units=2 parts=1 cues=1",
      )
      expect(regular).not.toHaveBeenCalled()
      expect(summary).not.toHaveBeenCalled()
    } finally {
      session.clearRuntimeSession()
    }
  },
)

it("keeps the uncommitted tail, memory and rate-scaled lookahead", async () => {
  const { pipeline, video } = setup()
  const stream = vi.spyOn(port, "streamBackgroundText").mockImplementation(async ({ prompt }) => {
    const { source } = JSON.parse(prompt!)
    return snapshot(
      source.split(/\s+/).map((s: string) => ({ source: s, translation: "译文" })),
      [{ source: "word0", target: "译文" }],
    )
  })
  pipeline.start()
  await vi.waitFor(() => expect(pipeline.processedFragments).toHaveLength(67))
  expect(stream).toHaveBeenCalledTimes(1)
  video.playbackRate = 2
  video.currentTime = 8
  pipeline.restart()
  await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))
  const next = JSON.parse(stream.mock.calls[1]![0].prompt!)
  expect(next.source.split(/\s+/)[0]).toBe("word67")
  expect(next.history).toContain("word66")
  expect(next.terms).toEqual({})
  pipeline.stop()
})

it("aborts an old window on seek, ignores late results and avoids translating a completed island twice", async () => {
  const { pipeline, video, commit } = setup(190)
  const pending = Promise.withResolvers<ReturnType<typeof snapshot>>()
  const stream = vi
    .spyOn(port, "streamBackgroundText")
    .mockReturnValueOnce(pending.promise)
    .mockImplementation(async ({ prompt }) =>
      snapshot(
        JSON.parse(prompt!)
          .source.split(/\s+/)
          .map((s: string) => ({ source: s, translation: "译文" })),
      ),
    )
  pipeline.start()
  await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1))
  pipeline.cancelPending()
  expect(stream.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  video.currentTime = 139
  pipeline.restart()
  await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
  pending.resolve(snapshot([{ source: "word0", translation: "过期" }]))
  video.currentTime = 0
  pipeline.restart()
  await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(2))
  video.currentTime = 57
  pipeline.restart()
  await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(3))
  expect(pipeline.processedFragments.map((c) => c.start)).toEqual(
    Array.from({ length: 190 }, (_, i) => i * 1000),
  )
  expect(pipeline.processedFragments.some((c) => c.translation === "过期")).toBe(false)
  pipeline.stop()
})

it("passes a malformed window back to RF without accepting invented text", async () => {
  const { pipeline, commit } = setup(4)
  const log = vi.spyOn(console, "info")
  const stream = vi
    .spyOn(port, "streamBackgroundText")
    .mockResolvedValue(snapshot([{ source: "bad", translation: "wrong" }]))
  pipeline.start()
  await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
  expect(stream).toHaveBeenCalledTimes(2)
  expect(pipeline.processedFragments[0]?.text).toBe("word0 word1 word2 word3")
  expect(pipeline.processedFragments[0]?.translation).toBeUndefined()
  expect(log).toHaveBeenCalledWith(
    "[Subtitles] FALLBACK 0-4s retry=true reason=mismatch units=4 parts=0 cues=1",
  )
  pipeline.stop()
})

it("cancels the old provider on config changes and uses the new selection", async () => {
  const { pipeline } = setup(3)
  const stream = vi
    .spyOn(port, "streamBackgroundText")
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValue(snapshot([{ source: "word0 word1 word2", translation: "新的译文" }]))
  pipeline.start()
  await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1))
  const other = { ...setupProvider, id: "second-provider" }
  pipeline.applyConfig({
    ...DEFAULT_CONFIG,
    providersConfig: [other],
    videoSubtitles: {
      ...DEFAULT_CONFIG.videoSubtitles,
      providerId: other.id,
      aiSegmentation: true,
    },
  })
  await vi.waitFor(() => expect(pipeline.processedFragments[0]?.translation).toBe("新的译文"))
  expect(stream.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  expect(stream.mock.calls[1]![0].providerId).toBe(other.id)
  pipeline.stop()
})

it("retries a transport timeout without requiring structured output", async () => {
  const { pipeline } = setup(2)
  const stream = vi
    .spyOn(port, "streamBackgroundText")
    .mockRejectedValueOnce(new DOMException("Stream timed out", "AbortError"))
    .mockResolvedValue(snapshot([{ source: "word0 word1", translation: "重试成功" }]))
  pipeline.start()
  await vi.waitFor(() => expect(pipeline.processedFragments[0]?.translation).toBe("重试成功"))
  expect(
    stream.mock.calls.map(
      ([payload]) => payload.providerKind === "local" && payload.jointSubtitles,
    ),
  ).toEqual(["json", "text"])
  pipeline.stop()
})

it("reports a timing merge separately from fallback and keeps payloads out of diagnostics", async () => {
  const { pipeline } = setup(1)
  const log = vi.spyOn(console, "info")
  vi.spyOn(port, "streamBackgroundText")
    .mockRejectedValueOnce(new Error("fixture-only"))
    .mockResolvedValue(
      snapshot([
        { source: "word", translation: "单词" },
        { source: "0", translation: "零" },
      ]),
    )
  pipeline.start()
  await vi.waitFor(() => expect(pipeline.processedFragments[0]?.translation).toBe("单词零"))
  expect(log).toHaveBeenCalledWith(
    "[Subtitles] APPLIED 0-1s retry=true reason=complete units=1 parts=2 cues=1",
  )
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/word|单词|fixture-only|FALLBACK/)
  pipeline.stop()
})

it("keeps a single set of cues and requests across playback rates", async () => {
  const first = setup(4)
  const fast = setup(4)
  const stream = vi.spyOn(port, "streamBackgroundText").mockResolvedValue(
    snapshot([
      { source: "word0 word1", translation: "这段接着" },
      { source: "word2 word3", translation: "下一段。" },
    ]),
  )
  try {
    fast.video.playbackRate = 2
    first.pipeline.start()
    fast.pipeline.start()
    await vi.waitFor(() => {
      expect(first.commit).toHaveBeenCalledTimes(1)
      expect(fast.commit).toHaveBeenCalledTimes(1)
    })
    expect(stream.mock.calls[0]![0]).toEqual(stream.mock.calls[1]![0])
    const expected = [
      { start: 0, end: 2000, text: "word0 word1", translation: "这段接着" },
      { start: 2000, end: 4000, text: "word2 word3", translation: "下一段。" },
    ]
    for (const rate of [1.5, 2, 1]) {
      first.video.playbackRate = rate
      first.video.dispatchEvent(new Event("ratechange"))
      first.pipeline.restart()
      expect(first.pipeline.processedFragments).toEqual(expected)
      expect(fast.pipeline.processedFragments).toEqual(expected)
    }
    expect(stream).toHaveBeenCalledTimes(2)
  } finally {
    first.pipeline.stop()
    fast.pipeline.stop()
  }
})

/** The translation cache, as the background keeps it. */
function mockCache() {
  const rows = new Map<string, string>()
  vi.spyOn(message, "sendMessage").mockImplementation(async (type: string, data: any) => {
    if (type === "getCachedTranslation") return rows.get(data.hash) ?? null
    if (type === "cacheTranslation") rows.set(data.hash, data.translation)
    return undefined
  })
  return rows
}

it("retries a shorter window when the first segment swallows the whole one", async () => {
  const { pipeline } = setup(90)
  const giant = Array.from({ length: 60 }, (_, i) => "word" + i).join(" ")
  const stream = vi
    .spyOn(port, "streamBackgroundText")
    .mockResolvedValueOnce(snapshot([{ source: giant, translation: "一整段" }]))
    .mockResolvedValue(snapshot([{ source: "word0 word1", translation: "重试成功" }]))
  pipeline.start()
  await vi.waitFor(() => expect(pipeline.processedFragments[0]?.translation).toBe("重试成功"))
  expect(JSON.parse(stream.mock.calls[1]![0].prompt!).source.split(/\s+/)).toHaveLength(30)
  expect(pipeline.processedFragments.some((c) => c.translation === "一整段")).toBe(false)
  pipeline.stop()
})

it("serves a rewatched window from the cache without asking the model", async () => {
  const rows = mockCache()
  const stream = vi
    .spyOn(port, "streamBackgroundText")
    .mockResolvedValue(snapshot([{ source: "word0 word1", translation: "译文" }]))
  const first = setup(2)
  first.pipeline.start()
  await vi.waitFor(() => expect(first.pipeline.processedFragments).toHaveLength(1))
  await vi.waitFor(() => expect(rows.size).toBe(1))
  first.pipeline.stop()
  const again = setup(2)
  again.pipeline.start()
  await vi.waitFor(() =>
    expect(again.pipeline.processedFragments).toEqual(first.pipeline.processedFragments),
  )
  expect(stream).toHaveBeenCalledTimes(1)
  again.pipeline.stop()
})

it("does not cache a reply it could not use", async () => {
  const rows = mockCache()
  const { pipeline, commit } = setup(4)
  vi.spyOn(port, "streamBackgroundText").mockResolvedValue(
    snapshot([{ source: "bad", translation: "wrong" }]),
  )
  pipeline.start()
  await vi.waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
  expect(rows.size).toBe(0)
  pipeline.stop()
})

it("still translates when the cache cannot be reached", async () => {
  vi.spyOn(message, "sendMessage").mockRejectedValue(new Error("no background"))
  vi.spyOn(port, "streamBackgroundText").mockResolvedValue(
    snapshot([{ source: "word0 word1", translation: "译文" }]),
  )
  const { pipeline } = setup(2)
  pipeline.start()
  await vi.waitFor(() => expect(pipeline.processedFragments[0]?.translation).toBe("译文"))
  pipeline.stop()
})

it("sends the reader's glossary as rules, ahead of what the model picked up itself", async () => {
  const user = { matchKey: "word1", source: "Word1", target: "用户译法", keepOriginal: false }
  const resolve = vi
    .spyOn(glossary, "resolveGlossaryTerms")
    .mockResolvedValue({ terms: [user], revision: 1 })
  const { pipeline, video } = setup(150)
  const stream = vi.spyOn(port, "streamBackgroundText").mockImplementation(async ({ prompt }) =>
    snapshot(
      JSON.parse(prompt!)
        .source.split(/\s+/)
        .map((s: string) => ({ source: s, translation: "模型译法" })),
      [
        { source: "word1", target: "模型译法" },
        { source: "word70", target: "模型译法" },
      ],
    ),
  )
  pipeline.start()
  await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1))
  const [rules, terms] = stream.mock.calls[0]![0].instructions as any[]
  expect(typeof rules).toBe("string")
  expect(terms.cache).toBe(false)
  expect(instructionBlockText(terms)).toContain("Word1 => 用户译法")
  expect(resolve).toHaveBeenCalledWith(
    expect.stringContaining("word1"),
    expect.any(Boolean),
    "zh-Hans",
  )
  // The model's own wording for the reader's term is not sent alongside it.
  resolve.mockResolvedValue({ terms: [{ ...user, source: "Word70" }], revision: 1 })
  await vi.waitFor(() => expect(pipeline.processedFragments).toHaveLength(67))
  video.currentTime = 40
  pipeline.restart()
  await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))
  expect(JSON.parse(stream.mock.calls[1]![0].prompt!).terms).toEqual({})
  pipeline.stop()
})

it("leaves other sites to the pipeline that was there before", async () => {
  const provider = { ...DEFAULT_PROVIDER_CONFIG.deepseek, apiKey: "fixture-only", enabled: true }
  const config = {
    ...DEFAULT_CONFIG,
    language: { ...DEFAULT_CONFIG.language, targetCode: "zh-Hans" as const },
    providersConfig: [
      ...DEFAULT_CONFIG.providersConfig.filter((p) => p.id !== provider.id),
      provider,
    ],
    videoSubtitles: {
      ...DEFAULT_CONFIG.videoSubtitles,
      providerId: provider.id,
      aiSegmentation: true,
    },
  }
  const { track, video } = setup(2)
  video.currentTime = 1000
  vi.spyOn(rf, "fetchSubtitlesSummary").mockResolvedValue(null)
  const session = new SubtitlesSession({
    config: {
      platform: "bilibili",
      selectors: { video: "video", playerContainer: ".player" },
      events: {},
    },
    lifecycle: new AdapterLifecycle(),
    getScheduler: () =>
      ({
        getVideoElement: () => video,
        getState: () => "idle",
        supplementSubtitles: vi.fn<(...args: unknown[]) => void>(),
        reconcileTranslatedCuesAfterRecut: vi.fn<(...args: unknown[]) => void>(),
        setState: vi.fn<(...args: unknown[]) => void>(),
      }) as unknown as SubtitlesScheduler,
    getFetcher: () => ({ getSourceLanguage: () => "en" }) as SubtitlesFetcher,
    sourceCache: { sourceProcessedSubtitles: track },
  })
  session.sessionSubtitles = track
  try {
    await session.processTranslatedSubtitles(config)
    expect(session.segmentationPipeline).toBeInstanceOf(SegmentationPipeline)
  } finally {
    session.clearRuntimeSession()
  }
})
