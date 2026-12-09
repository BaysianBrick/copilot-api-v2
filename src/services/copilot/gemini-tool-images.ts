import consola from "consola"

import type {
  ChatCompletionsPayload,
  ContentPart,
  ImagePart,
  Message,
} from "./create-chat-completions"

const DEFAULT_MAX_REQUEST_BYTES = 4_500_000
const DROPPED_IMAGE_NOTE =
  "[Earlier image omitted to stay within upstream 5 MB request size limit; re-open it if needed.]"
const MAX_IMAGE_LABEL_CHARS = 240

function isShortImageLabel(part: ContentPart | undefined): part is {
  type: "text"
  text: string
} {
  if (!part || part.type !== "text") return false
  const trimmed = part.text.trim()
  return (
    trimmed.length > 0
    && trimmed.length <= MAX_IMAGE_LABEL_CHARS
    && !trimmed.startsWith("Script completed")
  )
}

function splitToolContent(
  content: Message["content"],
  toolCallId: string | undefined,
): {
  content: Message["content"]
  images: Array<ContentPart>
} {
  if (!Array.isArray(content)) return { content, images: [] }
  const textParts: Array<ContentPart> = []
  const imageEntries: Array<{ label?: string; image: ImagePart }> = []
  for (const [index, part] of content.entries()) {
    if (part.type === "image_url") {
      const prev = index > 0 ? content[index - 1] : undefined
      imageEntries.push({
        label: isShortImageLabel(prev) ? prev.text.trim() : undefined,
        image: part,
      })
    } else {
      textParts.push(part)
    }
  }
  if (imageEntries.length === 0) return { content, images: [] }
  const count = imageEntries.length
  const label = toolCallId ? `Tool ${toolCallId}` : "Tool"
  const note = `[${label} returned ${count} image(s); attached in the following user message.]`
  const nextContent: Array<ContentPart> = [
    ...textParts,
    { type: "text", text: note },
  ]
  const liftedParts: Array<ContentPart> = [
    { type: "text", text: `Images returned by ${label}:` },
  ]
  for (const entry of imageEntries) {
    if (entry.label) liftedParts.push({ type: "text", text: entry.label })
    liftedParts.push(entry.image)
  }
  return { content: nextContent, images: liftedParts }
}

/**
 * Copilot's Gemini chat/completions backend rejects requests (~400 invalid_request_body)
 * once cumulative image_url payloads inside role="tool" messages exceed ~1.5 MB,
 * whereas the same images in role="user" messages succeed.
 *
 * Lift any image_url parts out of consecutive role="tool" messages into a single
 * trailing role="user" message placed immediately after the tool-output block,
 * preserving tool_call_id pairing and image order.
 */
export function liftToolImagesToUserMessages(
  messages: Array<Message>,
): Array<Message> {
  const result: Array<Message> = []
  let pendingImages: Array<ContentPart> = []

  const flushImages = () => {
    if (pendingImages.length === 0) return
    result.push({ role: "user", content: pendingImages })
    pendingImages = []
  }

  for (const message of messages) {
    if (message.role !== "tool") {
      flushImages()
      result.push(message)
      continue
    }
    const { content, images } = splitToolContent(
      message.content,
      message.tool_call_id,
    )
    if (images.length > 0) {
      result.push({ ...message, content })
      pendingImages.push(...images)
    } else {
      result.push(message)
    }
  }
  flushImages()
  return result
}

