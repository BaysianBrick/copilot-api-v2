import consola from "consola"
import { randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"

import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  ContentPart,
  Message,
} from "./create-chat-completions"
import type {
  ResponsesInputItem,
  ResponsesOutputCustomToolCall,
  ResponsesOutputFunctionCall,
  ResponsesOutputMessage,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStreamItem,
} from "./create-responses"
import type { GeminiOutputReasoning } from "./gemini-reasoning"

import { createViaChatCompletions } from "./create-chat-completions"
import { adaptPlaintextAgentContent } from "./create-responses"
import {
  appendReasoningDelta,
  appendReasoningSummary,
  createReasoningOutputItem,
  finalizeReasoningEvents,
  hasVisibleGeminiText,
  normalizeGeminiUsage,
} from "./gemini-reasoning"
import {
  buildStreamRetry,
  isZeroOutputErrorResponse,
  retryNonStreamingAtLowerEffort,
  streamWithZeroOutputRetry,
} from "./gemini-retry"
import {
  adaptGeminiTextFormat,
  adaptGeminiToolChoice,
  unwrapJsonCodeFence,
} from "./gemini-text-format"
import {
  fitGeminiRequestBody,
  liftToolImagesToUserMessages,
} from "./gemini-tool-images"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

function invalid(message: string): never {
  throw new HTTPError(
    message,
    Response.json(
      { error: { type: "invalid_request_error", message } },
      { status: 400 },
    ),
  )
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(`Expected a string for ${field}.`)
  return value
}

interface ToolIdentity {
  name: string
  namespace?: string
  custom?: boolean
}
type OutputItem =
  | ResponsesOutputMessage
  | ResponsesOutputFunctionCall
  | GeminiOutputReasoning
  | ResponsesOutputCustomToolCall
type Tokens = ChatCompletionResponse["usage"]
type ToolDelta = NonNullable<
  ChatCompletionChunk["choices"][number]["delta"]["tool_calls"]
>[number]

class ToolAdapter {
  identities = new Map<string, ToolIdentity>()
  tools: NonNullable<ChatCompletionsPayload["tools"]> = []

  add(items: unknown, namespace?: string, namespaceDescription?: string): void {
    if (items === undefined) return
    if (!Array.isArray(items)) invalid("Expected an array of tools.")
    for (const item of items) {
      if (!isRecord(item)) invalid("Invalid tool definition.")
      if (item.type === "namespace" && namespace === undefined) {
        this.add(
          item.tools,
          text(item.name, "namespace"),
          typeof item.description === "string" ? item.description : undefined,
        )
      } else {
        this.addFunction(item, namespace, namespaceDescription)
      }
    }
  }

  private addFunction(
    item: Record<string, unknown>,
    namespace?: string,
    namespaceDescription?: string,
  ): void {
    if (item.type !== "function" && item.type !== "custom") {
      invalid(
        `Gemini Responses does not support tool type ${String(item.type)}.`,
      )
    }
    if (item.strict === true) {
      invalid(
        "Gemini Responses cannot guarantee strict tool schemas; strict:true is unsupported.",
      )
    }
    const name = text(item.name, "tool name")
    const wireName = namespace ? `${namespace}__${name}` : name
    const previous = this.identities.get(wireName)
    if (
      !/^[\w-]{1,64}$/.test(wireName)
      || (previous
        && (previous.name !== name
          || previous.namespace !== namespace
          || Boolean(previous.custom) !== (item.type === "custom")))
    ) {
      invalid(`Invalid or duplicate Gemini tool name: ${wireName}.`)
    }
    const parameters =
      item.type === "custom" ?
        {
          type: "object",
          properties: { input: { type: "string" } },
          required: ["input"],
          additionalProperties: false,
        }
      : item.parameters
    if (!isRecord(parameters)) invalid(`Missing parameters for ${name}.`)
    const description = toolDescription(item, namespaceDescription)
    this.identities.set(wireName, {
      name,
      ...(namespace && { namespace }),
      ...(item.type === "custom" && { custom: true }),
    })
    const tool: NonNullable<ChatCompletionsPayload["tools"]>[number] = {
      type: "function",
      function: {
        name: wireName,
        ...(description !== undefined && { description }),
        parameters,
      },
    }
    const index = this.tools.findIndex(
      (existing) => existing.function.name === wireName,
    )
    if (index === -1) this.tools.push(tool)
    else this.tools[index] = tool
  }
}

