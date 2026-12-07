import { expect, test } from "bun:test"

import { state } from "~/lib/state"
import { server } from "~/server"

test("token export is disabled even when an upstream credential is loaded", async () => {
  const previous = state.copilotToken
  state.copilotToken = "fixture-credential-never-export"
  try {
    const response = await server.request("/token")
    expect(response.status).toBe(410)
    const body = await response.text()
    expect(body).not.toContain("fixture-credential-never-export")
    expect(JSON.parse(body)).toEqual({
      error: { type: "permission_error", message: "Token export is disabled." },
    })
  } finally {
    Object.assign(state, { copilotToken: previous })
  }
})

test("an Origin or Authorization header cannot re-enable token export", async () => {
  const response = await server.request("/token", {
    headers: {
      Origin: "https://example.invalid",
      Authorization: "Bearer fixture",
    },
  })
  expect(response.status).toBe(410)
  expect(await response.json()).not.toHaveProperty("token")
})
