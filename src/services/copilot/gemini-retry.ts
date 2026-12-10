import consola from "consola"

import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "./create-chat-completions"
import type { ResponsesStreamItem } from "./create-responses"

import { createViaChatCompletions } from "./create-chat-completions"

const CONTINUATION_USER_MESSAGE = {
  role: "user" as const,
  content:
    "Continue from the tool results above and provide your next action or final response.",
}

export function nextLowerEffort(
  effort: string | null | undefined,
): string | null {
  if (effort === "xhigh") return "high"
  if (effort === "high" || effort === "medium") return "low"
  return null
}

export function buildZeroOutputRetryRequest(
  request: ChatCompletionsPayload,
): { payload: ChatCompletionsPayload; strategy: string } | null {
  const endsWithTool = request.messages.at(-1)?.role === "tool"
  if (endsWithTool) {
    return {
      payload: {
        ...request,
        messages: [...request.messages, CONTINUATION_USER_MESSAGE],
      },
      strategy: `continuation_turn(effort=${request.reasoning_effort ?? "default"})`,
    }
  }
  const fallbackEffort = nextLowerEffort(request.reasoning_effort)
  if (!fallbackEffort) return null
  return {
    payload: { ...request, reasoning_effort: fallbackEffort },
    strategy: `effort=${fallbackEffort}`,
  }
}

export function isZeroOutputErrorResponse(
  chat: ChatCompletionResponse,
): boolean {
  const choice = chat.choices.at(0)
  if (!choice) return false
  const finish = choice.finish_reason as string
  return (
    (finish === "error" || finish === "stop")
    && !choice.message.content?.trim()
    && (choice.message.tool_calls?.length ?? 0) === 0
  )
}

export async function retryNonStreamingAtLowerEffort(
  request: ChatCompletionsPayload,
  headers?: Record<string, string>,
): Promise<ChatCompletionResponse | null> {
  const retry = buildZeroOutputRetryRequest(request)
  if (!retry) return null
  consola.warn(
    `Gemini ${request.model} ended with zero visible output at reasoning_effort=${request.reasoning_effort ?? "default"}; retrying once with ${retry.strategy}.`,
  )
  const retryChat = await createViaChatCompletions(retry.payload, headers)
  if (!("choices" in retryChat))
    throw new Error("Expected non-streaming Gemini retry response.")
  return retryChat
}

export function buildStreamRetry(
  request: ChatCompletionsPayload,
  headers?: Record<string, string>,
): (() => Promise<AsyncIterable<ResponsesStreamItem>>) | undefined {
  const retry = buildZeroOutputRetryRequest(request)
  if (!retry) return undefined
  return async () => {
    consola.warn(
      `Gemini ${request.model} stream ended with zero visible output at reasoning_effort=${request.reasoning_effort ?? "default"}; retrying once with ${retry.strategy}.`,
    )
    const retryChat = await createViaChatCompletions(retry.payload, headers)
    if ("choices" in retryChat)
      throw new Error("Expected streaming Gemini retry response.")
    return retryChat
  }
}
export interface RetryableStreamAdapter {
  start: () => Array<ResponsesStreamItem>
  ingest: (data: string) => Array<ResponsesStreamItem>
  complete: () => Array<ResponsesStreamItem>
  failed: (error: unknown) => ResponsesStreamItem
  isRetryableZeroOutputError: () => boolean
  resetAttempt: () => Array<ResponsesStreamItem>
}

export async function* streamWithZeroOutputRetry(
  stream: AsyncIterable<ResponsesStreamItem>,
  adapter: RetryableStreamAdapter,
  retryOnZeroOutputError?: () => Promise<AsyncIterable<ResponsesStreamItem>>,
): AsyncGenerator<ResponsesStreamItem> {
  yield* adapter.start()
  try {
    for await (const raw of stream) {
      if (raw.data === "[DONE]") break
      if (raw.data) yield* adapter.ingest(raw.data)
    }
    if (retryOnZeroOutputError && adapter.isRetryableZeroOutputError()) {
      yield* adapter.resetAttempt()
      const retryStream = await retryOnZeroOutputError()
      for await (const raw of retryStream) {
        if (raw.data === "[DONE]") break
        if (raw.data) yield* adapter.ingest(raw.data)
      }
    }
    yield* adapter.complete()
  } catch (error) {
    yield adapter.failed(error)
  }
}