function toolDescription(
  item: Record<string, unknown>,
  namespaceDescription?: string,
): string | undefined {
  const parts = [
    namespaceDescription,
    typeof item.description === "string" ? item.description : undefined,
  ].filter((part): part is string => part !== undefined)
  return parts.length > 0 ? parts.join("\n\n") : undefined
}

function messageContent(value: unknown): Array<ContentPart> {
  if (typeof value === "string") return [{ type: "text", text: value }]
  if (!Array.isArray(value)) invalid("Invalid message content.")
  return value.map((part: unknown): ContentPart => {
    if (!isRecord(part)) invalid("Invalid message content part.")
    if (part.type === "input_text" || part.type === "output_text") {
      return { type: "text", text: text(part.text, "message text") }
    }
    if (part.type === "input_image") {
      return {
        type: "image_url",
        image_url: { url: text(part.image_url, "image URL") },
      }
    }
    return invalid(`Unsupported Gemini content type: ${String(part.type)}.`)
  })
}

function appendInput(
  item: unknown,
  messages: Array<Message>,
  tools: ToolAdapter,
): void {
  if (!isRecord(item)) invalid("Invalid Responses input item.")
  if (appendCodexNotification(item, messages)) return
  switch (item.type) {
    case "additional_tools": {
      tools.add(item.tools)
      break
    }
    case "namespace": {
      tools.add([item])
      break
    }
    case "function_call":
    case "custom_tool_call": {
      const name = text(item.name, "function name")
      const qualified =
        typeof item.namespace === "string" ? `${item.namespace}__${name}` : name
      const call = {
        id: text(item.call_id, "call_id"),
        type: "function" as const,
        function: {
          name: qualified,
          arguments: inputArguments(item),
        },
      }
      const last = messages.at(-1)
      if (last?.role === "assistant")
        last.tool_calls = [...(last.tool_calls ?? []), call]
      else
        messages.push({ role: "assistant", content: null, tool_calls: [call] })
      break
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      messages.push({
        role: "tool",
        tool_call_id: text(item.call_id, "call_id"),
        content: toolOutputContent(item.output),
      })
      break
    }
    case "reasoning": {
      appendReasoningSummary(item, messages)
      break
    }
    case undefined:
    case "message": {
      messages.push(inputMessage(item))
      break
    }
    default: {
      invalid(`Unsupported Gemini input type: ${String(item.type)}.`)
    }
  }
}

function toolOutputContent(value: unknown): string | Array<ContentPart> {
  return typeof value === "string" ? value : messageContent(value)
}

function appendCodexNotification(
  item: Record<string, unknown>,
  messages: Array<Message>,
): boolean {
  if (item.type === "agent_message") {
    appendAgentMessage(item, messages)
    return true
  }
  if (
    item.type !== "function_call_output"
    || item.call_id !== undefined
    || item.namespace !== "codex_tui"
    || item.name !== "send_message_to_thread"
    || typeof item.id !== "string"
    || !item.id.startsWith("fco_")
  )
    return false
  messages.push({
    role: "user",
    content: `Codex thread notification (codex_tui.send_message_to_thread):\n${text(item.output, "thread notification")}`,
  })
  return true
}

function appendAgentMessage(
  item: Record<string, unknown>,
  messages: Array<Message>,
): void {
  if (
    Array.isArray(item.content)
    && item.content.some(
      (part: unknown) => isRecord(part) && part.type === "encrypted_content",
    )
  ) {
    invalid(
      "Gemini cannot replay opaque encrypted agent content; supply a plaintext agent message.",
    )
  }
  const identity = {
    author: text(item.author, "agent author"),
    recipient: text(item.recipient, "agent recipient"),
  }
  messages.push({
    role: "user",
    content: [
      {
        type: "text",
        text: `Codex agent message ${JSON.stringify(identity)}:`,
      },
      ...messageContent(item.content),
    ],
  })
}

