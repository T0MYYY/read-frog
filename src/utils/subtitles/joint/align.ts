/** Match a generated source prefix to an immutable sequence of timed units.
 * All indices are zero-based. "next" and "end" are exclusive.
 * Each span preserves its model translations in order. Join them according to the target language.
 * Unit times remain with the caller. No word times are synthesized.
 */
export type Span = { start: number; end: number; parts: string[] }
export type Result = {
  spans: Span[]
  next: number
  reason: "complete" | "extra" | "short" | "mismatch" | "invalid" | "overlong"
}

/** Models now and then return most of a window as one segment, its translation cut short. */
const LONGEST_SEGMENT_WORDS = 50
const UNSPACED_SCRIPT =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/gu

/** Two characters count as a word in scripts that put no spaces between words. */
function countWords(text: string): number {
  const characters = text.match(UNSPACED_SCRIPT)?.length ?? 0
  const words = text.replace(UNSPACED_SCRIPT, " ").split(/\s+/).filter(Boolean).length
  return words + characters / 2
}

const key = (s: string) => s.normalize("NFC").replace(/\s+/gu, "")

export function align(units: readonly string[], segments: unknown): Result {
  if (!Array.isArray(segments)) return { spans: [], next: 0, reason: "invalid" }
  const ends = new Map<number, number>()
  let input = ""
  for (let i = 0; i < units.length; i++) {
    const value = key(units[i]!)
    if (!value) return { spans: [], next: 0, reason: "invalid" }
    input += value
    ends.set(input.length, i + 1)
  }
  const spans: Span[] = []
  let next = 0
  let offset = 0
  let pending: string[] = []
  for (const item of segments) {
    if (next === units.length) return { spans, next, reason: "extra" }
    if (
      !item ||
      typeof item !== "object" ||
      !("source" in item) ||
      !("translation" in item) ||
      typeof item.source !== "string" ||
      typeof item.translation !== "string" ||
      !item.translation.trim() ||
      !key(item.source)
    )
      return { spans, next, reason: "invalid" }
    const part = key(item.source)
    if (!input.startsWith(part, offset)) return { spans, next, reason: "mismatch" }
    if (countWords(item.source) > LONGEST_SEGMENT_WORDS) return { spans, next, reason: "overlong" }
    offset += part.length
    pending.push(item.translation)
    const end = ends.get(offset)
    // A model break within a timed unit cannot be assigned an independent time.
    if (end !== undefined) {
      spans.push({ start: next, end, parts: pending })
      next = end
      pending = []
    }
  }
  return { spans, next, reason: next === units.length ? "complete" : "short" }
}
