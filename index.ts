import { Plugin } from "@opencode/plugin"
import { buildLoopGuardPrompt, LoopGuard, parseSummaryLoopFlag, type LoopDetection } from "./loop-guard.ts"
import { ReasoningSummaryRpc, type ReasoningSummaryState } from "./rpc.ts"

type ModelRef = { providerID: string; id: string }

type Stream = {
  key: string
  sessionID: string
  assistantMessageID: string
  ordinal: number
  startedAt: number
  endedAt: number
  updatedAt: number
  buffer: string
  receivedLength: number
  summary: string
  status: "thinking" | "done" | "error"
  error: string
  ended: boolean
  finished: boolean
  timer?: ReturnType<typeof setInterval>
  queue: Promise<void>
  modelBackoff: Map<string, number>
}

const REASONING_EVENTS = [
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.text.started",
  "session.text.delta",
  "session.execution.started",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.execution.succeeded",
  "session.idle",
  "session.step.failed",
  "session.tool.input.started",
  "session.tool.called",
] as const

function parseModel(value: unknown): ModelRef | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  return { providerID: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) }
}

function modelKey(model: ModelRef) {
  return `${model.providerID}/${model.id}`
}

function streamKey(sessionID: string, assistantMessageID: string, ordinal: number) {
  return `${sessionID}\u0000${assistantMessageID}\u0000${ordinal}`
}

function describeError(err: unknown) {
  const e = err as any
  const src = e?.data ?? e?.cause ?? e
  const reason = String(src?.reason ?? e?.reason ?? "")
  const status = Number(src?.status ?? e?.status ?? 0)
  const retryAfterMs = Number(src?.retryAfterMs ?? e?.retryAfterMs ?? 0)
  const message = String(src?.message ?? e?.message ?? err ?? "unknown error")
  return { reason, status, retryAfterMs, message }
}

function isRateLimit(info: ReturnType<typeof describeError>) {
  return (
    info.reason === "rate_limit" ||
    info.reason === "quota" ||
    info.status === 429 ||
    /rate.?limit|usage limit|quota|too many requests/i.test(info.message)
  )
}

function friendlyError(info: ReturnType<typeof describeError>, waitMs: number) {
  if (isRateLimit(info)) {
    const mins = Math.max(1, Math.ceil(waitMs / 60_000))
    return `要約モデルの利用上限に達しました（約${mins}分後に再試行）`
  }
  if (info.status === 404 || /model.*not found/i.test(info.message)) {
    return "要約モデルが見つかりません"
  }
  const text = info.message.replace(/\s+/g, " ").trim()
  return text.length > 120 ? `${text.slice(0, 117)}...` : text || "要約に失敗しました"
}

function buildPrompt(previous: string, chunk: string, language: string) {
  return [
    "You maintain a concise running summary of an AI model's live reasoning process.",
    "Using the previous summary and the new reasoning fragment, write an updated summary.",
    "Rules:",
    `- Write the summary in ${language}.`,
    "- Keep it to 1-2 short sentences. Focus on what the model is investigating, what it has concluded so far, and what it plans to do next.",
    "- Do not invent details that are not present in the fragment.",
    "- Output only the summary text: no heading, bullets, quotes, or preamble.",
    '- If the new fragment clearly shows the model is stuck in a loop (repeating the same reasoning, actions, or going back and forth without progress), begin your response with exactly "LOOP: " followed by the summary.',
    "",
    "# Previous summary",
    previous.trim() || "(none yet)",
    "",
    "# New reasoning fragment",
    chunk.trim(),
  ].join("\n")
}

