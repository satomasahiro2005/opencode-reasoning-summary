# opencode-reasoning-summary

An OpenCode V2 plugin that live-summarizes a reasoning model's thinking with a separate model, shows the summary above the composer, and guards against runaway reasoning loops.

- **Live reasoning summary**: listens to `session.reasoning.*`, summarizes new reasoning fragments with `ctx.experimental.generate.text()` every 10 seconds (configurable), and displays the running summary in the TUI's `session.composer.top` slot.
- **No main-context pollution**: the summarizer runs as a stateless side request. It does not create a session, call tools, or enter the main transcript.
- **Free-model first with fallback**: defaults to `opencode/deepseek-v4.1-flash-free` and optionally falls back to another model on rate limits.
- **Loop guard**: detects repeated identical tool calls, repeated reasoning text, and summarizer-reported `LOOP:` flags. When a loop is detected it injects a corrective system prompt into the next outgoing model request via the `context` hook, without persisting the prompt in history.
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
| `loopGuardToolRepeats` | `3` | Consecutive identical tool calls that trigger a loop detection. |
| `loopGuardReasoningRepeats` | `4` | Occurrences of the same trailing text window that trigger detection. |
| `loopGuardReasoningWindowChars` | `80` | Size of the repeated reasoning text window. |
| `loopGuardReasoningMaxChars` | `12000` | Recent reasoning text kept per session for repetition checks. |
| `loopGuardCooldownMs` | `20000` | Minimum time between loop detections for one session. |
| `loopGuardMaxPerSession` | `5` | Maximum number of corrective prompts per session. |
| `loopGuardPendingTtlMs` | `30000` | How long a detected loop may wait for the next model request before expiring. |
| `loopGuardPrompt` | built-in | Custom corrective prompt. `{reason}` is replaced with the detection detail. |

## Loop guard

The loop guard watches three signals:

1. **Repeated tool calls** — the same tool with the same input (key-order independent) is called `loopGuardToolRepeats` times in a row.
2. **Repeated reasoning text** — the trailing reasoning repeats the same text window `loopGuardReasoningRepeats` times within recent output.
3. **Summarizer flag** — the summarizer is instructed to prefix its output with `LOOP:` when the reasoning is clearly going in circles. The marker is stripped before display and schedules the guard.

On detection, the plugin:

1. Emits an RPC `loop` event with `phase: "detected"` so the TUI can show an alert.
2. Queues a corrective prompt for that session.
3. On the next agent-loop model request, appends the corrective prompt to `event.system` in the `context` hook (`ctx.session.hook("context", ...)`) and emits the `loop` event again with `phase: "injected"`. The edit applies only to that outgoing request and is not persisted to session history or config.

The default prompt tells the model to stop repeating itself, separate verified facts from assumptions, change its approach, and report a blocker instead of looping. A generation that loops within a single request cannot be interrupted by this hook; the correction applies from the next request, and the summarizer flag/summary still exposes the situation in the UI.

## RPC

Plugin RPC id: `masahiro.reasoning-summary`.

- Method `get` with `{ "sessionID": "ses_..." }` returns the latest summary state:
  `{ sessionID, found, status, summary, startedAt, updatedAt, elapsedMs, error }`
- Event `state` — summary state updates.
- Event `loop` — `{ sessionID, kind: "tool" | "reasoning" | "summary", detail, at, phase: "detected" | "injected" }`

```sh
opencode api post /api/rpc/masahiro.reasoning-summary/get \
  --data '{"input":{"sessionID":"ses_..."}}'
```

## Limitations

- TUI labels are Japanese (`思考中`, `思考完了`, `ループ検出`); `language` controls the model-generated summary text.
- Free models are subject to OpenCode's shared free-usage limits (HTTP 429). Use `fallbackModel` or a paid model if you need summaries to keep updating when the free limit is exhausted.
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
