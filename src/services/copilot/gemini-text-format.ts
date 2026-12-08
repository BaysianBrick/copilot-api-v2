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
}

export function adaptGeminiTextFormat(
  raw: Record<string, unknown>,
): OutputFormatAdaptation {
  if (!isRecord(raw.text) || !isRecord(raw.text.format)) return {}
  const format = raw.text.format
  const formatType = format.type
  if (formatType === undefined || formatType === "text") return {}
  if (formatType === "json_object") {
    return { responseFormat: { type: "json_object" } }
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
