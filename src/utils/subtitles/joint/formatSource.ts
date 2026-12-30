/** Formats a model input window. Original fragments and timestamps stay with the caller.
 * start is the onset in milliseconds. It does not measure silence.
 * Set spaceBefore to false for attached fragments. Leave unset for space-delimited words.
 * Use nonempty, trimmed source units in chronological order.
 */
export type TimedUnit = Readonly<{ start: number; text: string; spaceBefore?: boolean }>
export type GapOptions = Readonly<{
  hintAfterMs?: number
  keepBreakAfterMs?: number
}>

const numeric = /^[$€£¥₹]?\p{Decimal_Number}+(?:[.,]\p{Decimal_Number}+)*[%％]?$/u
const startsWithLetter = /^\p{Letter}/u

export function formatSource(units: readonly TimedUnit[], options: GapOptions = {}): string {
  const { hintAfterMs = 1200, keepBreakAfterMs = 1400 } = options
  const parts: string[] = []
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!
    if (i !== 0) {
      const prev = units[i - 1]!
      const gap = unit.start - prev.start
      const join =
        gap < keepBreakAfterMs && numeric.test(prev.text) && startsWithLetter.test(unit.text)
      parts.push(gap >= hintAfterMs && !join ? "\n" : unit.spaceBefore === false ? "" : " ")
    }
    parts.push(unit.text)
  }
  return parts.join("")
}
