import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createSignal, Show } from "solid-js"
import {
  ReasoningSummaryRpc,
  type ReasoningSummaryLoop,
  type ReasoningSummaryState,
} from "./rpc.ts"

export default Plugin.define({
  id: "masahiro.reasoning-summary.tui",
  setup(context) {
    const rpc = context.client.rpc(ReasoningSummaryRpc)
    const theme = context.theme
    const options = (context.options ?? {}) as Record<string, unknown>
    const doneVisibleMs = Number(options.doneVisibleMs) > 0 ? Number(options.doneVisibleMs) : 4000
    const loopAlertVisibleMs = Number(options.loopAlertVisibleMs) > 0 ? Number(options.loopAlertVisibleMs) : 12_000
    const warning = () => theme.text.feedback?.warning?.base ?? theme.text.base

    const [states, setStates] = createSignal<Record<string, ReasoningSummaryState>>({})
    const [alerts, setAlerts] = createSignal<Record<string, ReasoningSummaryLoop>>({})
    const [now, setNow] = createSignal(Date.now())
    const hydrated = new Set<string>()
    let disposed = false

    const clock = setInterval(() => setNow(Date.now()), 1000)
    const accept = (state: ReasoningSummaryState) => {
      if (disposed || !state?.sessionID) return
      setStates((prev) => {
        const existing = prev[state.sessionID]
        if (existing && existing.updatedAt > state.updatedAt) return prev
        return { ...prev, [state.sessionID]: state }
      })
    }

    const acceptLoop = (alert: ReasoningSummaryLoop) => {
      if (disposed || !alert?.sessionID) return
      setAlerts((prev) => ({ ...prev, [alert.sessionID]: alert }))
    }

    const off = rpc.events.on("state", (event) => {
      accept(event.data as unknown as ReasoningSummaryState)
    })
    const offLoop = rpc.events.on("loop", (event) => {
      acceptLoop(event.data as unknown as ReasoningSummaryLoop)
    })

    const Summary = (props: { sessionID: string }) => {
      const state = () => states()[props.sessionID]
      const alert = () => alerts()[props.sessionID]

      const hydrate = () => {
        const sessionID = props.sessionID
        if (!sessionID || hydrated.has(sessionID)) return
        hydrated.add(sessionID)
        void rpc
          .get({ sessionID })
          .then((result) => accept(result as unknown as ReasoningSummaryState))
          .catch(() => {})
      }

      createEffect(hydrate)

      const elapsed = () => {
        const s = state()
        if (!s || !s.found) return 0
        if (s.status === "done") return Math.max(0, Math.round(s.elapsedMs / 1000))
        return Math.max(0, Math.floor((now() - s.startedAt) / 1000))
      }

      const summaryVisible = () => {
        const s = state()
        if (!s || !s.found) return false
        if (s.status === "thinking" || s.status === "error") return true
        if (s.status === "done") return now() - s.updatedAt < doneVisibleMs
        return false
      }

      const alertVisible = () => {
        const a = alert()
        return !!a && now() - a.at < loopAlertVisibleMs
      }

      const visible = () => summaryVisible() || alertVisible()

      const heading = () => {
        const s = state()
        if (!s) return ""
        if (s.status === "done") return `思考完了 · ${elapsed()}秒`
        if (s.status === "error") return `思考 · ${elapsed()}秒`
        return `思考中 · ${elapsed()}秒`
      }

      const alertText = () => {
        const a = alert()
        if (!a) return ""
        const prefix = `ループ検出 · ${a.detail} — `
        if (a.phase === "detected") {
          return prefix + (a.action === "interrupt" ? "実行を中断します" : "次回のモデル呼び出しで修正プロンプトを注入")
        }
        if (a.phase === "applied") {
          return prefix + (a.action === "interrupt" ? "実行を中断し、修正プロンプトを送信しました" : "修正プロンプトを注入しました")
        }
        return prefix + (a.action === "interrupt" ? "自動中断に失敗しました" : "修正プロンプトの注入に失敗しました")
      }

      const detail = () => {
        const s = state()
        if (!s) return ""
        if (s.summary) return s.summary
        if (s.error) return s.error
        return ""
      }

      return (
        <Show when={visible()}>
          <box flexDirection="column" paddingLeft={2} paddingRight={2} marginBottom={1}>
            <Show when={summaryVisible()}>
              <text wrapMode="word">
                <span style={{ fg: theme.text.muted }}>{heading()}</span>
              </text>
              <Show when={detail()}>
                <text wrapMode="word" fg={theme.text.base}>
                  {detail()}
                </text>
              </Show>
            </Show>
            <Show when={alertVisible()}>
              <text wrapMode="word" fg={warning()}>
                {alertText()}
              </text>
            </Show>
          </box>
        </Show>
      )
    }

    const unregister = context.ui.slot({
      append: "session.composer.top",
      render: ({ sessionID }) => <Summary sessionID={sessionID} />,
    })

    return () => {
      disposed = true
      clearInterval(clock)
      off()
      offLoop()
      unregister()
    }
  },
})
