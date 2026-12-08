import { describe, expect, it } from "vitest"
import {
  onRequestGet as getPlugins,
  onRequestOptions as optionsPlugins,
  onRequestPut as putPlugins,
} from "../website/edge-functions/api/plugins.js"

const registryKey = "plugin-registry:index:v1"
const registryToken = "registry-sync-secret"

function createMemoryKv() {
  const map = new Map<string, string>()
  return {
    async get(key: string, type?: string) {
      const value = map.get(key)
      if (value === undefined) return null
      return type === "json" ? JSON.parse(value) : value
    },
    async put(key: string, value: string) {
      map.set(key, value)
    },
  }
}

function putRequest(body: string, token = registryToken) {
  return new Request("https://orahako.welain.com/api/plugins", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body,
  })
}

const index = {
  schemaVersion: 1,
  updatedAt: "2026-11-29T00:00:00.000Z",
  plugins: [
    {
      id: "example.plugin",
      versions: [{ version: "1.0.0" }, { version: "1.1.0" }],
    },
  ],
  bundles: [],
  categories: [],
}

describe("EdgeOne /api/plugins Edge Function", () => {
  it("authenticates writes, stores compact JSON, and returns the saved index with no-store", async () => {
    const kv = createMemoryKv()
    const env = { STATS_KV: kv, REGISTRY_TOKEN: registryToken }

    const empty = await getPlugins({ env })
    expect(empty.status).toBe(404)
    expect(empty.headers.get("cache-control")).toBe("no-store")
    expect((await getPlugins({ env: {} })).status).toBe(503)

    expect(
      (await putPlugins({ request: putRequest(JSON.stringify(index), "wrong"), env })).status
    ).toBe(401)
    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify(index)),
          env: { STATS_KV: kv, RELEASE_TOKEN: registryToken },
        })
      ).status
    ).toBe(403)

    const response = await putPlugins({ request: putRequest(JSON.stringify(index, null, 2)), env })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      updatedAt: index.updatedAt,
      plugins: 1,
      releases: 2,
      bytes: new TextEncoder().encode(JSON.stringify(index)).byteLength,
    })
    expect(await kv.get(registryKey)).toBe(JSON.stringify(index))

    const published = await getPlugins({ env })
    expect(published.status).toBe(200)
    expect(published.headers.get("content-type")).toBe("application/json;charset=utf-8")
    expect(published.headers.get("cache-control")).toBe("no-store")
    expect(published.headers.get("access-control-allow-origin")).toBe("*")
    expect(await published.text()).toBe(JSON.stringify(index))
  })

  it("rejects malformed, invalid, and oversized indexes without publishing them", async () => {
    const kv = createMemoryKv()
    const env = { STATS_KV: kv, REGISTRY_TOKEN: registryToken }

    expect((await putPlugins({ request: putRequest("{"), env })).status).toBe(400)
    expect(
      (await putPlugins({ request: putRequest(JSON.stringify({ ...index, plugins: [] })), env }))
        .status
    ).toBe(400)
    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify({ ...index, bundles: {} })),
          env,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify({ ...index, categories: {} })),
          env,
        })
      ).status
    ).toBe(400)

    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify({ ...index, plugins: [null] })),
          env,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify({ ...index, plugins: [{ id: "", versions: [] }] })),
          env,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify({ ...index, plugins: [{ id: "example.plugin" }] })),
          env,
        })
      ).status
    ).toBe(400)

    const oversized = {
      ...index,
      plugins: [{ id: "example.plugin", versions: [], description: "字".repeat(256 * 1024) }],
    }
    expect((await putPlugins({ request: putRequest(JSON.stringify(oversized)), env })).status).toBe(
      413
    )
    expect(await kv.get(registryKey)).toBeNull()
  })

  it("preserves existing KV index on rejected PUT and handles non-Error throws safely", async () => {
    const kv = createMemoryKv()
    const env = { STATS_KV: kv, REGISTRY_TOKEN: registryToken }

    expect((await putPlugins({ request: putRequest(JSON.stringify(index)), env })).status).toBe(200)
    expect(
      (
        await putPlugins({
          request: putRequest(JSON.stringify({ ...index, plugins: [{ id: "broken" }] })),
          env,
        })
      ).status
    ).toBe(400)
    expect(await kv.get(registryKey)).toBe(JSON.stringify(index))

    const failingKv = {
      async get() {
        throw "kv-down"
      },
      async put() {
        throw null
      },
    }
    const getRes = await getPlugins({ env: { STATS_KV: failingKv } })
    expect(getRes.status).toBe(500)
    expect(await getRes.json()).toEqual({ error: "Internal server error" })

    const putRes = await putPlugins({
      request: putRequest(JSON.stringify(index)),
      env: { STATS_KV: failingKv, REGISTRY_TOKEN: registryToken },
    })
    expect(putRes.status).toBe(500)
    expect(await putRes.json()).toEqual({ error: "Internal server error" })
  })

  it("advertises registry methods and headers", async () => {
    const response = await optionsPlugins()
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, PUT, OPTIONS")
    expect(response.headers.get("access-control-allow-headers")).toBe("Content-Type, Authorization")
  })
})
