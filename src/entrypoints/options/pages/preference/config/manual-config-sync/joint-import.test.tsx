// @vitest-environment jsdom

import type { Config } from "@/types/config/config"
import { DEFAULT_PROVIDER_CONFIG } from "@read-frog/providers"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, fireEvent, waitFor } from "@testing-library/react"
import { Provider, createStore } from "jotai"
import { MemoryRouter } from "react-router"
import { expect, it } from "vitest"
import { storage } from "#imports"
import { DEFAULT_CONFIG, CONFIG_STORAGE_KEY, CONFIG_SCHEMA_VERSION } from "@/utils/constants/config"
import { ManualConfigSyncConfigItems } from "./index"

it.each(["deepseek", "anthropic"] as const)(
  "accepts native %s settings through the real import input and stores the selected video model",
  async (name) => {
    const provider = {
      ...DEFAULT_PROVIDER_CONFIG[name],
      baseURL: "https://example.invalid/v1",
      apiKey: "fixture-only",
      enabled: true,
    }
    const config = {
      ...DEFAULT_CONFIG,
      providersConfig: [
        ...DEFAULT_CONFIG.providersConfig.filter((p) => p.id !== provider.id),
        provider,
      ],
      videoSubtitles: {
        ...DEFAULT_CONFIG.videoSubtitles,
        aiSegmentation: true,
        providerId: provider.id,
      },
    }
    const content = JSON.stringify({ schemaVersion: CONFIG_SCHEMA_VERSION, config })
    const file = new File([content], "read-frog.json", { type: "application/json" })
    const client = new QueryClient()
    const screen = render(
      <MemoryRouter>
        <Provider store={createStore()}>
          <QueryClientProvider client={client}>
            <ManualConfigSyncConfigItems />
          </QueryClientProvider>
        </Provider>
      </MemoryRouter>,
    )
    try {
      const input = screen.container.querySelector("#import-config-file")!
      fireEvent.change(input, { target: { files: [file] } })
      await waitFor(async () => {
        const result = await storage.getItem<Config>(`local:${CONFIG_STORAGE_KEY}`)
        expect(result?.videoSubtitles).toMatchObject({
          providerId: provider.id,
          aiSegmentation: true,
        })
        expect(result?.providersConfig.find((p) => p.id === provider.id)).toMatchObject({
          apiKey: provider.apiKey,
          baseURL: provider.baseURL,
          model: provider.model,
        })
      })
    } finally {
      screen.unmount()
      client.clear()
    }
  },
)
