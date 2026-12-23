# Pruner

Keeps the `messages[]` array within a fixed message-count ceiling by dropping the oldest non-system messages before each agent turn. It is a **pure, synchronous function** — no LLM call, no async, no cost.

---

## Components

| File | Role | Responsibility |
|---|---|---|
| `src/pruner.ts` | **NEW** | Exports `pruneHistory(messages, maxMessages)`. Slices the oldest messages out of the history array while always preserving the system message and keeping tool-call/result pairs intact. |
| `src/agent.ts` | **EDIT** | Adds `pruningThreshold?: number` to the constructor options and calls `maybePrune()` synchronously at the top of every `send()` / `sendStream()` turn, before compression. |
| `src/summarizer.ts` | unchanged | The pruner runs first. If `compressionThreshold` is also set, the compressor runs second as a semantic fallback. |

---

## Flow Diagram

```mermaid
flowchart TD
    UT["User turn\nsend() / sendStream()"]
    TH{"messages.length - 1\n>= pruningThreshold?"}
    PR["pruneHistory()\nsrc/pruner.ts\nslice oldest · adjust for tool pairs"]
    MC["messages[] trimmed\n[system · kept tail]"]
    CM{"compressionThreshold\nalso set?"}
    CP["compressHistory()\nsrc/summarizer.ts"]
    PU["push user message\nto messages[]"]
    RA["runAgent()\nrunner.ts"]

    UT --> TH
    TH -->|NO| CM
    TH -->|YES| PR
    PR --> MC
    MC --> CM
    CM -->|YES + still over threshold| CP
    CM -->|NO| PU
    CP --> PU
    PU --> RA
```

---

## Step-by-Step Flow

| Step | What happens |
|---|---|
| **1 — Threshold check** | `maybePrune()` checks `messages.length - 1 >= pruningThreshold`. The `-1` excludes the system message. If not over the limit, returns immediately. |
| **2 — Calculate drop count** | `dropCount = history.length - maxMessages` — the number of messages to remove from the front of the non-system history. |
| **3 — Adjust for tool pairs** | The drop boundary is advanced forward while `history[dropCount].role === 'tool'`. This ensures an assistant tool-call message is never separated from its following tool-result messages. |
| **4 — Slice and rebuild** | `history.slice(dropCount)` produces the kept tail. The system message is prepended back: `[system, ...kept]`. |
| **5 — Compression check (optional)** | If `compressionThreshold` is also configured and history is still over that threshold, `maybeCompress()` runs next and produces an LLM summary instead of raw messages. |
| **6 — Normal turn proceeds** | New user message is pushed and `runAgent()` is called as usual. |

---

## Key Design Decisions

**Pure synchronous function — no cost.**
Unlike the summarizer, the pruner makes no API call. It is a simple array slice — suitable as a "hard cap" to prevent context overflow without spending tokens on a summary.

**Tool-call pair integrity.**
If the slice boundary falls inside an assistant tool-call + tool-result sequence, the boundary is moved forward past all `tool`-role messages. This prevents the LLM from seeing orphaned tool results without the matching call that caused them.

**System message is always pinned.**
`pruneHistory` never touches `messages[0]` when it is a system message — it is excluded from the count and always prepended back unchanged.

**Runs before compression.**
In `agent.ts`, `maybePrune()` is synchronous and always runs first. `maybeCompress()` runs after. Set `pruningThreshold` higher than `compressionThreshold` to use them together:
- Compression at 20 messages (preferred — preserves meaning via LLM summary)
- Pruning at 40 messages (hard cap — in case compression is off or slow)

---

## API

```ts
// src/pruner.ts
pruneHistory(
  messages: ChatCompletionMessageParam[],
  maxMessages: number,            // hard cap on non-system message count
): ChatCompletionMessageParam[]   // synchronous, pure — no LLM call
```

```ts
// src/agent.ts — constructor options
new Agent({
  pruningThreshold?: number,      // drop oldest messages when history exceeds this
  compressionThreshold?: number,  // LLM-summarise when history exceeds this (runs after pruning)
  keepLast?: number,              // verbatim tail for compressor (default 4)
  maxSteps?: number,
})
```

---

## Usage Examples

### Pruner only (fastest, no LLM cost)

```ts
import { Agent } from './src/agent.js';

const agent = new Agent({ pruningThreshold: 20 });

// After 20 messages the console shows:
// [pruner] Dropped 2 message(s) — keeping last 20.

for (let i = 0; i < 30; i++) {
  await agent.sendStream(`Turn ${i}`, d => process.stdout.write(d));
}
```

### Pruner as a hard cap, compressor as preferred strategy

```ts
const agent = new Agent({
  compressionThreshold: 20,  // preferred: LLM summary at 20 messages
  pruningThreshold: 40,      // hard cap: drop oldest if ever reaches 40
});
```

### Standalone (without Agent)

```ts
import { pruneHistory } from './src/pruner.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

const messages: ChatCompletionMessageParam[] = [
  { role: 'system',    content: 'You are a helpful assistant.' },
  { role: 'user',      content: 'Turn 1' },
  { role: 'assistant', content: 'Reply 1' },
  { role: 'user',      content: 'Turn 2' },
  { role: 'assistant', content: 'Reply 2' },
  { role: 'user',      content: 'Turn 3' },
];

const trimmed = pruneHistory(messages, 2);
// → [system, {user: Turn 3}, ... wait — keeps last 2]
// [pruner] Dropped 4 message(s) — keeping last 2.
```

---

## Pruner vs Summarizer

| | Pruner | Summarizer |
|---|---|---|
| **Mechanism** | Slice — drops oldest messages | LLM call — compresses old messages |
| **Cost** | Zero (no API call) | One extra API call per compression |
| **Context preserved?** | No — old turns are gone | Yes — meaning is kept in a summary |
| **Speed** | Instant (synchronous) | Async, adds latency |
| **Best for** | Simple tasks, hard token caps | Long complex sessions, context matters |
| **Config key** | `pruningThreshold` | `compressionThreshold` |

---

## Relationship to Context Management Architecture

This component implements the **Pruner** node described in [`context-management.md`](./context-management.md) (step ④ / step ⑥ in the flow). It operates on message count rather than tokens — the full token-budget path (nodes 2 and 3 in the architecture) is not yet built.
