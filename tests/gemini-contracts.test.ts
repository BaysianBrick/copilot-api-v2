import { describe, expect, spyOn, test } from "bun:test"

import type { ChatCompletionResponse } from "~/services/copilot/create-chat-completions"
import type { ResponsesPayload } from "~/services/copilot/create-responses"

import { state } from "~/lib/state"
import {
  createGeminiResponses,
  geminiChatStream,
  geminiChatToResponse,
  responsesToGeminiChat,
} from "~/services/copilot/gemini-responses"
import { trimHistoricalImagesToBudget } from "~/services/copilot/gemini-tool-images"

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
const sseResponse = (chunks: Array<unknown>) =>
  new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
const requestBody = (call: Array<unknown> | undefined) => {
  const init = call?.[1] as { body?: string } | undefined
  return JSON.parse(init?.body ?? "{}") as Record<string, unknown>
}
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

  test("adapts json_object and json_schema text.format to Gemini json_object mode", () => {
    const jsonObj = {
      model,
      input: "Return json",
      text: { format: { type: "json_object" } },
    } as unknown as ResponsesPayload
    const objReq = responsesToGeminiChat(jsonObj).request
    expect(objReq.response_format).toEqual({ type: "json_object" })
    expect(objReq.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Return json" }] },
    ])

    const schema = {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
      additionalProperties: false,
    }
    const jsonSchema = {
      model,
      instructions: "Base rules.",
      input: "Summarize task",
      text: {
        format: {
          type: "json_schema",
          name: "task_title",
          strict: true,
          schema,
        },
      },
    } as unknown as ResponsesPayload
    const schemaReq = responsesToGeminiChat(jsonSchema).request
    expect(schemaReq.response_format).toEqual({ type: "json_object" })
    expect(schemaReq.messages[0].role).toBe("system")
    const sysContent = schemaReq.messages[0].content
    expect(typeof sysContent).toBe("string")
    expect(sysContent).toContain("Base rules.")
    expect(sysContent).toContain('"task_title"')
    expect(sysContent).toContain(JSON.stringify(schema))

    const badFormat = {
      model,
      input: "hi",
      text: { format: { type: "xml" } },
    } as unknown as ResponsesPayload
    expect(() => responsesToGeminiChat(badFormat)).toThrow("text.format.type")
  })

  test("omits auto/none tool_choice when no tools are provided, rejects required/named", () => {
    const autoNoTools = responsesToGeminiChat({
      model,
      input: "Generate a title",
      tools: [],
      tool_choice: "auto",
    }).request
    expect(autoNoTools.tools).toBeUndefined()
    expect(autoNoTools.tool_choice).toBeUndefined()

    const noneNoTools = responsesToGeminiChat({
      model,
      input: "Generate a title",
      tool_choice: "none",
    }).request
    expect(noneNoTools.tool_choice).toBeUndefined()

    expect(() =>
      responsesToGeminiChat({
        model,
        input: "hi",
        tool_choice: "required",
      }),
    ).toThrow("tools are required")

    expect(() =>
      responsesToGeminiChat({
        model,
        input: "hi",
        tool_choice: { type: "function", name: "lookup" },
      }),
    ).toThrow("tools are required")

    const withTools = responsesToGeminiChat({
      model,
      input: "hi",
      tools: [definition],
      tool_choice: "auto",
    }).request
    expect(withTools.tool_choice).toBe("auto")
  })

  test("unwraps markdown json code fences when structured JSON output is requested", () => {
    const fenced = {
      id: "chatcmpl_json",
      object: "chat.completion" as const,
      created: 1,
      model,
      choices: [
        {
          index: 0,
          finish_reason: "stop" as const,
          logprobs: null,
          message: {
            role: "assistant" as const,
            content: '```json\n{"title":"Fix login bug"}\n```',
          },
        },
      ],
    }
    const parsed = geminiChatToResponse(fenced, new Map(), true)
    expect(parsed.output[0]).toMatchObject({
      type: "message",
      content: [{ type: "output_text", text: '{"title":"Fix login bug"}' }],
    })
    const plain = geminiChatToResponse(fenced, new Map(), false)
    expect(plain.output[0]).toMatchObject({
      type: "message",
      content: [
        {
          type: "output_text",
          text: '```json\n{"title":"Fix login bug"}\n```',
        },
      ],
    })
  })
})

