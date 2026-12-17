import { describe, expect, test } from "bun:test"
import {
  buildLoopGuardPrompt,
  findRepeatedSuffix,
  LoopGuard,
  parseSummaryLoopFlag,
  toolCallHash,
  type LoopDetection,
  type LoopGuardConfig,
} from "../loop-guard.ts"

function makeConfig(overrides: Partial<LoopGuardConfig> = {}): LoopGuardConfig {
  return {
    enabled: true,
    interrupt: true,
    toolRepeats: 3,
    reasoningRepeats: 4,
    reasoningWindowChars: 80,
    reasoningMaxChars: 12_000,
    tokenRepeats: 8,
    cooldownMs: 20_000,
    maxPerSession: 5,
    pendingTtlMs: 30_000,
    prompt: "",
    ...overrides,
  }
}

function setup(overrides: Partial<LoopGuardConfig> = {}) {
  let now = 1_000
  const detections: Array<{ sessionID: string; detection: LoopDetection }> = []
  const guard = new LoopGuard(
    makeConfig(overrides),
    (sessionID, detection) => detections.push({ sessionID, detection }),
    () => now,
  )
  return {
    guard,
    detections,
    advance(ms: number) {
      now += ms
    },
  }
}

describe("tool call loop detection", () => {
  test("triggers after the configured number of identical consecutive tool calls", () => {
    const { guard, detections } = setup()
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    expect(detections).toHaveLength(0)
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    expect(detections).toHaveLength(1)
    expect(detections[0]?.detection.kind).toBe("tool")
    expect(detections[0]?.detection.detail).toContain("read")
    expect(guard.consumePending("s1")?.kind).toBe("tool")
    expect(guard.consumePending("s1")).toBeUndefined()
  })

  test("multiple identical calls inside one step count once", () => {
    const { guard, detections } = setup()
    guard.recordToolCall("s1", "read", { path: "a.ts" }, "m1")
    guard.recordToolCall("s1", "read", { path: "a.ts" }, "m1")
    guard.recordToolCall("s1", "read", { path: "a.ts" }, "m1")
    expect(detections).toHaveLength(0)
    guard.recordToolCall("s1", "read", { path: "a.ts" }, "m2")
    expect(detections).toHaveLength(0)
    guard.recordToolCall("s1", "read", { path: "a.ts" }, "m3")
    expect(detections).toHaveLength(1)
  })

  test("resets on a different tool or different input", () => {
    const { guard, detections } = setup()
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    guard.recordToolCall("s1", "read", { path: "b.ts" })
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    guard.recordToolCall("s1", "grep", { path: "a.ts" })
    expect(detections).toHaveLength(0)
  })

  test("hashes tool input independently of key order", () => {
    expect(toolCallHash("edit", { a: 1, b: { c: 2, d: 3 } })).toBe(
      toolCallHash("edit", { b: { d: 3, c: 2 }, a: 1 }),
    )
    expect(toolCallHash("edit", { a: 1 })).not.toBe(toolCallHash("read", { a: 1 }))
  })

  test("resetTurn clears partial repetition", () => {
    const { guard, detections } = setup()
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    guard.resetTurn("s1")
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    expect(detections).toHaveLength(0)
    guard.recordToolCall("s1", "read", { path: "a.ts" })
    expect(detections).toHaveLength(1)
  })
})

describe("reasoning repetition detection", () => {
  test("triggers on repeated reasoning text", () => {
    const { guard, detections, advance } = setup()
    const unit = "I keep checking the same cache eviction path again without new evidence. "
    for (let i = 0; i < 12; i++) {
      advance(1_000)
      guard.recordReasoning("s1", unit)
    }
    expect(detections.some((d) => d.detection.kind === "reasoning")).toBe(true)
  })

  test("does not trigger on varied reasoning", () => {
    const { guard, detections, advance } = setup()
    for (let i = 0; i < 40; i++) {
      advance(1_000)
      guard.recordReasoning("s1", `Step ${i}: inspecting module ${i} and checking condition ${i * 7 % 13}. `)
    }
    expect(detections).toHaveLength(0)
  })

  test("cooldown suppresses duplicate detections", () => {
    const { guard, detections, advance } = setup({ cooldownMs: 60_000 })
    const unit = "Repeating the exact same paragraph over and over again without progress. "
    for (let i = 0; i < 12; i++) {
      advance(1_000)
      guard.recordReasoning("s1", unit)
    }
    const first = detections.length
    for (let i = 0; i < 12; i++) {
      advance(1_000)
      guard.recordReasoning("s1", unit)
    }
    expect(first).toBeGreaterThan(0)
    expect(detections.length).toBe(first)
  })
})

