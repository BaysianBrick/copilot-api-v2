import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"

import { HTTPError } from "~/lib/error"
import { state } from "~/lib/state"
import {
  adaptConnectionBoundHistoryForCopilot,
  createResponses,
  type ResponsesPayload,
  type ResponsesStreamItem,
} from "~/services/copilot/create-responses"

const historyPayload = (): ResponsesPayload => ({
  model: "gpt-5.6-sol",
  input: [
    {
      type: "reasoning",
      id: "old-reasoning-id",
      summary: [{ type: "summary_text", text: "Keep this summary." }],
      encrypted_content: "old-connection-ciphertext",
    },
    {
      type: "message",
      id: "old-message-id",
      role: "assistant",
      content: [{ type: "output_text", text: "Keep this answer." }],
    },
    {
      type: "function_call",
      id: "old-function-id",
      call_id: "call_keep",
      name: "probe",
      arguments: '{"id":"keep-nested-id"}',
    },
    {
      type: "function_call_output",
      id: "old-output-id",
      call_id: "call_keep",
      output: "Keep this result.",
    },
    { role: "user", content: "Reply OK." },
  ],
})

const connectionError = (
  message = "input item does not belong to this connection",
  status = 400,
) => Response.json({ error: { message, code: "" } }, { status })

const requestBody = (init: RequestInit | undefined): unknown => {
  if (typeof init?.body !== "string") {
    throw new TypeError("Expected a JSON request body")
  }
  return JSON.parse(init.body) as unknown
}

describe("Connection-bound Responses history adaptation", () => {
  test("preserves readable history and call IDs without mutating input", () => {
    const input = historyPayload()
    const before = structuredClone(input)
    const output = adaptConnectionBoundHistoryForCopilot(input)

    expect(output.input).toEqual([
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Keep this summary." }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Keep this answer." }],
      },
      {
        type: "function_call",
        call_id: "call_keep",
        name: "probe",
        arguments: '{"id":"keep-nested-id"}',
      },
      {
        type: "function_call_output",
        call_id: "call_keep",
        output: "Keep this result.",
      },
      { role: "user", content: "Reply OK." },
    ])
    expect(input).toEqual(before)
    expect(adaptConnectionBoundHistoryForCopilot(output)).toBe(output)
  })

  test("preserves explicit references rather than creating invalid items", () => {
    const input: ResponsesPayload = {
      model: "gpt-5.6-sol",
      input: [{ type: "item_reference", id: "required-reference-id" }],
    }
    expect(Object.is(adaptConnectionBoundHistoryForCopilot(input), input)).toBe(
      true,
    )
  })

  test("normalizes string input", () => {
    expect(
      adaptConnectionBoundHistoryForCopilot({
        model: "gpt-5.6-sol",
        input: "hello",
      }).input,
    ).toEqual([{ role: "user", content: "hello" }])
  })
})

describe("Connection-bound Responses HTTP recovery", () => {
  const fetchSpy = spyOn(globalThis, "fetch")
  const originalToken = state.copilotToken

  afterAll(() => {
    fetchSpy.mockRestore()
  })

  afterEach(() => {
    fetchSpy.mockReset()
    state.copilotToken = originalToken
  })

  test("retries either precise connection error once with sanitized history", async () => {
    state.copilotToken = "test-token"
    for (const message of [
      "input item does not belong to this connection",
      "input item ID does not belong to this connection",
    ]) {
      fetchSpy.mockReset()
      fetchSpy.mockResolvedValueOnce(connectionError(message))
      fetchSpy.mockResolvedValueOnce(
        Response.json({ id: "resp_ok", object: "response", output: [] }),
      )
      const input = historyPayload()
      const result = await createResponses(input)

      expect(result).toMatchObject({ id: "resp_ok" })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      const first = fetchSpy.mock.calls[0][1]
      const second = fetchSpy.mock.calls[1][1]
      expect(requestBody(first)).toEqual(input)
      expect(requestBody(second)).toEqual(
        adaptConnectionBoundHistoryForCopilot(input),
      )
      expect(second?.headers).toEqual(first?.headers)
    }
  })

  test("recovers HTTP rejection before a streaming response starts", async () => {
    state.copilotToken = "test-token"
    fetchSpy.mockResolvedValueOnce(connectionError())
    const event = { type: "response.completed", response: { id: "resp_ok" } }
    fetchSpy.mockResolvedValueOnce(
      new Response(`data: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
    )
    const result = await createResponses({ ...historyPayload(), stream: true })
    expect(Symbol.asyncIterator in result).toBe(true)
    const items: Array<ResponsesStreamItem> = []
    if (Symbol.asyncIterator in result) {
      for await (const item of result) items.push(item)
    }
    expect(
      items.map((item) => JSON.parse(item.data ?? "{}") as unknown),
    ).toEqual([event])
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  test("does not change successful requests", async () => {
    state.copilotToken = "test-token"
    fetchSpy.mockResolvedValueOnce(
      Response.json({ id: "resp_ok", object: "response", output: [] }),
    )
    await createResponses(historyPayload())
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(requestBody(fetchSpy.mock.calls[0][1])).toEqual(historyPayload())
  })

  test("preserves unrelated errors, malformed bodies, and non-400 statuses", async () => {
    state.copilotToken = "test-token"
    for (const response of [
      connectionError("invalid tool schema"),
      connectionError(undefined, 401),
      connectionError(undefined, 503),
      new Response("not-json", { status: 400 }),
    ]) {
      fetchSpy.mockReset()
      fetchSpy.mockResolvedValueOnce(response)
      try {
        await createResponses(historyPayload())
        throw new Error("Expected an upstream HTTP error")
      } catch (error) {
        expect(error).toBeInstanceOf(HTTPError)
        if (error instanceof HTTPError) expect(error.response).toBe(response)
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    }
  })

  test("does not retry when no connection-bound history can be removed", async () => {
    state.copilotToken = "test-token"
    fetchSpy.mockResolvedValueOnce(connectionError())
    try {
      await createResponses({
        model: "gpt-5.6-sol",
        input: [{ role: "user", content: "hello" }],
      })
      throw new Error("Expected an upstream HTTP error")
    } catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test("surfaces the retry failure rather than retrying indefinitely", async () => {
    state.copilotToken = "test-token"
    fetchSpy.mockResolvedValueOnce(connectionError())
    const failure = connectionError()
    fetchSpy.mockResolvedValueOnce(failure)
    try {
      await createResponses(historyPayload())
      throw new Error("Expected the retry HTTP error")
    } catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      if (error instanceof HTTPError) expect(error.response).toBe(failure)
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})
