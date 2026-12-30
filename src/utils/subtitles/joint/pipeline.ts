import { align, type Span } from "./align"
import { formatSource, type TimedUnit } from "./formatSource"

export type Input = {
  source: string
  history: string
  terms: Record<string, string>
  final: boolean
}
export type Request = {
  input: Input
  start: number
  until: number
  retry: boolean
  signal?: AbortSignal
}
export type Cue = Span & { fallback?: true }
export type Batch = {
  start: number
  next: number
  until: number
  retry: boolean
  reason: string
  cues: Cue[]
}
type Generate = (request: Request) => Promise<unknown>
/** How a term is spelled as a key of `Input.terms`. */
export const normalize = (s: string) =>
  s.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim()
const word = /[\p{Script=Latin}\p{Script=Cyrillic}\p{N}_]/u
function contains(text: string, term: string) {
  let at = text.indexOf(term)
  while (at >= 0) {
    if (
      !(word.test(term[0]!) && word.test(text[at - 1] ?? "")) &&
      !(word.test(term[term.length - 1]!) && word.test(text[at + term.length] ?? ""))
    )
      return true
    at = text.indexOf(term, at + 1)
  }
  return false
}
function remember(memory: Map<string, string>, suggestions: unknown, pairs: [string, string][]) {
  if (!Array.isArray(suggestions)) return
  for (const item of suggestions) {
    if (typeof item?.source !== "string" || typeof item?.target !== "string") continue
    const source = normalize(item.source),
      target = item.target.trim()
    if (
      !source ||
      !target ||
      source.length > 96 ||
      target.length > 96 ||
      source === normalize(target)
    )
      continue
    if (!pairs.some(([s, t]) => contains(s, source) && t.includes(target))) continue
    memory.delete(source)
    memory.set(source, target)
    if (memory.size > 64) memory.delete(memory.keys().next().value!)
  }
}
function choose(units: readonly TimedUnit[], start: number, spans: Span[], final: boolean) {
  if (final || !spans.length) return spans
  let last = 0,
    preferred = 0
  for (const [i, span] of spans.entries()) {
    const end = start + span.end
    const elapsed = units[end]!.start - units[start]!.start
    if (elapsed > 67000) break
    last = i + 1
    if (elapsed >= 52000 && /[.!?。！？؟।…]["”』」’)]*$/u.test(units[end - 1]!.text))
      preferred = last
  }
  // A single long phrase or silence must not stall progress.
  return spans.slice(0, preferred || last || 1)
}
function limit(units: readonly TimedUnit[], start: number, ms: number) {
  let i = start + 1
  while (i < units.length && units[i]!.start < units[start]!.start + ms) i++
  return i
}

/** One generator per video and language pair. No shared or persistent state.
 * Return a decoded {segments,terms} from generate. Throw on transport failure.
 * Retry once on no progress. Fallback cues contain no proposed translation.
 */
export async function* translate(
  units: readonly TimedUnit[],
  generate: Generate,
  signal?: AbortSignal,
): AsyncGenerator<Batch> {
  if (
    units.some(
      (u, i) =>
        !Number.isFinite(u.start) || !u.text.trim() || (i > 0 && u.start <= units[i - 1]!.start),
    )
  )
    throw new RangeError("Expected nonempty text at strictly increasing finite start times")
  const memory = new Map<string, string>()
  const render = (a: number, b: number) => formatSource(units.slice(a, b))
  for (let start = 0; start < units.length;) {
    for (const retry of [false, true]) {
      signal?.throwIfAborted()
      const until = limit(units, start, retry ? 30000 : 75000)
      const source = render(start, until),
        text = normalize(source)
      const terms = Object.fromEntries([...memory].filter(([k]) => contains(text, k)))
      const input = {
        source,
        terms,
        history: Array.from(render(Math.max(0, start - 16), start))
          .slice(-360)
          .join(""),
        final: until === units.length,
      }
      let response: unknown,
        failed = false
      try {
        response = await generate({ start, until, input, retry, signal })
      } catch {
        // A transport timeout can also be an AbortError. Only the caller cancels the run.
        failed = true
      }
      signal?.throwIfAborted()
      const data = response as { segments?: unknown; terms?: unknown } | null
      const result = align(
        units.slice(start, until).map((u) => u.text),
        data?.segments,
      )
      const chosen = choose(units, start, result.spans, input.final)
      if (!chosen.length && !retry) continue
      const cues: Cue[] = chosen.map((s) => ({ ...s, start: start + s.start, end: start + s.end }))
      if (cues.length) {
        remember(
          memory,
          data?.terms,
          cues.map((c) => [normalize(render(c.start, c.end)), c.parts.join("")]),
        )
      } else {
        // Never issue two more requests for each successive word during an outage.
        for (let i = start; i < until; i++)
          cues.push({ start: i, end: i + 1, parts: [], fallback: true })
      }
      const next = cues[cues.length - 1]!.end
      yield { start, next, until, retry, reason: failed ? "transport" : result.reason, cues }
      start = next
      break
    }
  }
}
