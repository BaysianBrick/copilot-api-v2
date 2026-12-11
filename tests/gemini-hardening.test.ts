import { describe, expect, spyOn, test } from "bun:test"

import type { ChatCompletionResponse } from "~/services/copilot/create-chat-completions"
import type { ResponsesPayload } from "~/services/copilot/create-responses"

import { state } from "~/lib/state"
import { adaptResponsesPayloadForCopilot } from "~/services/copilot/create-responses"
import { encodeGeminiReasoningOpaque } from "~/services/copilot/gemini-reasoning"
import {
  createGeminiResponses,
  geminiChatToResponse,
  responsesToGeminiChat,
} from "~/services/copilot/gemini-responses"
import { createGeminiChatWithModelRetry } from "~/services/copilot/gemini-retry"
import { trimHistoricalImagesToBudget } from "~/services/copilot/gemini-tool-images"

const model = "gemini-4-neon"
const sseResponse = (items: Array<unknown>) =>
  new Response(
    items
      .map((item) => `data: ${JSON.stringify(item)}\n\n`)
      .join("")
      .concat("data: [DONE]\n\n"),
    { headers: { "content-type": "text/event-stream" } },
  )
const modelNotSupportedResponse = () =>
  Response.json(
    {
      error: {
        message: "The requested model is not supported.",
        type: "invalid_request_error",
        code: "model_not_supported",
        param: "model",
      },
    },
    { status: 400 },
  )
const chat = (): ChatCompletionResponse => ({
  id: "chat_1",
  model,
  object: "chat.completion",
  created: 123,
  choices: [
    {
      index: 0,
      logprobs: null,
      finish_reason: "stop",
      message: { role: "assistant", content: "OK" },
    },
  ],
})

describe("Gemini image handling", () => {
  test("lifts tool images with adjacent short labels into a trailing user message", () => {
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
          { type: "text", text: "img1:" },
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

describe("Gemini compatibility hardening", () => {
  test("aliases over-64-char tool names deterministically and restores them on output", () => {
    const longName =
      "mcp__very_long_server_name__some_extremely_long_tool_function_name_123"
    const p = {
      model,
      tools: [
        {
          type: "function",
          name: longName,
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
      tool_choice: { type: "function", name: longName },
      input: [
        { role: "user", content: "call it" },
        {
          type: "function_call",
          call_id: "c1",
          name: longName,
          arguments: '{"q":"a"}',
        },
        { type: "function_call_output", call_id: "c1", output: "ok" },
      ],
    } as unknown as ResponsesPayload
    const { request, identities } = responsesToGeminiChat(p)
    const wireName = request.tools?.[0].function.name ?? ""
    expect(wireName.length).toBeLessThanOrEqual(64)
    expect(request.tool_choice).toEqual({
      type: "function",
      function: { name: wireName },
    })
    expect(request.messages[1].tool_calls?.[0].function.name).toBe(wireName)
    const response = chat()
    response.choices[0].message.tool_calls = [
      {
        id: "c2",
        type: "function",
        function: { name: wireName, arguments: '{"q":"b"}' },
      },
    ]
    response.choices[0].finish_reason = "tool_calls"
    const converted = geminiChatToResponse(response, identities)
    expect(
      converted.output.find((item) => item.type === "function_call"),
    ).toMatchObject({
      name: longName,
    })
  })

  test("strips consumed encrypted agent_message content when continuing GPT history on Gemini", () => {
    const p = {
      model,
      input: [
        { role: "user", content: "Start" },
        {
          type: "agent_message",
          author: "/root/worker",
          recipient: "/root",
          content: [
            { type: "input_text", text: "Worker summary" },
            {
              type: "encrypted_content",
              encrypted_content: `gAAAAA${"x".repeat(120)}`,
            },
          ],
        },
        { role: "assistant", content: "Already processed worker report." },
        { role: "user", content: "Continue on Gemini." },
      ],
    } as unknown as ResponsesPayload
    const { request } = responsesToGeminiChat(p)
    expect(JSON.stringify(request)).toContain("Worker summary")
    expect(JSON.stringify(request)).not.toContain("gAAAAA")
  })

  test("forwards reasoning_tokens into Responses output_tokens_details", () => {
    const response = chat()
    response.usage = {
      prompt_tokens: 44,
      completion_tokens: 119,
      total_tokens: 163,
      prompt_tokens_details: { cached_tokens: 10 },
      reasoning_tokens: 107,
    }
    const converted = geminiChatToResponse(response, new Map())
    expect(converted.usage).toEqual({
      input_tokens: 44,
      output_tokens: 119,
      total_tokens: 163,
      input_tokens_details: { cached_tokens: 10 },
      output_tokens_details: { reasoning_tokens: 107 },
    })
  })

  test("keeps leading developer/system messages as system but maps mid-conversation ones to user to preserve Gemini prompt cache", () => {
    const { request } = responsesToGeminiChat({
      model,
      instructions: "Top instructions.",
      input: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "Initial developer policy." }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Run a long command." }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Running." }],
        },
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: "<command_sessions>12345: running</command_sessions>",
            },
          ],
        },
        {
          type: "message",
          role: "system",
          content: [
            { type: "input_text", text: "Mid-conversation system note." },
          ],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Check status." }],
        },
      ],
    })
    expect(request.messages.map((m) => m.role)).toEqual([
      "system",
      "system",
      "user",
      "assistant",
      "user",
      "user",
      "user",
    ])
    expect(JSON.stringify(request.messages[4])).toContain("12345: running")
    expect(JSON.stringify(request.messages[5])).toContain(
      "Mid-conversation system note.",
    )
  })

  test("folds mid-conversation developer/agent notifications into preceding tool output to avoid tool->user cache reset", () => {
    const { request } = responsesToGeminiChat({
      model,
      instructions: "Top instructions.",
      input: [
        { role: "user", content: "Run check." },
        {
          type: "custom_tool_call",
          call_id: "call_1",
          name: "exec",
          input: "ls",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_1",
          output: [{ type: "input_text", text: "file_a.py" }],
        },
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: "<command_sessions>\n111: running\n</command_sessions>",
            },
          ],
        },
        {
          type: "agent_message",
          author: "/root/worker",
          recipient: "/root",
          content: [{ type: "input_text", text: "Worker finished." }],
        },
      ],
    } as unknown as ResponsesPayload)
    expect(request.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
    ])
    const toolContent = JSON.stringify(request.messages[3].content)
    expect(toolContent).toContain("file_a.py")
    expect(toolContent).toContain("111: running")
    expect(toolContent).toContain("Codex agent message")
    expect(toolContent).toContain("Worker finished.")
  })
})

