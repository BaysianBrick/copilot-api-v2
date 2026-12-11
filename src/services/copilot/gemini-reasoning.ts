import consola from "consola"
import { randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"

import type { Message } from "./create-chat-completions"
import type { ResponsesOutputMessage } from "./create-responses"
import type {
  ResponsesOutputReasoning,
  ResponsesStreamItem,
} from "./create-responses"

import { unwrapJsonCodeFence } from "./gemini-text-format"

export const GEMINI_OPAQUE_PREFIX = "gemini_opaque:"

export interface SummaryTextPart {
  type: "summary_text"
  text: string
}

export type EventBuilder = (
  type: string,
  fields: Record<string, unknown>,
) => ResponsesStreamItem

export type GeminiOutputReasoning = ResponsesOutputReasoning & {
  status?: string
}

export function encodeGeminiReasoningOpaque(opaque: string): string {
  return `${GEMINI_OPAQUE_PREFIX}${opaque}`
}

export function decodeGeminiReasoningOpaque(
  encrypted: unknown,
): string | undefined {
  if (
    typeof encrypted !== "string"
    || !encrypted.startsWith(GEMINI_OPAQUE_PREFIX)
  ) {
    return undefined
  }
  const raw = encrypted.slice(GEMINI_OPAQUE_PREFIX.length)
  return raw.length > 0 ? raw : undefined
}

export function createReasoningOutputItem(
  text: string,
  status = "completed",
  opaque?: string | null,
): GeminiOutputReasoning {
  return {
    type: "reasoning",
    id: `rs_${randomUUID()}`,
    status,
    summary: text || !opaque ? [{ type: "summary_text", text }] : [],
    ...(opaque && { encrypted_content: encodeGeminiReasoningOpaque(opaque) }),
  }
}

export function attachReasoningOpaqueToOutput(
  context: {
    output: Array<{
      type: string
      id?: string
      status?: string
      summary?: Array<unknown>
      encrypted_content?: string
    }>
    closed: Set<number>
    buildEvent: EventBuilder
  },
  opaque: string,
  status = "completed",
): Array<ResponsesStreamItem> {
  const { output, closed, buildEvent } = context
  const encoded = encodeGeminiReasoningOpaque(opaque)
  const openIndex = output.findIndex(
    (item, idx) => item.type === "reasoning" && !closed.has(idx),
  )
  if (openIndex !== -1) {
    output[openIndex].encrypted_content = encoded
    return []
  }
  const item = createReasoningOutputItem("", status, opaque)
  const index = output.length
  output.push(item)
  closed.add(index)
  return [
    buildEvent("response.output_item.added", {
      output_index: index,
      item: { ...item, status: "in_progress" },
    }),
    buildEvent("response.output_item.done", {
      output_index: index,
      item_id: item.id,
      item,
    }),
  ]
}

export function buildNonStreamingReasoningItem(
  message: {
    reasoning_text?: string | null
    reasoning_opaque?: string | null
  },
  includeReasoning: boolean,
): GeminiOutputReasoning | null {
  const opaque = message.reasoning_opaque ?? undefined
  const reasoningText = includeReasoning ? (message.reasoning_text ?? "") : ""
  if (!reasoningText && !opaque) return null
  return createReasoningOutputItem(reasoningText, "completed", opaque)
}

export function attachReasoningOpaqueToLastAssistant(
  messages: Array<Message>,
  opaque: string,
): boolean {
  const last = messages.at(-1)
  if (last?.role !== "assistant") return false
  last.reasoning_opaque = opaque
  return true
}

export function normalizeGeminiUsage(
  tokens:
    | {
        prompt_tokens: number
        completion_tokens: number
        total_tokens: number
        prompt_tokens_details?: { cached_tokens: number }
        completion_tokens_details?: { reasoning_tokens?: number }
        reasoning_tokens?: number
      }
    | undefined,
) {
  if (!tokens) return undefined
  const reasoningTokens =
    tokens.completion_tokens_details?.reasoning_tokens
    ?? tokens.reasoning_tokens
  return {
    input_tokens: tokens.prompt_tokens,
    output_tokens: tokens.completion_tokens,
    total_tokens: tokens.total_tokens,
    ...(tokens.prompt_tokens_details && {
      input_tokens_details: tokens.prompt_tokens_details,
    }),
    ...(typeof reasoningTokens === "number" && {
      output_tokens_details: { reasoning_tokens: reasoningTokens },
    }),
  }
}

export function hasVisibleGeminiText(
  output: Array<{
    type: string
    content?: Array<unknown>
  }>,
): boolean {
  return output.some(
    (item) =>
      item.type === "message"
      && Array.isArray(item.content)
      && item.content.some(
        (part) =>
          isRecord(part)
          && typeof part.text === "string"
          && part.text.trim().length > 0,
      ),
  )
}

export function appendReasoningDelta(
  context: {
    state: { index: number | undefined }
    output: Array<{ type: string; id?: string; summary?: Array<unknown> }>
    buildEvent: EventBuilder
  },
  delta: string,
): Array<ResponsesStreamItem> {
  const { state, output, buildEvent } = context
  const events: Array<ResponsesStreamItem> = []
  if (state.index === undefined) {
    state.index = output.length
    const item = createReasoningOutputItem("", "in_progress")
    output.push(item)
    events.push(
      buildEvent("response.output_item.added", {
        output_index: state.index,
        item,
      }),
      buildEvent("response.reasoning_summary_part.added", {
        output_index: state.index,
        item_id: item.id,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      }),
    )
  }
  const item = output[state.index]
  const part = (item.summary?.[0] ?? null) as SummaryTextPart | null
  if (item.type !== "reasoning" || !part) {
    throw new Error("Invalid Gemini reasoning state.")
  }
  part.text += delta
  events.push(
    buildEvent("response.reasoning_summary_text.delta", {
      output_index: state.index,
      item_id: item.id,
      summary_index: 0,
      delta,
    }),
  )
  return events
}

export function finalizeReasoningEvents(
  item: ResponsesOutputReasoning,
  outputIndex: number,
  buildEvent: EventBuilder,
): Array<ResponsesStreamItem> {
  const part = (item.summary?.[0] ?? {
    type: "summary_text",
    text: "",
  }) as SummaryTextPart
  const fields = {
    output_index: outputIndex,
    item_id: item.id,
    summary_index: 0,
  }
  return [
    buildEvent("response.reasoning_summary_text.done", {
      ...fields,
      text: part.text,
    }),
    buildEvent("response.reasoning_summary_part.done", {
      ...fields,
      part,
    }),
  ]
}

export function closeReasoningItem(
  context: {
    state: { index: number | undefined; opaque?: string }
    output: Array<{ type: string; status?: string; encrypted_content?: string }>
    closed: Set<number>
    buildEvent: EventBuilder
  },
  status = "completed",
): Array<ResponsesStreamItem> {
  const index = context.state.index
  if (index === undefined || context.closed.has(index)) return []
  const item = context.output[index]
  if (item.type !== "reasoning") return []
  if (context.state.opaque) {
    item.encrypted_content = encodeGeminiReasoningOpaque(context.state.opaque)
    context.state.opaque = undefined
  }
  item.status = status
  context.closed.add(index)
  context.state.index = undefined
  return [
    ...finalizeReasoningEvents(
      item as ResponsesOutputReasoning,
      index,
      context.buildEvent,
    ),
    context.buildEvent("response.output_item.done", {
      output_index: index,
      item_id: (item as ResponsesOutputReasoning).id,
      item,
    }),
  ]
}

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

/**
 * Validate a replayed Responses `reasoning` item without re-injecting its
 * readable summary as an `assistant` message. Replaying reasoning summaries as
 * plain assistant turns creates consecutive assistant messages and primes
 * Gemini to leak internal monologue into visible `delta.content` instead of
 * `reasoning_text`.
 */
export function validateReasoningHistoryItem(
  item: Record<string, unknown>,
): string | undefined {
  const geminiOpaque = decodeGeminiReasoningOpaque(item.encrypted_content)
  if (item.encrypted_content && !geminiOpaque) {
    consola.warn(
      "Gemini history omits non-portable encrypted reasoning; conversation messages and tool history are preserved.",
    )
  }
  if (item.summary === undefined) return geminiOpaque
  if (!Array.isArray(item.summary)) invalid("Invalid reasoning summary.")
  for (const part of item.summary) {
    if (!isRecord(part) || part.type !== "summary_text")
      invalid("Unsupported reasoning summary part.")
    if (typeof part.text !== "string")
      invalid("Expected a string for reasoning summary.")
  }
  return geminiOpaque
}
export function closeMessageItem(
  context: {
    state: { index: number | undefined }
    output: Array<{ type: string; id?: string; status?: string }>
    closed: Set<number>
    expectJson: boolean
    buildEvent: EventBuilder
  },
  status = "completed",
): Array<ResponsesStreamItem> {
  const index = context.state.index
  if (index === undefined || context.closed.has(index)) return []
  const item = context.output[index]
  if (item.type !== "message") return []
  const msg = item as ResponsesOutputMessage
  const first = msg.content[0] as { type: string; text?: string } | undefined
  if (context.expectJson && typeof first?.text === "string") {
    first.text = unwrapJsonCodeFence(first.text)
  }
  item.status = status
  context.closed.add(index)
  context.state.index = undefined
  const fields = { output_index: index, item_id: msg.id }
  return [
    context.buildEvent("response.output_text.done", {
      ...fields,
      content_index: 0,
      text: msg.content[0].text,
    }),
    context.buildEvent("response.content_part.done", {
      ...fields,
      content_index: 0,
      part: msg.content[0],
    }),
    context.buildEvent("response.output_item.done", { ...fields, item: msg }),
  ]
}

export function appendMessageDelta(
  context: {
    state: { index: number | undefined }
    output: Array<{ type: string; id?: string; status?: string }>
    buildEvent: EventBuilder
  },
  delta: string,
): Array<ResponsesStreamItem> {
  const { state, output, buildEvent } = context
  const events: Array<ResponsesStreamItem> = []
  if (state.index === undefined) {
    state.index = output.length
    const item: ResponsesOutputMessage = {
      type: "message",
      id: `msg_${randomUUID()}`,
      role: "assistant",
      status: "in_progress",
      content: [{ type: "output_text", text: "" }],
    }
    output.push(item)
    const fields = {
      output_index: state.index,
      item_id: item.id,
      content_index: 0,
    }
    events.push(
      buildEvent("response.output_item.added", { ...fields, item }),
      buildEvent("response.content_part.added", {
        ...fields,
        part: { type: "output_text", text: "", annotations: [] },
      }),
    )
  }
  const item = output[state.index]
  if (item.type !== "message") {
    throw new Error("Invalid Gemini message state.")
  }
  const msg = item as ResponsesOutputMessage
  msg.content[0].text = (msg.content[0].text ?? "") + delta
  events.push(
    buildEvent("response.output_text.delta", {
      output_index: state.index,
      item_id: msg.id,
      content_index: 0,
      delta,
    }),
  )
  return events
}
