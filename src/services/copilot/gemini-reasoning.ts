import consola from "consola"
import { randomUUID } from "node:crypto"

import { HTTPError } from "~/lib/error"

import type {
  ResponsesOutputReasoning,
  ResponsesStreamItem,
} from "./create-responses"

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

export function createReasoningOutputItem(
  text: string,
  status = "completed",
): GeminiOutputReasoning {
  return {
    type: "reasoning",
    id: `rs_${randomUUID()}`,
    status,
    summary: [{ type: "summary_text", text }],
  }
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
    state: { index: number | undefined }
    output: Array<{ type: string; status?: string }>
    closed: Set<number>
    buildEvent: EventBuilder
  },
  status = "completed",
): Array<ResponsesStreamItem> {
  const index = context.state.index
  if (index === undefined || context.closed.has(index)) return []
  const item = context.output[index]
  if (item.type !== "reasoning") return []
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
): void {
  if (item.encrypted_content)
    consola.warn(
      "Gemini history omits non-portable encrypted reasoning; conversation messages and tool history are preserved.",
    )
  if (item.summary === undefined) return
  if (!Array.isArray(item.summary)) invalid("Invalid reasoning summary.")
  for (const part of item.summary) {
    if (!isRecord(part) || part.type !== "summary_text")
      invalid("Unsupported reasoning summary part.")
    if (typeof part.text !== "string")
      invalid("Expected a string for reasoning summary.")
  }
}