describe("Gemini empty finish_reason=stop recovery", () => {
  test("retries once with continuation_turn when trailing-tool stream ends with empty finish_reason=stop", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock
        .mockResolvedValueOnce(
          sseResponse([
            {
              choices: [
                {
                  index: 0,
                  delta: { reasoning_text: "Silent thought." },
                  finish_reason: null,
                },
              ],
            },
            {
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            },
          ]),
        )
        .mockResolvedValueOnce(
          sseResponse([
            {
              choices: [
                {
                  index: 0,
                  delta: { content: "Recovered after empty stop." },
                  finish_reason: "stop",
                },
              ],
            },
          ]),
        )
      const stream = (await createGeminiResponses({
        model,
        stream: true,
        reasoning: { effort: "high" },
        input: [
          { role: "user", content: "Wait and report." },
          {
            type: "function_call",
            call_id: "c_sleep",
            name: "sleep",
            arguments: '{"duration_ms":60000}',
          },
          {
            type: "function_call_output",
            call_id: "c_sleep",
            output: "Sleep completed.",
          },
        ],
        tools: [
          {
            type: "function",
            name: "sleep",
            parameters: { type: "object", properties: {} },
          },
        ],
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const rawBody = fetchMock.mock.calls[1]?.[1]?.body
      const retryBody = JSON.parse(
        typeof rawBody === "string" ? rawBody : "{}",
      ) as { messages?: Array<{ role: string; content: string }> }
      expect(retryBody.messages?.at(-1)).toMatchObject({ role: "user" })
      expect(events.at(-1)).toMatchObject({
        type: "response.completed",
      })
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })
})

describe("Gemini transient model_not_supported retry", () => {
  test("retries once after short backoff on transient 400 model_not_supported and does not retry unrelated 400s", async () => {
    const savedToken = state.copilotToken
    const savedModels = state.models
    state.copilotToken = "fixture-token"
    state.models = undefined
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock
        .mockResolvedValueOnce(modelNotSupportedResponse())
        .mockResolvedValueOnce(Response.json(chat()))
      const recovered = await createGeminiChatWithModelRetry(
        {
          model,
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        },
        undefined,
        5,
      )
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect("choices" in recovered).toBe(true)

      fetchMock.mockClear()
      fetchMock.mockResolvedValueOnce(
        Response.json(
          {
            error: {
              message: "invalid request body",
              code: "invalid_request_body",
            },
          },
          { status: 400 },
        ),
      )
      let caught = false
      try {
        await createGeminiChatWithModelRetry(
          {
            model,
            stream: false,
            messages: [{ role: "user", content: "hi" }],
          },
          undefined,
          5,
        )
      } catch {
        caught = true
      }
      expect(caught).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken, models: savedModels })
    }
  })
})

