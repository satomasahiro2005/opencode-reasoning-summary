import { createHash } from "node:crypto"

export type LoopKind = "tool" | "reasoning" | "text" | "summary"
export type LoopAction = "nudge" | "interrupt"
export type StreamChannel = "reasoning" | "text"

export type LoopDetection = {
  kind: LoopKind
  detail: string
  at: number
  action: LoopAction
}

export type LoopGuardConfig = {
  enabled: boolean
  interrupt: boolean
  toolRepeats: number
  reasoningRepeats: number
  reasoningWindowChars: number
  reasoningMaxChars: number
  tokenRepeats: number
  cooldownMs: number
  maxPerSession: number
  pendingTtlMs: number
  prompt: string
}

type ToolState = {
  id: string
  hash: string
  count: number
  lastMessageID: string
}

type ChannelState = {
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

function normalizeStreamText(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ")
}

function channelKey(sessionID: string, channel: StreamChannel) {
  return `${sessionID}\u0000${channel}`
}

/** Hash of a tool id and a key-order-independent form of its input. */
export function toolCallHash(id: string, input: unknown) {
  return createHash("sha256").update(id).update("\0").update(stableStringify(input)).digest("hex")
}

/**
 * Find a short pattern that repeats at the end of `text` (a token-level loop).
 * `text` should already be normalized. Returns the smallest period found.
 */
export function findRepeatedSuffix(
  text: string,
  options: { maxPeriod: number; minRepeats: number; minChars: number; ignorePurePunctuation?: boolean },
) {
  const { maxPeriod, minRepeats, minChars, ignorePurePunctuation = false } = options
  const probe = text.slice(-Math.max(minChars, maxPeriod * minRepeats))
  for (let period = 1; period <= maxPeriod; period++) {
    if (probe.length < period * minRepeats) break
    const unit = probe.slice(-period)
    if (!unit.trim()) continue
    if (ignorePurePunctuation && !/[\p{L}\p{N}]/u.test(unit)) continue
    let count = 0
    let end = probe.length
    while (end - period >= 0 && probe.slice(end - period, end) === unit) {
      count++
      end -= period
    }
    if (count >= minRepeats && period * count >= minChars) return { period, count }
  }
  return undefined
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
 * Pure, framework-free loop detector. Events feed it tool calls, streaming
 * reasoning/text fragments and summarizer loop flags.
 *
 * - Tool-call and summary loops schedule a nudge for the next model request.
 * - In-stream reasoning/text repetition either interrupts the running
 *   execution (when `config.interrupt` is true) or schedules a nudge.
 */
export class LoopGuard {
  private readonly toolStates = new Map<string, ToolState>()
  private readonly channelStates = new Map<string, ChannelState>()
  private readonly pending = new Map<string, LoopDetection>()
  private readonly lastDetectedAt = new Map<string, number>()
  private readonly detectedCount = new Map<string, number>()

  constructor(
    readonly config: LoopGuardConfig,
    private readonly onDetect: (sessionID: string, detection: LoopDetection) => void,
    private readonly now: () => number = Date.now,
  ) {}

  recordToolCall(sessionID: string, id: string, input: unknown, messageID = "") {
    if (!this.config.enabled || !sessionID) return
    const hash = toolCallHash(id, input)
    const previous = this.toolStates.get(sessionID)
    const same = previous?.id === id && previous?.hash === hash
    // Several identical calls inside one assistant step (e.g. a parallel
    // batch) count as one occurrence. Repetition only accumulates across steps.
    if (same && messageID && previous?.lastMessageID === messageID) return
    const count = same && previous ? previous.count + 1 : 1
    this.toolStates.set(sessionID, { id, hash, count, lastMessageID: messageID })
    if (count >= this.config.toolRepeats) {
      this.trigger(sessionID, "tool", `同一ツール「${id}」を同じ入力で${count}回連続呼び出し`, "nudge")
    }
  }

  recordReasoning(sessionID: string, delta: string) {
    this.recordStream(sessionID, "reasoning", delta)
  }

  recordText(sessionID: string, delta: string) {
    this.recordStream(sessionID, "text", delta)
  }

  startReasoning(sessionID: string) {
    this.channelStates.delete(channelKey(sessionID, "reasoning"))
  }

  startText(sessionID: string) {
    this.channelStates.delete(channelKey(sessionID, "text"))
  }

  flagSummary(sessionID: string) {
    if (!this.config.enabled) return
    this.trigger(sessionID, "summary", "要約モデルが思考のループを検出", "nudge")
  }

  resetTurn(sessionID: string) {
    this.toolStates.delete(sessionID)
    for (const channel of ["reasoning", "text"] as const) {
      this.channelStates.delete(channelKey(sessionID, channel))
    }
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

  private recordStream(sessionID: string, channel: StreamChannel, delta: string) {
    if (!this.config.enabled || !sessionID || !delta) return
    const now = this.now()
    const key = channelKey(sessionID, channel)
    let state = this.channelStates.get(key)
    if (!state) {
      state = { text: "", checkedLength: 0, lastCheckedAt: 0 }
      this.channelStates.set(key, state)
    }
    state.text += delta
    if (state.text.length > this.config.reasoningMaxChars) {
      state.text = state.text.slice(state.text.length - this.config.reasoningMaxChars)
      state.checkedLength = Math.min(state.checkedLength, state.text.length)
    }
    // Throttle scans: at most every 300ms and only after meaningful growth.
    if (state.lastCheckedAt && now - state.lastCheckedAt < 300) return
    if (state.lastCheckedAt && state.text.length - state.checkedLength < 8) return
    state.lastCheckedAt = now
    state.checkedLength = state.text.length

    const normalized = normalizeStreamText(state.text)
    const isText = channel === "text"
    const label = isText ? "出力" : "思考"
    const kind: LoopKind = isText ? "text" : "reasoning"
    const action: LoopAction = this.config.interrupt ? "interrupt" : "nudge"

    // 1. Short repeating pattern (same token/phrase over and over).
    const tokenMinRepeats = isText ? Math.max(this.config.tokenRepeats, 12) : this.config.tokenRepeats
    const tokenMinChars = isText ? Math.max(96, tokenMinRepeats * 4) : 32
    const tokenLoop = findRepeatedSuffix(normalized, {
      maxPeriod: 80,
      minRepeats: tokenMinRepeats,
      minChars: tokenMinChars,
      ignorePurePunctuation: isText,
    })
    if (tokenLoop) {
      this.trigger(
        sessionID,
        kind,
        `${label}で同じトークン列を繰り返している（${tokenLoop.period}文字パターンを${tokenLoop.count}回）`,
        action,
      )
      return
    }

    // 2. Longer repeated window (same sentence/paragraph repeated).
    const window = this.config.reasoningWindowChars
    const repeatCount = this.config.reasoningRepeats
    if (normalized.length < window * repeatCount) return
    const tail = normalized.slice(-window)
    // Ignore decorative separators in visible output (e.g. "=====...").
    if (isText && !/[\p{L}\p{N}]/u.test(tail)) return
    let count = 0
    let position = 0
    while (position < normalized.length) {
      const index = normalized.indexOf(tail, position)
      if (index < 0) break
      count++
      position = index + window
    }
    if (count >= repeatCount) {
      this.trigger(sessionID, kind, `${label}で同じ内容を繰り返している（${count}回）`, action)
    }
  }

  private clearSessionState(sessionID: string) {
    this.toolStates.delete(sessionID)
    for (const channel of ["reasoning", "text"] as const) {
      this.channelStates.delete(channelKey(sessionID, channel))
    }
  }

  private trigger(sessionID: string, kind: LoopKind, detail: string, action: LoopAction) {
    const now = this.now()
    const last = this.lastDetectedAt.get(sessionID) ?? 0
    if (last && now - last < this.config.cooldownMs) return
    const total = this.detectedCount.get(sessionID) ?? 0
    if (total >= this.config.maxPerSession) return
    this.lastDetectedAt.set(sessionID, now)
    this.detectedCount.set(sessionID, total + 1)
    const detection: LoopDetection = { kind, detail, at: now, action }
    if (action === "nudge") this.pending.set(sessionID, detection)
    else this.pending.delete(sessionID)
    this.clearSessionState(sessionID)
    this.onDetect(sessionID, detection)
  }
}