function inputMessage(item: Record<string, unknown>): Message {
  const role = item.role
  if (
    role !== "user"
    && role !== "assistant"
    && role !== "system"
    && role !== "developer"
  ) {
    invalid(`Unsupported Gemini message role: ${String(role)}.`)
  }
  const content = messageContent(item.content)
  return {
    role: role === "developer" ? "system" : role,
    // Copilot's Gemini backend silently ignores assistant text-part arrays.
    // Keep assistant answers as strings so previous turns remain visible.
    content:
      role === "assistant" && content.every((part) => part.type === "text") ?
        content.map((part) => part.text).join("\n")
      : content,
  }
}

function inputArguments(item: Record<string, unknown>): string {
  return item.type === "custom_tool_call" ?
      JSON.stringify({ input: text(item.input, "custom input") })
    : text(item.arguments, "arguments")
}

function validateRequest(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) invalid("Expected a Responses request object.")
  if (
    raw.previous_response_id
    || raw.background === true
    || raw.store === true
  ) {
    invalid(
      "Gemini Responses requires full input history and synchronous execution.",
    )
  }
  return raw
}

export function responsesToGeminiChat(payload: ResponsesPayload) {
  const raw = validateRequest(payload)
  const outputFormat = adaptGeminiTextFormat(raw)
  const tools = new ToolAdapter()
  const messages: Array<Message> = []
  const systemParts: Array<string> = []
  if (payload.instructions) systemParts.push(payload.instructions)
  if (outputFormat.schemaInstruction)
    systemParts.push(outputFormat.schemaInstruction)
  if (systemParts.length > 0)
    messages.push({ role: "system", content: systemParts.join("\n\n") })
  const input: unknown =
    typeof payload.input === "string" ?
      [{ role: "user", content: payload.input }]
    : payload.input
  if (!Array.isArray(input)) invalid("Expected a string or array input.")
  const compatibleInput = adaptPlaintextAgentContent(
    input as Array<ResponsesInputItem>,
  )
  for (const item of compatibleInput) appendInput(item, messages, tools)
  // Historical additional_tools may redeclare or update a tool. The current
  // request's tools are authoritative over those older declarations.
  tools.add(raw.tools)
  const request: ChatCompletionsPayload = {
    model: payload.model,
    messages: liftToolImagesToUserMessages(messages),
    stream: payload.stream,
    max_tokens: payload.max_output_tokens,
    reasoning_effort: payload.reasoning?.effort,
    ...(outputFormat.responseFormat && {
      response_format: outputFormat.responseFormat,
    }),
    ...(tools.tools.length > 0 && { tools: tools.tools }),
    ...(payload.parallel_tool_calls !== undefined && {
      parallel_tool_calls: payload.parallel_tool_calls,
    }),
  }
  const adaptedToolChoice = adaptGeminiToolChoice(
    raw.tool_choice,
    tools.tools.length > 0,
  )
  if (adaptedToolChoice !== undefined) request.tool_choice = adaptedToolChoice
  return {
    request: fitGeminiRequestBody(request),
    identities: tools.identities,
    expectJson: outputFormat.expectJson === true,
  }
}

