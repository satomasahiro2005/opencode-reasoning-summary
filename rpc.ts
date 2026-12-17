import { Rpc } from "@opencode/plugin/rpc"

const summaryStateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    found: { type: "boolean" },
    status: { type: "string" },
    summary: { type: "string" },
    startedAt: { type: "number" },
    updatedAt: { type: "number" },
    elapsedMs: { type: "number" },
    error: { type: "string" },
  },
  required: ["sessionID", "found", "status", "summary", "startedAt", "updatedAt", "elapsedMs", "error"],
  additionalProperties: false,
} as const

const loopEventSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    kind: { type: "string" },
    detail: { type: "string" },
    at: { type: "number" },
    action: { type: "string" },
    phase: { type: "string" },
  },
  required: ["sessionID", "kind", "detail", "at", "action", "phase"],
  additionalProperties: false,
} as const

export const ReasoningSummaryRpc = Rpc.define({
  id: "masahiro.reasoning-summary",
  methods: {
    get: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: summaryStateSchema,
    },
  },
  events: {
    state: {
      schema: summaryStateSchema,
    },
    loop: {
      schema: loopEventSchema,
    },
  },
})

export type ReasoningSummaryState = {
  sessionID: string
  found: boolean
  status: "idle" | "thinking" | "done" | "error"
  summary: string
  startedAt: number
  updatedAt: number
  elapsedMs: number
  error: string
}

export type ReasoningSummaryLoop = {
  sessionID: string
  kind: "tool" | "reasoning" | "text" | "summary"
  detail: string
  at: number
  action: "nudge" | "interrupt"
  phase: "detected" | "applied" | "failed"
}
