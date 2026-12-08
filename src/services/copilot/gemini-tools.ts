import { HTTPError } from "~/lib/error"

import type { ChatCompletionsPayload } from "./create-chat-completions"

import { toGeminiWireToolName } from "./gemini-text-format"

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

const toolDescription = (
  item: Record<string, unknown>,
  namespaceDescription?: string,
): string | undefined =>
  [
    namespaceDescription,
    typeof item.description === "string" ? item.description : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n\n") || undefined

export interface ToolIdentity {
  name: string
  namespace?: string
  custom?: boolean
}

export class ToolAdapter {
  identities = new Map<string, ToolIdentity>()
  wireNames = new Map<string, string>()
  tools: NonNullable<ChatCompletionsPayload["tools"]> = []

  resolveWireName(qualifiedName: string): string {
    return (
      this.wireNames.get(qualifiedName) ?? toGeminiWireToolName(qualifiedName)
    )
  }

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
    const qualifiedName = namespace ? `${namespace}__${name}` : name
    const wireName = toGeminiWireToolName(qualifiedName)
    const previous = this.identities.get(wireName)
    if (
      previous
      && (previous.name !== name
        || previous.namespace !== namespace
        || Boolean(previous.custom) !== (item.type === "custom"))
    ) {
      invalid(`Invalid or duplicate Gemini tool name: ${qualifiedName}.`)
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
    this.wireNames.set(qualifiedName, wireName)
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
