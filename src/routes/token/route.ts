import { Hono } from "hono"

export const tokenRoute = new Hono()

tokenRoute.get("/", (c) =>
  c.json(
    {
      error: { type: "permission_error", message: "Token export is disabled." },
    },
    410,
  ),
)
