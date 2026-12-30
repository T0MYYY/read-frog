import type { ChunkSegmentedHandler } from "./segmentation-pipeline"
import type { Config } from "@/types/config/config"
import type { Request, Batch } from "@/utils/subtitles/joint/pipeline"
import type { SubtitlesFragment } from "@/utils/subtitles/types"
import { LANGUAGE_ENGLISH_NAMES } from "@read-frog/definitions"
import { isLLMProviderConfig, type LLMProviderConfig } from "@read-frog/providers"
import { dequal } from "dequal"
import { classifyFailureReason } from "@/utils/analytics-failure-reason"
import { classifyProviderConfig } from "@/utils/analytics-provider"
import { TRANSLATE_LOOK_AHEAD_MS } from "@/utils/constants/subtitles"
import { streamBackgroundText } from "@/utils/content-script/background-stream-client"
import { resolveLanguageCodeFromLocale } from "@/utils/content/page-language"
import { resolveGlossaryTerms } from "@/utils/glossary/active-matcher"
import { trackGlossaryUsed } from "@/utils/glossary/analytics"
import { renderGlossaryPromptBlock } from "@/utils/glossary/prompt"
import { Sha256Hex } from "@/utils/hash"
import { sendMessage } from "@/utils/message"
import { getProviderCacheIdentity } from "@/utils/providers/provider-ref"
import { normalize, translate } from "@/utils/subtitles/joint/pipeline"
import template from "@/utils/subtitles/joint/prompt.json"
import { effectiveLookAheadMs } from "@/utils/subtitles/lookahead"
import { optimizeSubtitles } from "@/utils/subtitles/processor/optimizer"
import { getWordSeparator } from "@/utils/subtitles/utils"
import { adPlayingAtom, subtitlesStore } from "./atoms"

type Options = {
  rawFragments: SubtitlesFragment[]
  getVideoElement: () => HTMLVideoElement | null
  getSourceLanguage: () => string
  onChunkSegmented: ChunkSegmentedHandler
  glossaryEnabled?: boolean
}

const TARGET_LANGUAGE = "zh-Hans"

type Run = {
  offset: number
  cursor: number
  controller: AbortController
  iterator: AsyncGenerator<Batch>
}

function parseReply(output: string): unknown {
  return JSON.parse(
    output
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, ""),
  )
}

function timedTrack(raw: SubtitlesFragment[], separator: string) {
  const track: SubtitlesFragment[] = []
  for (const { start, end, text } of [...raw].sort((a, b) => a.start - b.start)) {
    if (!text.trim() || !Number.isFinite(start) || !Number.isFinite(end)) continue
    const prev = track.at(-1)
    if (prev?.start === start) {
      prev.text += separator + text.trim()
      prev.end = Math.max(prev.end, end)
    } else {
      track.push({ text: text.trim(), start, end })
    }
  }
  for (const [i, fragment] of track.entries()) {
    const next = track[i + 1]
    if (fragment.end <= fragment.start) fragment.end = fragment.start + 300
    if (next) fragment.end = Math.min(fragment.end, next.start)
  }
  return track
}

export class JointPipeline {
  processedFragments: SubtitlesFragment[] = []
  private track: SubtitlesFragment[]
  private separator: string
  private instructions: string
  private done = new Set<number>()
  private run?: Run
  private pending?: Run
  private active = false
  private glossaryEnabled: boolean
  /** The latest reply from the model, until its window shows that it can be used. */
  private uncached?: { hash: string; translation: string }

  constructor(
    private options: Options,
    private provider: LLMProviderConfig | undefined,
  ) {
    this.glossaryEnabled = options.glossaryEnabled ?? false
    const language = options.getSourceLanguage()
    const code = resolveLanguageCodeFromLocale(language)
    this.instructions = template.system.replaceAll(
      "English",
      code ? LANGUAGE_ENGLISH_NAMES[code] : "source-language",
    )
    this.separator = getWordSeparator(language)
    this.track = timedTrack(options.rawFragments, this.separator)
  }

  get isRunning() {
    return !!this.pending
  }
  hasUnprocessedChunks() {
    return this.done.size < this.track.length
  }
  start() {
    this.active = true
    this.restart()
  }
  stop() {
    this.active = false
    this.cancelPending()
  }
  cancelPending() {
    this.run?.controller.abort()
    this.run = undefined
    this.pending = undefined
  }

  applyConfig(config: Config) {
    this.glossaryEnabled = config.glossary.enabled
    const selected = config.providersConfig.find((p) => p.id === config.videoSubtitles.providerId)
    const provider =
      selected?.enabled &&
      config.videoSubtitles.aiSegmentation &&
      config.language.targetCode === TARGET_LANGUAGE &&
      isLLMProviderConfig(selected)
        ? selected
        : undefined
    if (dequal(provider, this.provider)) return
    this.cancelPending()
    this.provider = provider
    this.restart()
  }