function dropOldestImagesToFit(
  messages: Array<Message>,
  maxBytes: number,
): { messages: Array<Message>; omitted: number } {
  let remainingBytes = Buffer.byteLength(JSON.stringify(messages), "utf8")
  if (remainingBytes <= maxBytes) return { messages, omitted: 0 }

  const imageLocations: Array<{
    msgIndex: number
    partIndex: number
    urlBytes: number
  }> = []
  for (const [msgIndex, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type === "image_url") {
        imageLocations.push({
          msgIndex,
          partIndex,
          urlBytes: Buffer.byteLength(part.image_url.url, "utf8"),
        })
      }
    }
  }
  if (imageLocations.length === 0) return { messages, omitted: 0 }

  const toDrop = new Set<string>()
  const noteBytes = Buffer.byteLength(DROPPED_IMAGE_NOTE, "utf8")
  for (const loc of imageLocations) {
    if (remainingBytes <= maxBytes) break
    toDrop.add(`${loc.msgIndex}:${loc.partIndex}`)
    remainingBytes -= Math.max(0, loc.urlBytes - noteBytes)
  }
  if (toDrop.size === 0) return { messages, omitted: 0 }

  const compacted = messages.map((message, msgIndex) => {
    if (!Array.isArray(message.content)) return message
    let changed = false
    const nextContent: Array<ContentPart> = message.content.map(
      (part, partIndex) => {
        if (!toDrop.has(`${msgIndex}:${partIndex}`)) return part
        changed = true
        return { type: "text", text: DROPPED_IMAGE_NOTE }
      },
    )
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    return changed ? { ...message, content: nextContent } : message
  })
  return { messages: compacted, omitted: toDrop.size }
}

/**
 * Copilot's upstream gateway enforces a ~5 MB HTTP body limit (413 Request Entity
 * Too Large). Long Codex sessions that call view_image across multiple turns
 * replay every historical base64 image on every turn and eventually cross 5 MB.
 *
 * When the serialized chat request exceeds maxBytes, replace the oldest
 * historical image_url parts with compact placeholders so the newest images and
 * full text history stay intact and within the gateway budget.
 */
export function trimHistoricalImagesToBudget(
  messages: Array<Message>,
  overheadBytes = 0,
  maxBytes = DEFAULT_MAX_REQUEST_BYTES,
): { messages: Array<Message>; omitted: number } {
  const messageBudget = Math.max(0, maxBytes - overheadBytes)
  return dropOldestImagesToFit(messages, messageBudget)
}

export function fitGeminiRequestBody(
  request: ChatCompletionsPayload,
  maxBytes = DEFAULT_MAX_REQUEST_BYTES,
): ChatCompletionsPayload {
  const nonMessageBytes = Buffer.byteLength(
    JSON.stringify({ ...request, messages: [] }),
    "utf8",
  )
  const { messages, omitted } = trimHistoricalImagesToBudget(
    request.messages,
    nonMessageBytes,
    maxBytes,
  )
  if (omitted === 0) return request
  consola.warn(
    `Omitted ${omitted} oldest historical image(s) from Gemini request to stay under upstream body size limit.`,
  )
  return { ...request, messages }
}

/**
 * Copilot's Gemini backend maintains separate prompt-cache states when a request
 * ends in role="tool" versus role="user": appending a role="user" notification
 * (e.g. Codex <command_sessions>, <turn_aborted>, or subagent agent_message)
 * directly after a tool output invalidates the entire multi-hundred-thousand-token
 * tool-loop prefix cache.
 *
 * Fold text-only mid-conversation notifications into the immediately preceding
 * role="tool" message when one exists so the conversation stays in the tool-loop
 * cache pool without losing any text or mutating earlier messages.
 */
export function appendTextToLastToolMessage(
  messages: Array<Message>,
  parts: Array<ContentPart>,
): boolean {
  const last = messages.at(-1)
  if (last?.role !== "tool") return false
  if (!parts.every((part) => part.type === "text")) return false
  const joined = parts
    .map((part) => part.text)
    .filter((line) => line.length > 0)
    .join("\n")
  if (!joined) return true
  if (typeof last.content === "string") {
    messages[messages.length - 1] = {
      ...last,
      content: last.content ? `${last.content}\n\n${joined}` : joined,
    }
    return true
  }
  if (Array.isArray(last.content)) {
    messages[messages.length - 1] = {
      ...last,
      content: [...last.content, { type: "text", text: `\n${joined}` }],
    }
    return true
  }
  messages[messages.length - 1] = { ...last, content: joined }
  return true
}