describe("Gemini reasoning_opaque thought signature roundtrip", () => {
  test("persists delta.reasoning_opaque in reasoning.encrypted_content and replays it on the assistant turn", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock.mockResolvedValueOnce(
        sseResponse([
          {
            choices: [
              {
                index: 0,
                delta: { reasoning_text: "Checking tool." },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_sig",
                      type: "function",
                      function: { name: "lookup", arguments: '{"k":"v"}' },
                    },
                  ],
                  reasoning_opaque: "SIG_TOKEN_ABC123",
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ]),
      )
      const stream = (await createGeminiResponses({
        model,
        stream: true,
        input: "Look up k.",
        tools: [
          {
            type: "function",
            name: "lookup",
            parameters: {
              type: "object",
              properties: { k: { type: "string" } },
            },
          },
        ],
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      const completed = events.find((e) => e.type === "response.completed")
      const output = (
        completed?.response as {
          output?: Array<{
            type: string
            summary?: Array<{ type: string; text: string }>
            encrypted_content?: string
          }>
        }
      ).output
      const reasoningItems =
        output?.filter((item) => item.type === "reasoning") ?? []
      expect(reasoningItems).toHaveLength(1)
      expect(reasoningItems[0]).toMatchObject({
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Checking tool." }],
        encrypted_content: "gemini_opaque:SIG_TOKEN_ABC123",
      })

      // Replaying that response output on the next Gemini turn attaches reasoning_opaque to the assistant message
      const replayed = responsesToGeminiChat({
        model,
        input: [
          { role: "user", content: "Look up k." },
          ...(output as unknown as Array<Record<string, unknown>>),
          { type: "function_call_output", call_id: "call_sig", output: "val" },
        ] as unknown as ResponsesPayload["input"],
        tools: [
          {
            type: "function",
            name: "lookup",
            parameters: {
              type: "object",
              properties: { k: { type: "string" } },
            },
          },
        ],
      })
      expect(replayed.request.messages[1]).toMatchObject({
        role: "assistant",
        reasoning_opaque: "SIG_TOKEN_ABC123",
      })

      // Switching to GPT strips foreign gemini_opaque encrypted_content safely
      const gptPayload = adaptResponsesPayloadForCopilot({
        model: "gpt-6.1-sol",
        input: [
          {
            type: "reasoning",
            encrypted_content: encodeGeminiReasoningOpaque("SIG_TOKEN_ABC123"),
            summary: [{ type: "summary_text", text: "Checking tool." }],
          },
          { role: "user", content: "Continue on GPT." },
        ],
      })
      expect(JSON.stringify(gptPayload)).not.toContain("gemini_opaque:")
      expect(JSON.stringify(gptPayload)).toContain("Checking tool.")
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })

  test("still emits reasoning_opaque when it arrives on a trailing chunk after content", async () => {
    const savedToken = state.copilotToken
    state.copilotToken = "fixture-token"
    const fetchMock = spyOn(globalThis, "fetch")
    fetchMock.mockClear()
    try {
      fetchMock.mockResolvedValueOnce(
        sseResponse([
          {
            choices: [
              {
                index: 0,
                delta: { reasoning_text: "Thinking." },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: { content: "Answer." },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: { reasoning_opaque: "LATE_SIG_999" },
                finish_reason: "stop",
              },
            ],
          },
        ]),
      )
      const stream = (await createGeminiResponses({
        model,
        stream: true,
        input: "Question.",
      })) as AsyncIterable<{ data?: string }>
      const events: Array<Record<string, unknown>> = []
      for await (const event of stream) {
        events.push(JSON.parse(event.data ?? "{}") as Record<string, unknown>)
      }
      const completed = events.find((e) => e.type === "response.completed")
      const output = (
        completed?.response as {
          output?: Array<{ type: string; encrypted_content?: string }>
        }
      ).output
      expect(
        output?.some(
          (item) => item.encrypted_content === "gemini_opaque:LATE_SIG_999",
        ),
      ).toBe(true)
    } finally {
      fetchMock.mockRestore()
      Object.assign(state, { copilotToken: savedToken })
    }
  })
})