describe("Gemini reasoning summary forwarding", () => {
  test("forwards streaming and non-streaming reasoning_text as Responses reasoning summary", async () => {
    const nonStream = {
      id: "chatcmpl_rs",
      object: "chat.completion" as const,
      created: 1,
      model,
      choices: [
        {
          index: 0,
          finish_reason: "stop" as const,
          logprobs: null,
          message: {
            role: "assistant" as const,
            reasoning_text: "**Checking logs**\nInspecting error lines.",
            content: "Done.",
          },
        },
      ],
    }
    const res = geminiChatToResponse(nonStream, new Map())
    expect(res.output[0]).toMatchObject({
      type: "reasoning",
      status: "completed",
      summary: [
        {
          type: "summary_text",
          text: "**Checking logs**\nInspecting error lines.",
        },
      ],
    })
    expect(res.output[1]).toMatchObject({
      type: "message",
      content: [{ type: "output_text", text: "Done." }],
    })

    const streamEvents = await collect([
      chunk({ reasoning_text: "**Step 1**\n" }, null),
      chunk({ reasoning_text: "Checking code." }, null),
      chunk({ content: "All good." }, "stop"),
    ])
    const types = streamEvents.map((e) => e.type)
    expect(types).toContain("response.reasoning_summary_part.added")
    expect(types).toContain("response.reasoning_summary_text.delta")
    expect(types).toContain("response.reasoning_summary_text.done")
    expect(types).toContain("response.reasoning_summary_part.done")
    const doneSummary = streamEvents.find(
      (e) => e.type === "response.reasoning_summary_text.done",
    )
    expect(doneSummary).toMatchObject({
      text: "**Step 1**\nChecking code.",
      summary_index: 0,
    })
    const completed = streamEvents.find((e) => e.type === "response.completed")
    const response = completed?.response as { output?: Array<unknown> }
    expect(response.output).toHaveLength(2)
  })

  test("omits reasoning summary when reasoning.summary is none", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock.mockResolvedValueOnce(
        sseResponse([
          chunk({ reasoning_text: "Hidden thought" }, null),
          chunk({ content: "Visible." }, "stop"),
        ]),
      )
      const stream = (await createGeminiResponses({
        model,
        input: "hi",
        reasoning: { effort: "high", summary: "none" },
        stream: true,
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      expect(
        events.some((e) => String(e.type).includes("reasoning_summary")),
      ).toBe(false)
      const completed = events.find((e) => e.type === "response.completed")
      const output = (
        completed?.response as { output?: Array<{ type: string }> }
      ).output
      expect(output?.map((o) => o.type)).toEqual(["message"])
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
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

describe("Gemini zero-output finish_reason=error fallback retry", () => {
  test("retries stream once at low effort when high fails with zero output and preserves sequence", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock
        .mockResolvedValueOnce(sseResponse([chunk({}, "error")]))
        .mockResolvedValueOnce(
          sseResponse([
            chunk({ content: "RECOVERED_OK" }, null),
            chunk({}, "stop"),
          ]),
        )
      const stream = (await createGeminiResponses({
        model,
        input: "Summarize.",
        reasoning: { effort: "high" },
        stream: true,
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const firstBody = requestBody(fetchMock.mock.calls[0])
      const secondBody = requestBody(fetchMock.mock.calls[1])
      expect(firstBody.reasoning_effort).toBe("high")
      expect(secondBody.reasoning_effort).toBe("low")
      expect(events.map((e) => e.sequence_number)).toEqual(
        events.map((_, i) => i),
      )
      expect(events.at(-1)).toMatchObject({
        type: "response.completed",
        response: {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "RECOVERED_OK" }],
            },
          ],
        },
      })
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })
})

describe("Gemini zero-output error retry after reasoning", () => {
  test("retries even when failed attempt emitted reasoning_text before error", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock
        .mockResolvedValueOnce(
          sseResponse([
            chunk(
              { reasoning_text: "**Thinking**\nStuck on attempt 1." },
              null,
            ),
            chunk({}, "error"),
          ]),
        )
        .mockResolvedValueOnce(
          sseResponse([
            chunk({ reasoning_text: "**Retrying**\nContinuing." }, null),
            chunk({ content: "RECOVERED_AFTER_REASONING" }, "stop"),
          ]),
        )
      const stream = (await createGeminiResponses({
        model,
        input: "Summarize.",
        reasoning: { effort: "high", summary: "auto" },
        stream: true,
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(events.map((e) => e.sequence_number)).toEqual(
        events.map((_, i) => i),
      )
      expect(events.at(-1)).toMatchObject({
        type: "response.completed",
        response: {
          output: [
            { type: "reasoning", status: "completed" },
            { type: "reasoning", status: "completed" },
            {
              type: "message",
              content: [
                { type: "output_text", text: "RECOVERED_AFTER_REASONING" },
              ],
            },
          ],
        },
      })
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })
})

describe("Gemini zero-output finish_reason=error guards", () => {
  test("does not retry after visible text or tool output has already been emitted", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock.mockResolvedValueOnce(
        sseResponse([chunk({ content: "partial" }, null), chunk({}, "error")]),
      )
      const stream = (await createGeminiResponses({
        model,
        input: "Summarize.",
        reasoning: { effort: "high" },
        stream: true,
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(events.at(-1)?.type).toBe("response.failed")
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })

  test("retries trailing-tool zero-output error with a continuation user turn at same effort", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock
        .mockResolvedValueOnce(sseResponse([chunk({}, "error")]))
        .mockResolvedValueOnce(
          sseResponse([
            chunk({ content: "TOOL_CHAIN_OK" }, null),
            chunk({}, "stop"),
          ]),
        )
      const stream = (await createGeminiResponses({
        model,
        input: [
          { type: "message", role: "user", content: "Check files." },
          {
            type: "function_call",
            call_id: "call_1",
            name: "lookup",
            arguments: "{}",
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: "ok",
          },
        ],
        reasoning: { effort: "high" },
        stream: true,
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const firstBody = requestBody(fetchMock.mock.calls[0])
      const secondBody = requestBody(fetchMock.mock.calls[1])
      const firstMessages = firstBody.messages as Array<{ role: string }>
      const secondMessages = secondBody.messages as Array<{
        role: string
        content?: string
      }>
      expect(firstMessages.at(-1)?.role).toBe("tool")
      expect(secondMessages.length).toBe(firstMessages.length + 1)
      expect(secondMessages.at(-1)?.role).toBe("user")
      expect(secondBody.reasoning_effort).toBe("high")
      expect(events.map((e) => e.sequence_number)).toEqual(
        events.map((_, i) => i),
      )
      expect(events.at(-1)).toMatchObject({
        type: "response.completed",
        response: {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "TOOL_CHAIN_OK" }],
            },
          ],
        },
      })
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })

  test("retries non-streaming zero-output error once and stops if retry also fails", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      const zeroError = {
        ...chat(),
        choices: [
          {
            index: 0,
            logprobs: null,
            finish_reason: "error",
            message: { role: "assistant", content: null },
          },
        ],
      }
      fetchMock
        .mockResolvedValueOnce(Response.json(zeroError))
        .mockResolvedValueOnce(Response.json(chat()))
      const recovered = await createGeminiResponses({
        model,
        input: "hi",
        reasoning: { effort: "xhigh" },
        stream: false,
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(requestBody(fetchMock.mock.calls[1]).reasoning_effort).toBe("high")
      expect(recovered).toMatchObject({ status: "completed" })

      fetchMock
        .mockResolvedValueOnce(Response.json(zeroError))
        .mockResolvedValueOnce(Response.json(zeroError))
      let failed = false
      try {
        await createGeminiResponses({
          model,
          input: "hi",
          reasoning: { effort: "high" },
          stream: false,
        })
      } catch (error) {
        failed = String(error).includes(
          "Unexpected Gemini finish reason: error",
        )
      }
      expect(failed).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(4)
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })
})

describe("Gemini tool image lifting", () => {
  test("lifts image parts out of tool outputs into a trailing user message", () => {
    const p = {
      model,
      input: [
        { role: "user", content: "Inspect these two screenshots." },
        {
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input: "view1",
        },
        {
          type: "custom_tool_call",
          call_id: "call_2",
          name: "exec",
          input: "view2",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: "img1:" },
            { type: "input_image", image_url: "data:image/png;base64,AAA=" },
          ],
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_2",
          output: "plain text result",
        },
      ],
    } as unknown as ResponsesPayload
    const before = structuredClone(p)
    const { request } = responsesToGeminiChat(p)
    expect(request.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "Inspect these two screenshots." }],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "exec", arguments: '{"input":"view1"}' },
          },
          {
            id: "call_2",
            type: "function",
            function: { name: "exec", arguments: '{"input":"view2"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: [
          { type: "text", text: "img1:" },
          {
            type: "text",
            text: "[Tool call_1 returned 1 image(s); attached in the following user message.]",
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_2",
        content: "plain text result",
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Images returned by Tool call_1:" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAA=" },
          },
        ],
      },
    ])
    expect(p).toEqual(before)
  })

  test("drops oldest historical images first when serialized request exceeds budget", () => {
    const img = (ch: string, size: number) => ({
      type: "image_url" as const,
      image_url: { url: `data:image/png;base64,${ch.repeat(size)}` },
    })
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "turn 1" }, img("A", 1200)],
      },
      { role: "assistant" as const, content: "saw 1" },
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "turn 2" }, img("B", 1200)],
      },
      { role: "assistant" as const, content: "saw 2" },
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "turn 3" }, img("C", 1200)],
      },
    ]
    const before = structuredClone(messages)
    const { messages: trimmed, omitted } = trimHistoricalImagesToBudget(
      messages,
      0,
      2200,
    )
    expect(omitted).toBe(2)
    expect(JSON.stringify(trimmed)).not.toContain("AAAA")
    expect(JSON.stringify(trimmed)).not.toContain("BBBB")
    expect(JSON.stringify(trimmed)).toContain("CCCC")
    expect(JSON.stringify(trimmed)).toContain("Earlier image omitted")
    expect(messages).toEqual(before)
  })
})
