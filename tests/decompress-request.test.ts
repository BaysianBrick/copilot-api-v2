import { describe, expect, test } from "bun:test"
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib"

import { wrapFetchWithDecompression } from "~/lib/decompress-request"

describe("request body decompression", () => {
  const echo = wrapFetchWithDecompression(async (request) => {
    const json = await request.json()
    return Response.json({
      body: json,
      encoding: request.headers.get("content-encoding"),
    })
  })

  test("decompresses gzip, deflate, and br JSON request bodies", async () => {
    const payload = JSON.stringify({ model: "gemini-4-neon", input: "hello" })
    const cases: Array<[string, Buffer]> = [
      ["gzip", gzipSync(Buffer.from(payload))],
      ["deflate", deflateSync(Buffer.from(payload))],
      ["br", brotliCompressSync(Buffer.from(payload))],
    ]
    for (const [encoding, body] of cases) {
      const res = await echo(
        new Request("http://127.0.0.1:4141/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-encoding": encoding,
          },
          body: new Uint8Array(body),
        }),
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        body: { model: "gemini-4-neon", input: "hello" },
        encoding: null,
      })
    }
  })

  test("passes uncompressed requests through unchanged and returns 400 on corrupt gzip", async () => {
    const plain = await echo(
      new Request("http://127.0.0.1:4141/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
      }),
    )
    expect(plain.status).toBe(200)

    const bad = await echo(
      new Request("http://127.0.0.1:4141/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
        },
        body: new Uint8Array(Buffer.from("not-valid-gzip")),
      }),
    )
    expect(bad.status).toBe(400)
  })
})