  private generate = async ({ input, signal, retry }: Request) => {
    const provider = this.provider
    if (!provider) {
      if (!retry) console.info("[Subtitles] BYPASS settings-changed")
      return null
    }
    const { terms } = await resolveGlossaryTerms(
      input.source,
      this.glossaryEnabled,
      TARGET_LANGUAGE,
    )
    trackGlossaryUsed("videoSubtitles", terms, TARGET_LANGUAGE, classifyProviderConfig(provider))
    // The reader's wording for a term wins over what the model picked up earlier in the video.
    const own = new Set(terms.map((term) => normalize(term.source)))
    const learned = Object.entries(input.terms).filter(([source]) => !own.has(source))
    const prompt = JSON.stringify({ ...input, terms: Object.fromEntries(learned) })
    const glossary = renderGlossaryPromptBlock(terms)
    const hash = Sha256Hex(
      "jointSubtitles",
      this.instructions,
      glossary ?? "",
      prompt,
      getProviderCacheIdentity({ kind: "local", config: provider }),
    )
    const cached = await sendMessage("getCachedTranslation", { hash }).catch(() => null)
    // A window left by a seek must not touch the reply of the one that replaced it.
    signal?.throwIfAborted()
    this.uncached = undefined
    if (cached) return parseReply(cached)
    if (retry) console.info("[Subtitles] RETRY no-usable-prefix")
    const timeout = AbortSignal.timeout(60000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const { output } = await streamBackgroundText(
        {
          providerKind: "local",
          jointSubtitles: retry ? "text" : "json",
          maxOutputTokens: provider.provider === "anthropic" ? 8192 : 3072,
          providerId: provider.id,
          providerConfig: provider,
          instructions: glossary
            ? [this.instructions, { text: glossary, cache: false }]
            : [this.instructions],
          prompt,
        },
        { signal: requestSignal },
      )
      signal?.throwIfAborted()
      const reply = parseReply(output)
      this.uncached = { hash, translation: output }
      return reply
    } catch (error) {
      if (!signal?.aborted) {
        const reason = timeout.aborted
          ? "timeout"
          : error instanceof SyntaxError
            ? "invalid-json"
            : classifyFailureReason(error)
        console.info(`[Subtitles] ERROR ${reason}`)
      }
      throw error
    }
  }

  private begin(offset: number): Run {
    let end = offset + 1
    while (end < this.track.length && !this.done.has(end)) end++
    const units = this.track
      .slice(offset, end)
      .map(({ start, text }) => ({ start, text, spaceBefore: !!this.separator }))
    const controller = new AbortController()
    return {
      offset,
      cursor: offset,
      controller,
      iterator: translate(units, this.generate, controller.signal),
    }
  }

  restart() {
    if (!this.active || this.pending || subtitlesStore.get(adPlayingAtom)) return
    const video = this.options.getVideoElement()
    if (!video) return
    const now = video.currentTime * 1000
    const idx = this.track.findIndex((f, i) => f.end > now - 10000 && !this.done.has(i))
    if (
      idx < 0 ||
      this.track[idx]!.start >
        now + effectiveLookAheadMs(TRANSLATE_LOOK_AHEAD_MS, video.playbackRate)
    )
      return
    // After a seek only run up to the next already translated island.
    if (this.run?.cursor !== idx) {
      this.cancelPending()
      this.run = this.begin(idx)
    }
    this.pending = this.run
    void this.advance(this.run)
  }

  private async advance(run: Run) {
    try {
      const step = await run.iterator.next()
      if (this.run !== run || step.done) return
      const batch = step.value
      const end = run.offset + batch.next
      const chunk = this.track.slice(run.cursor, end)
      // Only untranslatable windows enter RF's normal translation queue.
      const fallback = batch.cues.some((c) => c.fallback)
      if (!fallback && this.uncached) {
        void sendMessage("cacheTranslation", this.uncached).catch(() => {})
      }
      const translated = fallback
        ? optimizeSubtitles(chunk, this.options.getSourceLanguage())
        : batch.cues.map((c) => {
            const words = this.track.slice(run.offset + c.start, run.offset + c.end)
            return {
              start: words[0]!.start,
              end: words.at(-1)!.end,
              text: words.map((w) => w.text).join(this.separator),
              translation: c.parts.join(""),
            }
          })
      for (let i = run.cursor; i < end; i++) this.done.add(i)
      run.cursor = end
      this.processedFragments.push(...translated)
      this.processedFragments.sort((a, b) => a.start - b.start)
      this.options.onChunkSegmented(chunk, translated)
      const range = `${chunk[0]!.start / 1000}-${chunk.at(-1)!.end / 1000}s`
      const parts = batch.cues.reduce((n, c) => n + c.parts.length, 0)
      const result = fallback ? "FALLBACK" : "APPLIED"
      console.info(
        `[Subtitles] ${result} ${range} retry=${batch.retry} reason=${batch.reason} units=${chunk.length} parts=${parts} cues=${translated.length}`,
      )
    } catch (error) {
      if (!run.controller.signal.aborted) {
        this.stop()
        console.warn("[Subtitles] STOP", classifyFailureReason(error))
      }
    } finally {
      if (this.pending === run) {
        this.pending = undefined
        this.restart()
      }
    }
  }
}
