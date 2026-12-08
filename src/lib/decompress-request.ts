import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib"

const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024

function decodeBody(encoding: string, compressed: Buffer): Buffer | null {
  const options = { maxOutputLength: MAX_DECOMPRESSED_BYTES }
  switch (encoding) {
    case "gzip":
    case "x-gzip": {
      return gunzipSync(compressed, options)
    }
    case "deflate": {
      return inflateSync(compressed, options)
    }
    case "br": {
      return brotliDecompressSync(compressed, options)
    }
    default: {
      return null
    }
  }
}

/**
 * Transparently decompresses gzip/deflate/br HTTP request bodies before handing
 * them to Hono route handlers (Codex may send Content-Encoding: gzip when
 * enable_request_compression = true).
 */
export async function decompressRequest(request: Request): Promise<Request> {
  const rawEncoding = request.headers.get("content-encoding")
  if (!rawEncoding) return request
  const encoding = rawEncoding.trim().toLowerCase()
  if (encoding === "" || encoding === "identity") return request
  const compressed = Buffer.from(await request.arrayBuffer())
  const decompressed = decodeBody(encoding, compressed)
  if (!decompressed) return request
  const headers = new Headers(request.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  return new Request(request.url, {
    method: request.method,
    headers,
    body: new Uint8Array(decompressed),
  })
}

export function wrapFetchWithDecompression(
  handler: (request: Request) => Response | Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    try {
      const normalized = await decompressRequest(request)
      return await handler(normalized)
    } catch (error) {
      const message =
        error instanceof Error ?
          error.message
        : "Failed to decompress request body."
      return Response.json(
        { error: { type: "invalid_request_error", message } },
        { status: 400 },
      )
    }
  }
}
