# opencode-reasoning-summary

An OpenCode V2 plugin that live-summarizes a reasoning model's thinking with a separate model, shows the summary above the composer, and guards against runaway reasoning loops.

- **Live reasoning summary**: listens to `session.reasoning.*`, summarizes new reasoning fragments with `ctx.experimental.generate.text()` every 10 seconds (configurable), and displays the running summary in the TUI's `session.composer.top` slot.
- **No main-context pollution**: the summarizer runs as a stateless side request. It does not create a session, call tools, or enter the main transcript.
- **Free-model first with fallback**: defaults to `opencode/deepseek-v4.1-flash-free` and optionally falls back to another model on rate limits.
- **Loop guard**: detects repeated identical tool calls, repeated reasoning/output text, same-token/short-pattern loops, and summarizer-reported `LOOP:` flags. Tool/summary loops inject a corrective system prompt into the next outgoing model request via the `context` hook. In-stream reasoning/output loops can interrupt the running execution, then resume it with a synthetic corrective steering message.
- **RPC surface**: other clients and plugins can read the latest summary state and subscribe to summary updates and loop alerts.

## Requirements

- OpenCode V2 (`>= 2.5.0`, tested on 2.5.1)
- A provider/model configured in OpenCode that exposes the sessionless generation API

## Install

```sh
opencode plugin add github:satomasahiro2005/opencode-reasoning-summary
```

Or configure it manually in `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "github:satomasahiro2005/opencode-reasoning-summary",
      "options": {
        "model": "opencode/deepseek-v4.1-flash-free",
        "fallbackModel": "opencode-go/deepseek-v4.1-flash",
        "language": "Japanese",
        "intervalMs": 10000
      }
    }
  ]
}
```

For local development, point `package` at the checkout directory instead.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `model` | `opencode/deepseek-v4.1-flash-free` | Model used for summarization (`provider/model`). |
| `fallbackModel` | none | Model tried when the primary model is rate-limited or unavailable. |
| `language` | `Japanese` | Language the summary is written in. |
| `intervalMs` | `10000` | How often new reasoning is summarized while streaming (min 2000). |
| `minChunkChars` | `30` | Minimum pending reasoning characters before a live summary call. |
| `maxChunkChars` | `6000` | Maximum fragment characters sent in one summary call; leftovers are processed next tick. |
| `finalMaxChunks` | `3` | Maximum summary calls used to flush the remaining fragment when reasoning ends. |
| `requestTimeoutMs` | `45000` | Timeout for each summary request. |
| `maxSummaryChars` | `800` | Maximum displayed summary length. |
| `loopGuard` | `true` | Enable the loop guard. |
| `loopGuardInterrupt` | `true` | Interrupt in-stream reasoning/output loops, then resume with a corrective steering message. Set to `false` to use the next-request hook nudge instead. |
| `loopGuardToolRepeats` | `4` | Consecutive identical tool calls across separate assistant steps that trigger a loop detection (nudge). Multiple identical calls inside one step count once. |
| `loopGuardTokenRepeats` | `8` | Repeats of a short trailing pattern that trigger a detection for reasoning (`>= 8` in visible output and at least 96 characters). |
| `loopGuardReasoningRepeats` | `4` | Occurrences of the same trailing text window that trigger detection (reasoning and visible output). |
| `loopGuardReasoningWindowChars` | `80` | Size of the repeated text window. |
| `loopGuardReasoningMaxChars` | `12000` | Recent reasoning/output text kept per session for repetition checks. |
| `loopGuardCooldownMs` | `20000` | Minimum time between loop detections for one session. |
| `loopGuardMaxPerSession` | `5` | Maximum number of corrective actions per session. |
| `loopGuardPendingTtlMs` | `30000` | How long a detected loop may wait for the next model request before expiring. |
| `loopGuardPrompt` | built-in | Custom corrective prompt. `{reason}` is replaced with the detection detail. |

## Loop guard

The loop guard watches these signals:

