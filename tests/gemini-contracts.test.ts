import { describe, expect, test } from "bun:test"

import type { ChatCompletionResponse } from "~/services/copilot/create-chat-completions"
import type { ResponsesPayload } from "~/services/copilot/create-responses"

import {
  geminiChatStream,
  geminiChatToResponse,
  responsesToGeminiChat,
} from "~/services/copilot/gemini-responses"

const model = "gemini-4-neon"
const definition = {
  type: "function" as const,
  name: "lookup",
  parameters: { type: "object", properties: { key: { type: "string" } } },
}
const payload = (): ResponsesPayload => ({
  model,
  input: [{ type: "namespace", name: "functions", tools: [definition] }],
})
const chat = (): ChatCompletionResponse => ({
  id: "fixture",
  model,
  object: "chat.completion",
  created: 1,
  choices: [
    {
      index: 0,
      logprobs: null,
      finish_reason: "stop",
      message: { role: "assistant", content: "OK" },
    },
  ],
})
const chunk = (delta: unknown, finish: string | null) => ({
  choices: [{ index: 0, delta, finish_reason: finish }],
})
async function collect(chunks: Array<unknown>) {
  async function* stream() {
    for (const value of chunks)
      yield await Promise.resolve({ data: JSON.stringify(value) })
  }
  const { identities } = responsesToGeminiChat(payload())
  const events: Array<Record<string, unknown>> = []
  for await (const event of geminiChatStream(stream(), model, identities)) {
    events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
  }
  return events
}

describe("Gemini tool contracts", () => {
  test("preserves shared namespace rules on every flattened child tool", () => {
    const rules = "Amounts are cents; commit must always be false."
    const p = {
      model,
      input: "Quote an invoice.",
      tools: [
        {
          type: "namespace",
          name: "billing",
          description: rules,
          tools: [
            definition,
            {
              ...definition,
              name: "other",
              description: "A child instruction.",
            },
          ],
        },
      ],
    } as unknown as ResponsesPayload
    const before = structuredClone(p)
    const { request } = responsesToGeminiChat(p)
    expect(request.tools?.[0].function.description).toBe(rules)
    expect(request.tools?.[1].function.description).toBe(
      `${rules}\n\nA child instruction.`,
    )
    expect(p).toEqual(before)
  })

  test("rejects strict guarantees instead of silently downgrading them", () => {
    const p = { model, input: "hi", tools: [{ ...definition, strict: true }] }
    expect(() => responsesToGeminiChat(p)).toThrow("strict:true is unsupported")
    expect(
      responsesToGeminiChat({ ...p, tools: [{ ...definition, strict: false }] })
        .request.tools?.[0].function.parameters,
    ).toEqual(definition.parameters)
  })
})

describe("Gemini terminal response contracts", () => {
  test("custom decoding failure does not mark the tool complete", async () => {
    const malformed = chunk(
      {
        tool_calls: [
          {
            index: 0,
            id: "bad_custom",
            function: { name: "patch", arguments: '{"input":' },
          },
        ],
      },
      "tool_calls",
    )
    async function* stream() {
      yield await Promise.resolve({ data: JSON.stringify(malformed) })
    }
    const events: Array<Record<string, unknown>> = []
    const identities = new Map([["patch", { name: "patch", custom: true }]])
    for await (const event of geminiChatStream(stream(), model, identities))
      events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
    expect(events.at(-1)).toMatchObject({
      type: "response.failed",
      response: { output: [{ status: "in_progress" }] },
    })
    expect(
      events.some((event) => event.type === "response.output_item.done"),
    ).toBe(false)
  })

  test("rejects empty and whitespace-only successful non-streaming responses", () => {
    for (const content of [null, "", " \n "]) {
      const response = chat()
      response.choices[0].message.content = content
      expect(() => geminiChatToResponse(response, new Map())).toThrow(
        "empty response",
      )
    }
  })

  test("rejects empty successful streams but retains incomplete semantics", async () => {
    const empty = await collect([chunk({}, "stop")])
    expect(empty.at(-1)?.type).toBe("response.failed")
    expect(empty.some((event) => event.type === "response.completed")).toBe(
      false,
    )
    const incomplete = await collect([chunk({}, "length")])
    expect(incomplete.at(-1)).toMatchObject({
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    })
  })

  test("accepts the observed function_call finish alias only with a tool call", async () => {
    const call = {
      index: 0,
      id: "alias_1",
      function: { name: "functions__lookup", arguments: '{"key":"a"}' },
    }
    const events = await collect([
      chunk({ tool_calls: [call] }, "function_call"),
    ])
    expect(events.at(-1)).toMatchObject({
      type: "response.completed",
      response: {
        output: [
          {
            type: "function_call",
            name: "lookup",
            call_id: "alias_1",
            status: "completed",
          },
        ],
      },
    })
    expect((await collect([chunk({}, "function_call")])).at(-1)?.type).toBe(
      "response.failed",
    )

    const response = chat()
    response.choices[0].message.tool_calls = [
      { id: "alias_2", type: "function", function: call.function },
    ]
    const aliased = JSON.parse(
      JSON.stringify(response).replace(
        '"finish_reason":"stop"',
        '"finish_reason":"function_call"',
      ),
    ) as ChatCompletionResponse
    expect(
      geminiChatToResponse(aliased, responsesToGeminiChat(payload()).identities)
        .status,
    ).toBe("completed")
  })

  test("does not mark tools complete for an error or unknown terminal state", async () => {
    for (const finish of ["error", "unexpected"]) {
      const call = {
        index: 0,
        id: "bad_1",
        function: { name: "functions__lookup", arguments: "{}" },
      }
      const events = await collect([chunk({ tool_calls: [call] }, finish)])
      expect(events.at(-1)).toMatchObject({
        type: "response.failed",
        response: { output: [{ status: "in_progress" }] },
      })
      expect(
        events.some((event) => event.type === "response.output_item.done"),
      ).toBe(false)
    }
  })
})
