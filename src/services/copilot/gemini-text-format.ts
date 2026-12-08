import { createHash } from "node:crypto"

import { HTTPError } from "~/lib/error"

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

export interface OutputFormatAdaptation {
  responseFormat?: { type: "json_object" }
  schemaInstruction?: string
  expectJson?: boolean
}

export function adaptGeminiTextFormat(
  raw: Record<string, unknown>,
): OutputFormatAdaptation {
  if (!isRecord(raw.text) || !isRecord(raw.text.format)) return {}
  const format = raw.text.format
  const formatType = format.type
  if (formatType === undefined || formatType === "text") return {}
  if (formatType === "json_object") {
    return { responseFormat: { type: "json_object" }, expectJson: true }
  }
  if (formatType === "json_schema") {
    const schema = format.schema
    if (!isRecord(schema)) {
      invalid("Expected an object schema for json_schema text.format.")
    }
    const name =
      typeof format.name === "string" && format.name.trim() ?
        format.name.trim()
      : "response"
    return {
      responseFormat: { type: "json_object" },
      expectJson: true,
      schemaInstruction: [
        `Return ONLY a single valid JSON object conforming strictly to the "${name}" JSON Schema below.`,
        "Do not wrap the JSON in markdown fences or include any text outside the JSON object.",
        JSON.stringify(schema),
      ].join("\n"),
    }
  }
  const label = typeof formatType === "string" ? formatType : typeof formatType
  invalid(`Gemini Responses does not support text.format.type "${label}".`)
}

function adaptStringToolChoice(
  toolChoice: string,
  hasTools: boolean,
): "none" | "auto" | "required" | undefined {
  if (!hasTools) {
    if (toolChoice === "auto" || toolChoice === "none") return undefined
    invalid("tools are required when tool_choice is required.")
  }
  if (
    toolChoice === "none"
    || toolChoice === "auto"
    || toolChoice === "required"
  ) {
    return toolChoice
  }
  invalid(`Unsupported Gemini tool_choice "${toolChoice}".`)
}

export function adaptGeminiToolChoice(
  toolChoice: unknown,
  hasTools: boolean,
  resolveWireName?: (qualifiedName: string) => string,
): ChatToolChoice | undefined {
  if (toolChoice === undefined || toolChoice === null) return undefined
  if (typeof toolChoice === "string") {
    return adaptStringToolChoice(toolChoice, hasTools)
  }
  if (!isRecord(toolChoice)) invalid("Invalid tool_choice.")
  if (!hasTools) {
    invalid("tools are required when a specific tool_choice is requested.")
  }
  const name = toolChoice.name
  if (typeof name !== "string" || !name) invalid("Invalid tool_choice name.")
  const namespace =
    typeof toolChoice.namespace === "string" ? toolChoice.namespace : undefined
  const qualified = namespace ? `${namespace}__${name}` : name
  return {
    type: "function",
    function: {
      name: resolveWireName ? resolveWireName(qualified) : qualified,
    },
  }
}

const MAX_GEMINI_TOOL_NAME_LEN = 64

/**
 * Gemini / Chat Completions function names must match /^[\w-]{1,64}$/.
 * Short valid names are preserved verbatim; overly long names (e.g. deeply
 * namespaced MCP tools) receive a deterministic <=64-char hash alias so the
 * adapter can bidirectionally map them without failing with HTTP 400.
 */
export function toGeminiWireToolName(qualifiedName: string): string {
  if (/^[\w-]{1,64}$/.test(qualifiedName)) return qualifiedName
  if (!/^[\w-]+$/.test(qualifiedName)) {
    invalid(`Invalid or duplicate Gemini tool name: ${qualifiedName}.`)
  }
  const digest = createHash("sha256")
    .update(qualifiedName)
    .digest("hex")
    .slice(0, 12)
  const prefixLen = MAX_GEMINI_TOOL_NAME_LEN - digest.length - 2
  return `${qualifiedName.slice(0, prefixLen)}__${digest}`
}

type ChatToolChoice =
  | "none"
  | "auto"
  | "required"
  | { type: "function"; function: { name: string } }

export function unwrapJsonCodeFence(content: string): string {
  const trimmed = content.trim()
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) return content
  const firstNewline = trimmed.indexOf("\n")
  if (firstNewline === -1) return content
  const header = trimmed.slice(3, firstNewline).trim().toLowerCase()
  if (header !== "" && header !== "json") return content
  const body = trimmed.slice(firstNewline + 1, -3).trim()
  if (!body) return content
  try {
    JSON.parse(body)
    return body
  } catch {
    return content
  }
}
