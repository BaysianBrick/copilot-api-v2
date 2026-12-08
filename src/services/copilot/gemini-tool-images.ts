import type { ContentPart, ImagePart, Message } from "./create-chat-completions"

function splitToolContent(
  content: Message["content"],
  toolCallId: string | undefined,
): {
  content: Message["content"]
  images: Array<ContentPart>
} {
  if (!Array.isArray(content)) return { content, images: [] }
  const textParts: Array<ContentPart> = []
  const imageParts: Array<ImagePart> = []
  for (const part of content) {
    if (part.type === "image_url") imageParts.push(part)
    else textParts.push(part)
  }
  if (imageParts.length === 0) return { content, images: [] }
  const count = imageParts.length
  const label = toolCallId ? `Tool ${toolCallId}` : "Tool"
  const note = `[${label} returned ${count} image(s); attached in the following user message.]`
  const nextContent: Array<ContentPart> = [
    ...textParts,
    { type: "text", text: note },
  ]
  const liftedParts: Array<ContentPart> = [
    { type: "text", text: `Images returned by ${label}:` },
    ...imageParts,
  ]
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