function result(
  base: Pick<ResponsesResult, "id" | "model" | "created_at">,
  output: Array<OutputItem>,
  completion: { finish: string; tokens?: Tokens },
): ResponsesResult {
  const hasTools = output.some(
    (item) => item.type === "function_call" || item.type === "custom_tool_call",
  )
  const finish =
    completion.finish === "function_call" && hasTools ?
      "tool_calls"
    : completion.finish
  const reasons: Record<string, string> = {
    length: "max_output_tokens",
    content_filter: "content_filter",
  }
  if (!["content_filter", "length", "stop", "tool_calls"].includes(finish)) {
    throw new Error(`Unexpected Gemini finish reason: ${completion.finish}.`)
  }
  if (finish === "tool_calls" && !hasTools) {
    throw new Error("Gemini ended with tool_calls but returned no tools.")
  }
  if (finish === "stop" && !hasTools && !hasVisibleGeminiText(output)) {
    throw new Error(
      "Gemini returned an empty response with finish_reason stop.",
    )
  }
  const reason = reasons[finish]
  return {
    ...base,
    object: "response",
    output,
    status: reason ? "incomplete" : "completed",
    usage: normalizeGeminiUsage(completion.tokens),
    incomplete_details: reason ? { reason } : null,
  }
}

function completedTool(
  item: ResponsesOutputFunctionCall,
  custom: boolean,
): OutputItem {
  if (!custom) return item
  const parsed: unknown = JSON.parse(item.arguments)
  if (!isRecord(parsed))
    throw new Error("Invalid Gemini custom tool arguments.")
  const { arguments: _arguments, ...rest } = item
  return {
    ...rest,
    type: "custom_tool_call",
    input: text(parsed.input, "custom tool input"),
  }
}

function toolIdentity(
  identities: Map<string, ToolIdentity>,
  name: string,
): ToolIdentity {
  const identity = identities.get(name)
  if (!identity) throw new Error(`Gemini returned an unknown tool: ${name}.`)
  return identity
}

export interface GeminiOutputOptions {
  expectJson?: boolean
  includeReasoning?: boolean
}

