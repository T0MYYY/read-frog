import { describe, expect, it } from "vitest"
import { align } from "../align"

const words = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `w${from + i}`)
const segment = (from: number, to: number) => ({
  source: words(from, to).join(" "),
  translation: `译文${from}`,
})

describe("align", () => {
  it("keeps what came before a segment too long to be a subtitle", () => {
    const result = align(words(0, 80), [segment(0, 10), segment(10, 70), segment(70, 80)])
    expect(result).toMatchObject({ next: 10, reason: "overlong" })
    expect(result.spans).toEqual([{ start: 0, end: 10, parts: ["译文0"] }])
  })

  it("accepts 50 words and refuses 51", () => {
    expect(align(words(0, 50), [segment(0, 50)]).reason).toBe("complete")
    expect(align(words(0, 51), [segment(0, 51)])).toEqual({
      spans: [],
      next: 0,
      reason: "overlong",
    })
  })

  it("counts characters where a script puts no spaces between words", () => {
    const text = (n: number) => Array.from({ length: n }, () => "字")
    const whole = (n: number) => [{ source: text(n).join(""), translation: "译文" }]
    expect(align(text(100), whole(100)).reason).toBe("complete")
    expect(align(text(101), whole(101)).reason).toBe("overlong")
  })

  const line = [
    "This is not what we're going to be doing today. We're going to actually be going the other way around.",
    "We're going to keep the LLM exactly as it is,",
  ]

  it("shows both sentences of one caption line when the model cuts between them", () => {
    const result = align(line, [
      { source: "This is not what we're going to be doing today.", translation: "今天不这么做。" },
      {
        source: "We're going to actually be going the other way around.",
        translation: "我们要反过来做。",
      },
      { source: line[1], translation: "我们会让大模型保持原样，" },
    ])
    expect(result.reason).toBe("complete")
    expect(result.spans[0]).toEqual({
      start: 0,
      end: 1,
      parts: ["今天不这么做。", "我们要反过来做。"],
    })
  })

  it("does not accept a reply that leaves a sentence out", () => {
    const result = align(line, [
      { source: "This is not what we're going to be doing today.", translation: "今天不这么做。" },
      { source: line[1], translation: "我们会让大模型保持原样，" },
    ])
    expect(result).toEqual({ spans: [], next: 0, reason: "mismatch" })
  })
})
