import { TextEncoder as NodeTextEncoder } from "node:util"
import { DEFAULT_PROVIDER_CONFIG } from "@read-frog/providers"
import { it, expect, vi } from "vitest"
import { runStreamTextInBackground } from "../background-stream"

it("requests a JSON object through the configured DeepSeek endpoint and collects the streamed response", async () => {
  const text = JSON.stringify({ segments: [{ source: "hello", translation: "你好" }], terms: [] })
  const sse =
    [{ content: text.slice(0, 17) }, { content: text.slice(17) }, {}]
      .map(
        (delta, i) =>
          "data: " +
          JSON.stringify({
            id: "mock",
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek-flash",
            choices: [{ index: 0, delta, finish_reason: i === 2 ? "stop" : null }],
          }) +
          "\n\n",
      )
      .join("") + "data: [DONE]\n\n"
  const http = vi.fn<typeof fetch>().mockImplementation(
    async () =>
      new Response(new NodeTextEncoder().encode(sse), {
        headers: { "content-type": "text/event-stream" },
      }),
  )
  vi.stubGlobal("fetch", http)
  try {
    const providerConfig = {
      ...DEFAULT_PROVIDER_CONFIG.deepseek,
      apiKey: "fixture-only",
      baseURL: "https://mock.invalid/v1",
    }
    const response = await runStreamTextInBackground({
      providerKind: "local",
      providerId: providerConfig.id,
      providerConfig,
      instructions: "Return JSON",
      jointSubtitles: "json",
      maxOutputTokens: 3072,
      prompt: "hello",
    })
    expect(response.output).toEqual(text)
    expect(http).toHaveBeenCalledTimes(1)
    const [url, req] = http.mock.calls[0]!
    expect(url as string).toContain("mock.invalid")
    expect(JSON.parse(req?.body as string)).toMatchObject({
      model: "deepseek-flash",
      stream: true,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "Return JSON." },
        { role: "system", content: "Return JSON" },
        { role: "user", content: "hello" },
      ],
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

it("preserves the Anthropic model, endpoint and cache boundary and decodes Claude's Messages stream", async () => {
  const text = JSON.stringify({ segments: [{ source: "hello", translation: "你好" }], terms: [] })
  const model = "claude-sonnet-4-6"
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 23, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...[text.slice(0, 13), text.slice(13)].map((part) => ({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: part },
    })),
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 17 },
    },
    { type: "message_stop" },
  ]
  const sse = events
    .map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n")
    .join("")
  const http = vi.fn<typeof fetch>().mockImplementation(
    async () =>
      new Response(new NodeTextEncoder().encode(sse), {
        headers: { "content-type": "text/event-stream" },
      }),
  )
  vi.stubGlobal("fetch", http)
  try {
    const providerConfig = {
      ...DEFAULT_PROVIDER_CONFIG.anthropic,
      model: {
        model: DEFAULT_PROVIDER_CONFIG.anthropic.model.model,
        isCustomModel: true,
        customModel: model,
      },
      apiKey: "fixture-only",
      baseURL: "https://example.invalid/v1",
    }
    const response = await runStreamTextInBackground({
      providerKind: "local",
      providerId: providerConfig.id,
      providerConfig,
      instructions: ["Return JSON"],
      jointSubtitles: "json",
      maxOutputTokens: 8192,
      prompt: "hello",
    })
    expect(http).toHaveBeenCalledTimes(1)
    const [url, req] = http.mock.calls[0]!
    expect(url as string).toBe("https://example.invalid/v1/messages")
    expect(new Headers(req?.headers).get("x-api-key")).toBe(providerConfig.apiKey)
    const payload = JSON.parse(req?.body as string)
    expect(payload).toMatchObject({
      model,
      stream: true,
      system: [{ type: "text", text: "Return JSON", cache_control: { type: "ephemeral" } }],
      output_config: {
        format: {
          type: "json_schema",
          schema: { properties: { segments: { type: "array" }, terms: { type: "array" } } },
        },
      },
    })
    expect(payload.response_format).toBeUndefined()
    expect(JSON.parse(response.output)).toEqual(JSON.parse(text))
  } finally {
    vi.unstubAllGlobals()
  }
})
