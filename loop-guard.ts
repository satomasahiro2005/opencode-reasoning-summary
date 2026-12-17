import { createHash } from "node:crypto"

export type LoopKind = "tool" | "reasoning" | "summary"

export type LoopDetection = {
  kind: LoopKind
  detail: string
  at: number
}

export type LoopGuardConfig = {
  enabled: boolean
  toolRepeats: number
  reasoningRepeats: number
  reasoningWindowChars: number
  reasoningMaxChars: number
  cooldownMs: number
  maxPerSession: number
  pendingTtlMs: number
  prompt: string
}

type ToolState = {
  id: string
  hash: string
  count: number
}

type ReasoningState = {
  text: string
  checkedLength: number
  lastCheckedAt: number
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined"
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`
}

/** Hash of a tool id and a key-order-independent form of its input. */
export function toolCallHash(id: string, input: unknown) {
  return createHash("sha256").update(id).update("\0").update(stableStringify(input)).digest("hex")
}

/**
 * The summarizer prefixes its answer with `LOOP:` when the reasoning is stuck
 * in a loop. Strip that marker before showing the summary.
 */
export function parseSummaryLoopFlag(raw: string) {
  const match = raw.match(/^\s*(?:\[LOOP\]\s*[:：—-]?|LOOP\s*[:：—-])\s*/i)
  if (!match) return { loop: false, text: raw.trim() }
  return { loop: true, text: raw.slice(match[0].length).trim() }
}

export function buildLoopGuardPrompt(reason: string, custom?: string) {
  const template = custom?.trim()
  const body = template
    ? template.replaceAll("{reason}", reason)
    : [
        `The reasoning loop detector noticed this run is going in circles: ${reason}.`,
        "Stop repeating the same thoughts or actions. Re-read the original request, separate what has actually been verified from what is still an assumption, and try a materially different approach.",
        "Do not repeat the same tool call with the same arguments again. If you cannot make progress, explain the blocker clearly and stop instead of looping.",
        "Apply this correction silently; do not quote this note.",
      ].join("\n")
  return `[Automatic loop guard]\n${body}`
}

/**
 * Pure, framework-free loop detector. Events feed it tool calls, reasoning
 * deltas and summarizer loop flags. A detection schedules one pending
 * corrective prompt for the next outgoing model request of that session.
 */
export class LoopGuard {
  private readonly toolStates = new Map<string, ToolState>()
  private readonly reasoningStates = new Map<string, ReasoningState>()
  private readonly pending = new Map<string, LoopDetection>()
  private readonly lastDetectedAt = new Map<string, number>()
  private readonly detectedCount = new Map<string, number>()

  constructor(
    readonly config: LoopGuardConfig,
    private readonly onDetect: (sessionID: string, detection: LoopDetection) => void,
    private readonly now: () => number = Date.now,
  ) {}

  recordToolCall(sessionID: string, id: string, input: unknown) {
    if (!this.config.enabled || !sessionID) return
    const hash = toolCallHash(id, input)
    const previous = this.toolStates.get(sessionID)
    const count = previous && previous.id === id && previous.hash === hash ? previous.count + 1 : 1
    this.toolStates.set(sessionID, { id, hash, count })
    if (count >= this.config.toolRepeats) {
      this.trigger(sessionID, "tool", `同一ツール「${id}」を同じ入力で${count}回連続呼び出し`)
    }
  }

  recordReasoning(sessionID: string, delta: string) {
    if (!this.config.enabled || !sessionID || !delta) return
    const now = this.now()
    let state = this.reasoningStates.get(sessionID)
    if (!state) {
      state = { text: "", checkedLength: 0, lastCheckedAt: 0 }
      this.reasoningStates.set(sessionID, state)
    }
    state.text += delta
    if (state.text.length > this.config.reasoningMaxChars) {
      state.text = state.text.slice(state.text.length - this.config.reasoningMaxChars)
      state.checkedLength = Math.min(state.checkedLength, state.text.length)
    }
    const window = this.config.reasoningWindowChars
    const minLength = window * this.config.reasoningRepeats
    if (state.text.length < minLength) return
    // Throttle scans: at most every 300ms and only after meaningful growth.
    if (state.lastCheckedAt && now - state.lastCheckedAt < 300) return
    if (
      state.lastCheckedAt &&
      state.text.length - state.checkedLength < Math.max(20, Math.floor(window / 2))
    ) {
      return
    }
    state.lastCheckedAt = now
    state.checkedLength = state.text.length

    const normalized = state.text.toLowerCase().replace(/\s+/g, " ")
    if (normalized.length < minLength) return
    const tail = normalized.slice(-window)
    let count = 0
    let position = 0
    while (position < normalized.length) {
      const index = normalized.indexOf(tail, position)
      if (index < 0) break
      count++
      position = index + window
    }
    if (count >= this.config.reasoningRepeats) {
      this.trigger(sessionID, "reasoning", `思考で同じ内容を繰り返している（${count}回）`)
    }
  }

  startReasoning(sessionID: string) {
    this.reasoningStates.delete(sessionID)
  }

  flagSummary(sessionID: string) {
    if (!this.config.enabled) return
    this.trigger(sessionID, "summary", "要約モデルが思考のループを検出")
  }

  resetTurn(sessionID: string) {
    this.toolStates.delete(sessionID)
    this.reasoningStates.delete(sessionID)
  }

  consumePending(sessionID: string): LoopDetection | undefined {
    const pending = this.pending.get(sessionID)
    if (!pending) return undefined
    this.pending.delete(sessionID)
    if (this.now() - pending.at > this.config.pendingTtlMs) return undefined
    return pending
  }

  pendingFor(sessionID: string) {
    return this.pending.get(sessionID)
  }

  private trigger(sessionID: string, kind: LoopKind, detail: string) {
    const now = this.now()
    const last = this.lastDetectedAt.get(sessionID) ?? 0
    if (last && now - last < this.config.cooldownMs) return
    const total = this.detectedCount.get(sessionID) ?? 0
    if (total >= this.config.maxPerSession) return
    this.lastDetectedAt.set(sessionID, now)
    this.detectedCount.set(sessionID, total + 1)
    const detection: LoopDetection = { kind, detail, at: now }
    this.pending.set(sessionID, detection)
    this.toolStates.delete(sessionID)
    this.reasoningStates.delete(sessionID)
    this.onDetect(sessionID, detection)
  }
}