1. **Repeated tool calls** — the same tool with the same input (key-order independent) is called `loopGuardToolRepeats` times in a row across separate assistant steps. Multiple identical calls inside one assistant step (for example a parallel batch) count once. Action: `nudge`.
2. **Reasoning repetition** — reasoning output repeats the same text window `loopGuardReasoningRepeats` times, or ends with the same short token pattern repeated `loopGuardTokenRepeats` times. Action: `interrupt` (or `nudge` when `loopGuardInterrupt` is `false`).
3. **Output repetition** — visible assistant output repeats the same text window, or ends with a repeated short pattern (stricter thresholds; pure punctuation separators are ignored). Action: `interrupt` (or `nudge`).
4. **Summarizer flag** — the summarizer is instructed to prefix its output with `LOOP:` when the reasoning is clearly going in circles. The marker is stripped before display. Action: `nudge`.

Actions:

- **`nudge`**: queues a corrective prompt. On the next agent-loop model request, the plugin appends it to `event.system` in the `context` hook (`ctx.session.hook("context", ...)`). The edit applies only to that outgoing request and is not persisted to session history or config.
- **`interrupt`**: calls `ctx.session.interrupt({ sessionID, resume: false })` to stop the runaway generation immediately, then sends the corrective prompt as a synthetic steering message via `ctx.session.synthetic({ sessionID, text, description, metadata, delivery: "steer", resume: true })`. The session resumes in a new execution. The synthetic message is persisted in the transcript, but the UI shows only its short description (`ループガード: 繰り返しを中断して修正を指示`) while the model reads the full text.

For every detection the plugin emits an RPC `loop` event with `action` (`"nudge" | "interrupt"`) and `phase` (`"detected" | "applied" | "failed"`). The TUI shows the alert above the composer and auto-hides it after 12 seconds.

The default corrective prompt tells the model to stop repeating itself, separate verified facts from assumptions, change its approach, and report a blocker instead of looping. Set `loopGuardPrompt` to replace it (`{reason}` is replaced with the detection detail).

## RPC

Plugin RPC id: `masahiro.reasoning-summary`.

- Method `get` with `{ "sessionID": "ses_..." }` returns the latest summary state:
  `{ sessionID, found, status, summary, startedAt, updatedAt, elapsedMs, error }`
- Event `state` — summary state updates.
- Event `loop` — `{ sessionID, kind: "tool" | "reasoning" | "text" | "summary", detail, at, action: "nudge" | "interrupt", phase: "detected" | "applied" | "failed" }`

```sh
opencode api post /api/rpc/masahiro.reasoning-summary/get \
  --data '{"input":{"sessionID":"ses_..."}}'
```

## Limitations

- TUI labels are Japanese (`思考中`, `思考完了`, `ループ検出`); `language` controls the model-generated summary text.
- Free models are subject to OpenCode's shared free-usage limits (HTTP 429). Use `fallbackModel` or a paid model if you need summaries to keep updating when the free limit is exhausted.
- The loop guard watches reasoning and visible output deltas. Streaming tool-call argument text is not monitored for token loops.
- A request that deliberately asks the model to repeat text can be interrupted as a token loop. Raise the thresholds or set `loopGuardInterrupt: false` / `loopGuard: false` if you do not want automatic interruption.
- In interrupt mode the corrective message is a synthetic message in the transcript, not a system-only hook edit. The `context` hook nudge path does not persist anything.
- After an automatic interrupt, further detections in the same session are throttled by `loopGuardCooldownMs` and capped by `loopGuardMaxPerSession`.
- Summary quality and latency depend on the summarizer model. The summary is a side aid, not a replacement for the raw reasoning.
- OpenCode's plugin API is evolving. This plugin targets 2.5.x.

## Development

```sh
bun test
```

- `index.ts` — server part: event subscription, summarizer orchestration, `context` hook, RPC.
- `loop-guard.ts` — pure loop detection, prompt building, and loop-flag parsing.
- `rpc.ts` — shared RPC contract and types.
- `tui.tsx` — TUI part: `session.composer.top` slot.
- `test/loop-guard.test.ts` — unit tests for the loop guard.

## License

MIT