describe("token-level and output repetition", () => {
  test("detects the same token repeated in reasoning and requests an interrupt", () => {
    const { guard, detections, advance } = setup()
    for (let i = 0; i < 6; i++) {
      advance(500)
      guard.recordReasoning("s1", "の".repeat(8))
    }
    const found = detections.find((d) => d.detection.kind === "reasoning")
    expect(found).toBeDefined()
    expect(found?.detection.action).toBe("interrupt")
    expect(found?.detection.detail).toContain("トークン")
    expect(guard.pendingFor("s1")).toBeUndefined()
  })

  test("falls back to a nudge when interrupt is disabled", () => {
    const { guard, detections, advance } = setup({ interrupt: false })
    for (let i = 0; i < 6; i++) {
      advance(500)
      guard.recordReasoning("s1", "の".repeat(8))
    }
    const found = detections.find((d) => d.detection.kind === "reasoning")
    expect(found?.detection.action).toBe("nudge")
    expect(guard.pendingFor("s1")?.action).toBe("nudge")
  })

  test("detects repeated output tokens", () => {
    const { guard, detections, advance } = setup()
    for (let i = 0; i < 4; i++) {
      advance(500)
      guard.recordText("s1", "テスト".repeat(10))
    }
    const found = detections.find((d) => d.detection.kind === "text")
    expect(found).toBeDefined()
    expect(found?.detection.action).toBe("interrupt")
    expect(found?.detection.detail).toContain("出力")
  })

  test("ignores decorative separators in output", () => {
    const { guard, detections, advance } = setup()
    for (let i = 0; i < 25; i++) {
      advance(500)
      guard.recordText("s1", "=".repeat(20))
    }
    expect(detections).toHaveLength(0)
  })

  test("detects a repeated short phrase in reasoning via findRepeatedSuffix", () => {
    const loop = findRepeatedSuffix("i will check it ".repeat(4), {
      maxPeriod: 80,
      minRepeats: 4,
      minChars: 40,
    })
    expect(loop).toBeDefined()
    expect(loop?.period).toBe("i will check it ".length)
    expect(loop?.count).toBeGreaterThanOrEqual(4)
  })
})

describe("summarizer loop flag", () => {
  test("strips LOOP marker", () => {
    expect(parseSummaryLoopFlag("LOOP: 同じ調査を繰り返している")).toEqual({
      loop: true,
      text: "同じ調査を繰り返している",
    })
    expect(parseSummaryLoopFlag("[LOOP] 堂々巡り")).toEqual({ loop: true, text: "堂々巡り" })
    expect(parseSummaryLoopFlag("LOOP - stuck")).toEqual({ loop: true, text: "stuck" })
  })

  test("leaves ordinary summary untouched", () => {
    expect(parseSummaryLoopFlag("調査を続けている")).toEqual({
      loop: false,
      text: "調査を続けている",
    })
    expect(parseSummaryLoopFlag("looping through files")).toEqual({
      loop: false,
      text: "looping through files",
    })
  })

  test("summary flag schedules a pending prompt", () => {
    const { guard, detections } = setup()
    guard.flagSummary("s1")
    expect(detections[0]?.detection.kind).toBe("summary")
    expect(guard.pendingFor("s1")?.kind).toBe("summary")
  })
})

describe("pending prompt", () => {
  test("expires after pendingTtlMs", () => {
    const { guard, advance } = setup({ pendingTtlMs: 5_000 })
    guard.flagSummary("s1")
    advance(6_000)
    expect(guard.consumePending("s1")).toBeUndefined()
  })

  test("builds the default and custom guard prompts", () => {
    const custom = buildLoopGuardPrompt("same read call", "Custom: {reason}")
    expect(custom).toBe("[Automatic loop guard]\nCustom: same read call")
    const fallback = buildLoopGuardPrompt("same read call")
    expect(fallback).toContain("reasoning loop detector")
    expect(fallback).toContain("same read call")
  })

  test("disabled guard ignores all signals", () => {
    const { guard, detections } = setup({ enabled: false })
    guard.recordToolCall("s1", "read", {})
    guard.recordToolCall("s1", "read", {})
    guard.recordToolCall("s1", "read", {})
    guard.flagSummary("s1")
    expect(detections).toHaveLength(0)
    expect(guard.pendingFor("s1")).toBeUndefined()
  })
})