export function geminiChatToResponse(
  chat: ChatCompletionResponse,
  identities: Map<string, ToolIdentity>,
  options: boolean | GeminiOutputOptions = false,
): ResponsesResult {
  const expectJson =
    typeof options === "boolean" ? options : options.expectJson === true
  const includeReasoning =
    typeof options === "boolean" ? true : options.includeReasoning !== false
  if (chat.choices.length === 0)
    throw new Error("Gemini returned no completion choice.")
  const choice = chat.choices[0]
  const output: Array<OutputItem> = []
  if (includeReasoning && choice.message.reasoning_text) {
    output.push(createReasoningOutputItem(choice.message.reasoning_text))
  }
  if (choice.message.content) {
    const normalizedText =
      expectJson ?
        unwrapJsonCodeFence(choice.message.content)
      : choice.message.content
    output.push({
      type: "message",
      id: `msg_${randomUUID()}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: normalizedText }],
    })
  }
  for (const call of choice.message.tool_calls ?? []) {
    const identity = toolIdentity(identities, call.function.name)
    output.push(
      completedTool(
        {
          type: "function_call",
          id: `fc_${randomUUID()}`,
          call_id: call.id,
          name: identity.name,
          ...(identity.namespace && { namespace: identity.namespace }),
          arguments: call.function.arguments,
          status: "completed",
        },
        identity.custom === true,
      ),
    )
  }
  const response = result(
    { model: chat.model, id: `resp_${randomUUID()}`, created_at: chat.created },
    output,
    { finish: choice.finish_reason, tokens: chat.usage },
  )
  for (const item of output)
    item.status = response.status === "incomplete" ? "incomplete" : "completed"
  return response
}

class StreamAdapter {
  private sequence = 0
  private reasoningState: { index: number | undefined } = { index: undefined }
  private messageIndex: number | undefined
  private calls = new Map<number, number>()
  private customCalls = new Set<number>()
  private output: Array<OutputItem> = []
  private finish: string | null = null
  private tokens: Tokens
  private base: Pick<ResponsesResult, "id" | "model" | "created_at">
  private identities: Map<string, ToolIdentity>
  private expectJson: boolean
  private includeReasoning: boolean

  constructor(
    model: string,
    identities: Map<string, ToolIdentity>,
    options: GeminiOutputOptions = {},
  ) {
    this.identities = identities
    this.expectJson = options.expectJson === true
    this.includeReasoning = options.includeReasoning !== false
    this.base = {
      model,
      id: `resp_${randomUUID()}`,
      created_at: Math.floor(Date.now() / 1000),
    }
  }

  event(type: string, fields: Record<string, unknown>): ResponsesStreamItem {
    return {
      event: type,
      data: JSON.stringify({
        type,
        sequence_number: this.sequence++,
        ...fields,
      }),
    }
  }

  start(): Array<ResponsesStreamItem> {
    const response = {
      ...this.base,
      object: "response",
      status: "in_progress",
      output: [],
    }
    return [
      this.event("response.created", { response }),
      this.event("response.in_progress", { response }),
    ]
  }

  ingest(data: string): Array<ResponsesStreamItem> {
    const chunk = JSON.parse(data) as ChatCompletionChunk & {
      error?: { message?: string }
    }
    if (chunk.error)
      throw new Error(chunk.error.message ?? "Gemini stream failed.")
    if (!Array.isArray(chunk.choices))
      throw new Error("Invalid Gemini stream chunk.")
    if (chunk.usage) this.tokens = chunk.usage
    if (chunk.choices.length === 0) return []
    const choice = chunk.choices[0]
    if (choice.finish_reason) this.finish = choice.finish_reason
    const events: Array<ResponsesStreamItem> = []
    if (this.includeReasoning && choice.delta.reasoning_text) {
      events.push(
        ...appendReasoningDelta(
          {
            state: this.reasoningState,
            output: this.output,
            buildEvent: (type, fields) => this.event(type, fields),
          },
          choice.delta.reasoning_text,
        ),
      )
    }
    if (choice.delta.content) events.push(...this.message(choice.delta.content))
    for (const call of choice.delta.tool_calls ?? [])
      events.push(...this.tool(call))
    return events
  }

  private message(delta: string): Array<ResponsesStreamItem> {
    const events: Array<ResponsesStreamItem> = []
    if (this.messageIndex === undefined) {
      this.messageIndex = this.output.length
      const item: ResponsesOutputMessage = {
        type: "message",
        id: `msg_${randomUUID()}`,
        role: "assistant",
        status: "in_progress",
        content: [{ type: "output_text", text: "" }],
      }
      this.output.push(item)
      const fields = {
        output_index: this.messageIndex,
        item_id: item.id,
        content_index: 0,
      }
      events.push(
        this.event("response.output_item.added", { ...fields, item }),
        this.event("response.content_part.added", {
          ...fields,
          part: { type: "output_text", text: "", annotations: [] },
        }),
      )
    }
    const item = this.output[this.messageIndex]
    if (item.type !== "message")
      throw new Error("Invalid Gemini message state.")
    item.content[0].text = (item.content[0].text ?? "") + delta
    events.push(
      this.event("response.output_text.delta", {
        output_index: this.messageIndex,
        item_id: item.id,
        content_index: 0,
        delta,
      }),
    )
    return events
  }

  private tool(call: ToolDelta): Array<ResponsesStreamItem> {
    const events: Array<ResponsesStreamItem> = []
    let index = this.calls.get(call.index)
    if (index === undefined) {
      if (!call.id || !call.function?.name)
        throw new Error("Gemini tool call is missing a name or ID.")
      const identity = toolIdentity(this.identities, call.function.name)
      const item: ResponsesOutputFunctionCall = {
        type: "function_call",
        id: `fc_${randomUUID()}`,
        call_id: call.id,
        name: identity.name,
        ...(identity.namespace && { namespace: identity.namespace }),
        arguments: "",
        status: "in_progress",
      }
      index = this.output.length
      this.output.push(item)
      this.calls.set(call.index, index)
      if (identity.custom) this.customCalls.add(index)
      events.push(
        this.event("response.output_item.added", {
          output_index: index,
          item:
            identity.custom ?
              {
                ...item,
                type: "custom_tool_call",
                arguments: undefined,
                input: "",
              }
            : item,
        }),
      )
    }
    const item = this.output[index]
    if (item.type !== "function_call")
      throw new Error("Invalid Gemini tool state.")
    if (call.function?.arguments) {
      item.arguments += call.function.arguments
      if (!this.customCalls.has(index))
        events.push(
          this.event("response.function_call_arguments.delta", {
            output_index: index,
            item_id: item.id,
            delta: call.function.arguments,
          }),
        )
    }
    return events
  }

  complete(): Array<ResponsesStreamItem> {
    if (!this.finish)
      throw new Error("Gemini stream ended without a finish reason.")
    // Validate the terminal state before marking any tool or message complete.
    const response = result(this.base, this.output, {
      finish: this.finish,
      tokens: this.tokens,
    })
    const events: Array<ResponsesStreamItem> = []
    for (const [index, original] of this.output.entries()) {
      const item =
        original.type === "function_call" ?
          completedTool(original, this.customCalls.has(index))
        : original
      this.output[index] = item
      item.status =
        response.status === "incomplete" ? "incomplete" : "completed"
      const fields = { output_index: index, item_id: item.id }
      switch (item.type) {
        case "message": {
          if (this.expectJson && typeof item.content[0]?.text === "string") {
            item.content[0].text = unwrapJsonCodeFence(item.content[0].text)
          }
          events.push(
            this.event("response.output_text.done", {
              ...fields,
              content_index: 0,
              text: item.content[0].text,
            }),
            this.event("response.content_part.done", {
              ...fields,
              content_index: 0,
              part: item.content[0],
            }),
          )

          break
        }
        case "reasoning": {
          events.push(
            ...finalizeReasoningEvents(item, index, (type, evFields) =>
              this.event(type, evFields),
            ),
          )

          break
        }
        case "function_call": {
          events.push(
            this.event("response.function_call_arguments.done", {
              ...fields,
              arguments: item.arguments,
            }),
          )

          break
        }
        default: {
          events.push(
            this.event("response.custom_tool_call_input.delta", {
              ...fields,
              delta: item.input,
            }),
            this.event("response.custom_tool_call_input.done", {
              ...fields,
              input: item.input,
            }),
          )
        }
      }
      events.push(this.event("response.output_item.done", { ...fields, item }))
    }
    events.push(
      this.event(
        response.status === "incomplete" ?
          "response.incomplete"
        : "response.completed",
        { response },
      ),
    )
    return events
  }

  failed(error: unknown): ResponsesStreamItem {
    consola.error("Gemini Responses stream failed:", error)
    return this.event("response.failed", {
      response: {
        ...this.base,
        object: "response",
        status: "failed",
        output: this.output,
        usage: normalizeGeminiUsage(this.tokens),
        error: {
          code: "upstream_error",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    })
  }

  isRetryableZeroOutputError(): boolean {
    return (
      (this.finish === "error" || this.finish === null)
      && this.output.every((item) => item.type === "reasoning")
    )
  }

  resetAttempt(): void {
    this.reasoningState.index = undefined
    this.finish = null
    this.tokens = undefined
  }
}

export function geminiChatStream(
  stream: AsyncIterable<ResponsesStreamItem>,
  model: string,
  identities: Map<string, ToolIdentity>,
): AsyncGenerator<ResponsesStreamItem> {
  return streamWithZeroOutputRetry(stream, new StreamAdapter(model, identities))
}

export async function createGeminiResponses(
  payload: ResponsesPayload,
  headers?: Record<string, string>,
) {
  const { request, identities, expectJson } = responsesToGeminiChat(payload)
  const options: GeminiOutputOptions = {
    expectJson,
    includeReasoning: payload.reasoning?.summary !== "none",
  }
  const chat = await createViaChatCompletions(request, headers)
  if ("choices" in chat) {
    if (isZeroOutputErrorResponse(chat)) {
      const retryChat = await retryNonStreamingAtLowerEffort(request, headers)
      if (retryChat) return geminiChatToResponse(retryChat, identities, options)
    }
    return geminiChatToResponse(chat, identities, options)
  }
  return streamWithZeroOutputRetry(
    chat,
    new StreamAdapter(payload.model, identities, options),
    buildStreamRetry(request, headers),
  )
}