export default Plugin.define({
  id: "masahiro.reasoning-summary",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const optionString = (key: string, fallback: string) => {
      const value = options[key]
      return typeof value === "string" && value.trim() ? value.trim() : fallback
    }
    const optionNumber = (key: string, fallback: number, min: number) => {
      const value = Number(options[key])
      return Number.isFinite(value) && value >= min ? value : fallback
    }

    const loopGuardPrompt = optionString("loopGuardPrompt", "")
    const primary = parseModel(optionString("model", "opencode/deepseek-v4.1-flash-free"))
    const fallbackRaw = parseModel(optionString("fallbackModel", ""))
    const fallback = fallbackRaw && modelKey(fallbackRaw) !== (primary ? modelKey(primary) : "") ? fallbackRaw : undefined
    const language = optionString("language", "Japanese")
    const intervalMs = optionNumber("intervalMs", 10_000, 2_000)
    const minChunkChars = optionNumber("minChunkChars", 30, 1)
    const maxChunkChars = optionNumber("maxChunkChars", 6_000, 500)
    const finalMaxChunks = optionNumber("finalMaxChunks", 3, 1)
    const requestTimeoutMs = optionNumber("requestTimeoutMs", 45_000, 5_000)
    const maxBufferChars = Math.max(20_000, maxChunkChars * 8)
    const maxSummaryChars = optionNumber("maxSummaryChars", 800, 100)

    const models = [primary, fallback].filter((m): m is ModelRef => !!m)

    const streams = new Map<string, Stream>()
    const latestBySession = new Map<string, Stream>()
    const controllers = new Set<AbortController>()
    const modelBackoff = new Map<string, number>()
    const toolNames = new Map<string, string>()

    const idleState = (sessionID: string): ReasoningSummaryState => ({
      sessionID,
      found: false,
      status: "idle",
      summary: "",
      startedAt: 0,
      updatedAt: 0,
      elapsedMs: 0,
      error: "",
    })

    const snapshot = (stream: Stream): ReasoningSummaryState => {
      const now = Date.now()
      return {
        sessionID: stream.sessionID,
        found: true,
        status: stream.status,
        summary: stream.summary,
        startedAt: stream.startedAt,
        updatedAt: stream.updatedAt,
        elapsedMs: Math.max(0, (stream.ended ? stream.endedAt || now : now) - stream.startedAt),
        error: stream.error,
      }
    }

    const registration = await ctx.rpc.register(ReasoningSummaryRpc, {
      get: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const stream = latestBySession.get(sessionID)
        return stream ? snapshot(stream) : idleState(sessionID)
      },
    })

    const interrupting = new Set<string>()
    const emitLoop = (
      sessionID: string,
      detection: LoopDetection,
      phase: "detected" | "applied" | "failed",
      at = Date.now(),
    ) => {
      void registration.events
        .emit("loop", {
          sessionID,
          kind: detection.kind,
          detail: detection.detail,
          at,
          action: detection.action,
          phase,
        })
        .catch(() => {})
    }

    const interruptAndCorrect = async (sessionID: string, detection: LoopDetection) => {
      if (interrupting.has(sessionID)) return
      interrupting.add(sessionID)
      try {
        // Stop the runaway generation first, then resume with a synthetic
        // steering message so the model receives the correction immediately.
        await ctx.session.interrupt({ sessionID, resume: false })
        await ctx.session.synthetic({
          sessionID,
          text: buildLoopGuardPrompt(detection.detail, loopGuardPrompt),
          description: "ループガード: 繰り返しを中断して修正を指示",
          metadata: {
            source: "reasoning-summary.loop-guard",
            kind: detection.kind,
            detail: detection.detail,
            at: detection.at,
          },
          delivery: "steer",
          resume: true,
        })
        emitLoop(sessionID, detection, "applied")
      } catch (err) {
        console.error("[reasoning-summary] failed to interrupt loop:", err)
        emitLoop(sessionID, detection, "failed")
      } finally {
        interrupting.delete(sessionID)
      }
    }

    const loopGuard = new LoopGuard(
      {
        enabled: options.loopGuard !== false,
        interrupt: options.loopGuardInterrupt !== false,
        toolRepeats: optionNumber("loopGuardToolRepeats", 4, 2),
        reasoningRepeats: optionNumber("loopGuardReasoningRepeats", 4, 2),
        reasoningWindowChars: optionNumber("loopGuardReasoningWindowChars", 80, 20),
        reasoningMaxChars: optionNumber("loopGuardReasoningMaxChars", 12_000, 1_000),
        tokenRepeats: optionNumber("loopGuardTokenRepeats", 8, 3),
        cooldownMs: optionNumber("loopGuardCooldownMs", 20_000, 0),
        maxPerSession: optionNumber("loopGuardMaxPerSession", 5, 1),
        pendingTtlMs: optionNumber("loopGuardPendingTtlMs", 30_000, 1_000),
        prompt: loopGuardPrompt,
      },
      (sessionID, detection) => {
        emitLoop(sessionID, detection, "detected", detection.at)
        if (detection.action === "interrupt") void interruptAndCorrect(sessionID, detection)
      },
    )

    // Inject a pending nudge into the next outgoing model request only.
    // Nothing is persisted to the session transcript.
    const hookRegistration = loopGuard.config.enabled
      ? await ctx.session.hook("context", (event) => {
          const detection = loopGuard.consumePending(event.sessionID)
          if (!detection) return
          event.system.push({
            type: "text",
            text: buildLoopGuardPrompt(detection.detail, loopGuard.config.prompt),
          })
          emitLoop(event.sessionID, detection, "applied")
        })
      : undefined

    const emitState = (stream: Stream) => {
      if (latestBySession.get(stream.sessionID) !== stream) return
      void registration.events.emit("state", snapshot(stream)).catch(() => {})
    }

    const clearTimer = (stream: Stream) => {
      if (stream.timer) {
        clearInterval(stream.timer)
        stream.timer = undefined
      }
    }

    const canAttempt = (stream: Stream, now = Date.now()) => {
      if (models.length === 0) return false
      return models.some((model) => now >= (stream.modelBackoff.get(modelKey(model)) ?? 0))
    }

    const enqueue = (stream: Stream, task: () => Promise<void>) => {
      stream.queue = stream.queue.then(task, task).catch((err) => {
        console.error("[reasoning-summary] task failed:", err)
      })
      return stream.queue
    }

    const tryModels = async (stream: Stream, prompt: string) => {
      let lastError = "要約モデルが設定されていません"
      for (const model of models) {
        const key = modelKey(model)
        const now = Date.now()
        if (now < (stream.modelBackoff.get(key) ?? 0)) continue
        const controller = new AbortController()
        controllers.add(controller)
        const timeout = setTimeout(() => controller.abort(), requestTimeoutMs)
        try {
          const result = await ctx.experimental.generate.text(
            { model, prompt },
            { signal: controller.signal },
          )
          const text = (result?.text ?? "").trim()
          if (text) {
            stream.modelBackoff.delete(key)
            return { text }
          }
          lastError = "要約モデルが空の応答を返しました"
          stream.modelBackoff.set(key, Date.now() + 15_000)
        } catch (err) {
          const info = describeError(err)
          if (isRateLimit(info)) {
            const wait = Math.max(info.retryAfterMs || 0, 60_000)
            stream.modelBackoff.set(key, Date.now() + wait)
            lastError = friendlyError(info, wait)
          } else if (info.status === 404 || /model.*not found/i.test(info.message)) {
            stream.modelBackoff.set(key, Date.now() + 10 * 60_000)
            lastError = friendlyError(info, 10 * 60_000)
          } else {
            const wait = 15_000
            stream.modelBackoff.set(key, Date.now() + wait)
            lastError = friendlyError(info, wait)
          }
        } finally {
          clearTimeout(timeout)
          controllers.delete(controller)
        }
      }
      return { error: lastError }
    }

    const summarizeOneChunk = async (stream: Stream): Promise<boolean> => {
      if (!canAttempt(stream)) return false
      const raw = stream.buffer
      if (!raw.trim()) return false
      const leading = raw.length - raw.trimStart().length
      if (leading >= raw.length) {
        stream.buffer = ""
        return false
      }
      const chunk = raw.slice(leading, leading + maxChunkChars)
      stream.buffer = raw.slice(leading + chunk.length)
      const prompt = buildPrompt(stream.summary, chunk, language)
      const result = await tryModels(stream, prompt)
      if ("text" in result && result.text) {
        const parsed = parseSummaryLoopFlag(result.text)
        if (parsed.text) stream.summary = parsed.text.slice(0, maxSummaryChars)
        stream.updatedAt = Date.now()
        stream.error = ""
        emitState(stream)
        if (parsed.loop) loopGuard.flagSummary(stream.sessionID)
        return true
      }
      // Keep the chunk for a later retry, bounded so memory cannot grow forever.
      stream.buffer = chunk + stream.buffer
      if (stream.buffer.length > maxBufferChars) {
        stream.buffer = stream.buffer.slice(stream.buffer.length - maxBufferChars)
      }
      stream.error = result.error ?? "要約に失敗しました"
      stream.updatedAt = Date.now()
      emitState(stream)
      return false
    }

    const liveTick = (stream: Stream) => async () => {
      if (stream.ended) return
      if (!canAttempt(stream)) return
      if (stream.buffer.trim().length < minChunkChars) return
      await summarizeOneChunk(stream)
    }

    const finish = (stream: Stream) => async () => {
      if (stream.finished) return
      stream.finished = true
      clearTimer(stream)
      let attempts = 0
      while (stream.buffer.trim().length > 0 && attempts < finalMaxChunks && canAttempt(stream)) {
        attempts++
        const ok = await summarizeOneChunk(stream)
        if (!ok) break
      }
      stream.status = "done"
      stream.updatedAt = Date.now()
      emitState(stream)
    }

    const finalizeStream = (stream: Stream) => {
      if (stream.ended) return
      stream.ended = true
      stream.endedAt = Date.now()
      clearTimer(stream)
      void enqueue(stream, finish(stream))
    }

    const startTimer = (stream: Stream) => {
      clearTimer(stream)
      stream.timer = setInterval(() => {
        if (stream.ended) return
        void enqueue(stream, liveTick(stream))
      }, intervalMs)
    }

    const createStream = (sessionID: string, assistantMessageID: string, ordinal: number, startedAt: number) => {
      const key = streamKey(sessionID, assistantMessageID, ordinal)
      const previous = streams.get(key)
      if (previous) {
        previous.ended = true
        previous.finished = true
        clearTimer(previous)
      }
      const previousActive = latestBySession.get(sessionID)
      if (previousActive && previousActive !== previous && !previousActive.ended) {
        previousActive.ended = true
        previousActive.finished = true
        previousActive.endedAt = Date.now()
        clearTimer(previousActive)
      }
      const stream: Stream = {
        key,
        sessionID,
        assistantMessageID,
        ordinal,
        startedAt,
        endedAt: 0,
        updatedAt: startedAt,
        buffer: "",
        receivedLength: 0,
        summary: "",
        status: "thinking",
        error: "",
        ended: false,
        finished: false,
        queue: Promise.resolve(),
        modelBackoff,
      }
      streams.set(key, stream)
      latestBySession.set(sessionID, stream)
      if (streams.size > 600) {
        const cutoff = Date.now() - 30 * 60_000
        for (const [k, s] of streams) {
          if (s.finished && s.endedAt < cutoff) streams.delete(k)
        }
      }
      if (latestBySession.size > 200) {
        const cutoff = Date.now() - 60 * 60_000
        for (const [id, s] of latestBySession) {
          if (id !== sessionID && s.status === "done" && s.updatedAt < cutoff) latestBySession.delete(id)
        }
      }
      startTimer(stream)
      emitState(stream)
      return stream
    }

    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [...REASONING_EVENTS],
          signal: abort.signal,
        })) {
          const data = event.data as any
          if (!data?.sessionID) continue
          if (event.type === "session.execution.started") {
            loopGuard.resetTurn(data.sessionID)
            continue
          }
          if (event.type === "session.text.started") {
            loopGuard.startText(data.sessionID)
            continue
          }
          if (event.type === "session.text.delta") {
            const delta = typeof data.delta === "string" ? data.delta : ""
            if (delta) loopGuard.recordText(data.sessionID, delta)
            continue
          }
          if (event.type === "session.tool.input.started") {
            const callID = String(data.id ?? "")
            const name = String(data.name ?? "")
            if (callID && name) {
              toolNames.set(callID, name)
              if (toolNames.size > 1000) {
                const oldest = toolNames.keys().next().value
                if (oldest !== undefined) toolNames.delete(oldest)
              }
            }
            continue
          }
          if (event.type === "session.tool.called") {
            const callID = String(data.id ?? "")
            const toolName = toolNames.get(callID) ?? callID
            toolNames.delete(callID)
            loopGuard.recordToolCall(data.sessionID, toolName, data.input, String(data.assistantMessageID ?? ""))
            continue
          }
          if (
            event.type === "session.execution.interrupted" ||
            event.type === "session.execution.failed" ||
            event.type === "session.execution.succeeded" ||
            event.type === "session.idle" ||
            event.type === "session.step.failed"
          ) {
            const active = latestBySession.get(data.sessionID)
            if (active && !active.ended) finalizeStream(active)
            continue
          }
          if (event.type === "session.reasoning.started") {
            loopGuard.startReasoning(data.sessionID)
            createStream(data.sessionID, String(data.assistantMessageID ?? ""), Number(data.ordinal ?? 0), Date.now())
            continue
          }
          const key = streamKey(data.sessionID, String(data.assistantMessageID ?? ""), Number(data.ordinal ?? 0))
          if (event.type === "session.reasoning.delta") {
            const delta = typeof data.delta === "string" ? data.delta : ""
            if (!delta) continue
            let stream = streams.get(key)
            if (!stream) {
              stream = createStream(data.sessionID, String(data.assistantMessageID ?? ""), Number(data.ordinal ?? 0), Date.now())
            }
            if (stream.ended) continue
            loopGuard.recordReasoning(data.sessionID, delta)
            stream.receivedLength += delta.length
            stream.buffer += delta
            if (stream.buffer.length > maxBufferChars) {
              stream.buffer = stream.buffer.slice(stream.buffer.length - maxBufferChars)
            }
            continue
          }
          if (event.type === "session.reasoning.ended") {
            let stream = streams.get(key)
            if (!stream) {
              stream = createStream(data.sessionID, String(data.assistantMessageID ?? ""), Number(data.ordinal ?? 0), Date.now())
            }
            if (stream.ended) continue
            const text = typeof data.text === "string" ? data.text : ""
            if (text && stream.receivedLength === 0) {
              stream.buffer += text
            }
            stream.receivedLength = Math.max(stream.receivedLength, text.length)
            if (stream.buffer.length > maxBufferChars) {
              stream.buffer = stream.buffer.slice(stream.buffer.length - maxBufferChars)
            }
            finalizeStream(stream)
          }
        }
      } catch (err) {
        if (!abort.signal.aborted) console.error("[reasoning-summary] event subscription failed:", err)
      }
    })()

    return async () => {
      abort.abort()
      for (const controller of controllers) controller.abort()
      controllers.clear()
      for (const stream of streams.values()) clearTimer(stream)
      streams.clear()
      latestBySession.clear()
      modelBackoff.clear()
      toolNames.clear()
      interrupting.clear()
      await hookRegistration?.dispose()
      await registration.dispose()
    }
  },
})
