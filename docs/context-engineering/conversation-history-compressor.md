# Conversation History Compressor

Prevents the `messages[]` array in `Agent` from growing unbounded by detecting when history is too long and replacing old messages with a single LLM-generated summary.

---

## Components

| File | Role | Responsibility |
|---|---|---|
| `src/summarizer.ts` | **NEW** | Exports `compressHistory(messages, keepLast?, tokenCounter?)`. Calls `runAgent()` with no tools to summarise old messages, then returns a trimmed messages array. |
| `src/agent.ts` | **EDIT** | Calls `compressHistory` at the top of `send()` and `sendStream()` before each user turn when the threshold is reached. |
| `src/types.ts` | **EDIT** | Adds `compressionThreshold?: number` and `keepLast?: number` options to `AgentConfig`. |
| `src/runner.ts` | unchanged | Used by `compressHistory` as-is — the summariser is just another `runAgent()` call with an empty tools list. |
| `src/counter.ts` | unchanged | Pass a shared `TokenCounter` into `compressHistory` to include compression tokens in the session total. |

---

## Flow Diagram

```mermaid
flowchart TD
    UT["User turn\nsend() / sendStream()"]
    TH{"messages.length - 1\n>= threshold?"}
    CH["compressHistory()\nsrc/summarizer.ts\nslice · LLM call · rebuild"]
    MC["messages[] compressed\n[system · summary · last N]"]
    PU["push user message\nto messages[]"]
    RA["runAgent()\nrunner.ts\nstreams reply, executes tools"]

    UT --> TH
    TH -->|YES| CH
    TH -->|NO| PU
    CH --> MC
    MC --> PU
    PU --> RA
```

---

## Step-by-Step Flow

| Step | What happens |
|---|---|
| **1 — Threshold check** | At the top of every `send()` / `sendStream()`, `agent.ts` checks `messages.length - 1 >= compressionThreshold`. The `-1` excludes the system message. Default threshold: `20`. |
| **2 — Slice the history** | `compressHistory()` separates the array into: system message (always kept) · messages to compress (everything older than `keepLast`) · recent tail (last `keepLast` messages, kept verbatim). |
| **3 — LLM summarisation call** | Old messages are serialised to plain text and passed to `runAgent()` with an empty `tools` list. Single-step, no-tools call — cheap and fast. |
| **4 — Rebuild messages[]** | The compressed array becomes `[system, {role:'assistant', content:'[Summary]…'}, ...tail]`. The agent continues with this shorter array. |
| **5 — Normal turn proceeds** | The new user message is pushed onto the (now shorter) array and `runAgent()` is called as usual. Everything downstream is unchanged. |

---

## Key Design Decisions

**Keep last N verbatim, not last N tokens.**
Counting messages is deterministic and simpler than tokenising. Tool-call sequences always stay together because a tool-call pair is 2 messages, so `keepLast=4` preserves at least 2 full tool round-trips.

**No new API client.**
`compressHistory` reuses the existing `runAgent()` from `runner.ts`. It is just another agent call with an empty tools list — no new infrastructure needed.

**Token accounting.**
Pass a shared `TokenCounter` into `compressHistory` so compression tokens are visible in the session total and not hidden.

---

## API

```ts
// src/summarizer.ts
compressHistory(
  messages: ChatCompletionMessageParam[],
  keepLast?: number,        // default 4
  tokenCounter?: TokenCounter,
): Promise<ChatCompletionMessageParam[]>
```

```ts
// src/agent.ts — constructor options
new Agent({
  maxSteps?: number,
  compressionThreshold?: number,  // default 20 — compress when non-system messages reach this count
  keepLast?: number,              // default 4  — raw messages preserved at the tail
})
```

---

## Usage Example

```ts
import { Agent } from './src/agent.js';
import { TokenCounter } from './src/counter.js';

const tc = new TokenCounter();
const agent = new Agent({
  compressionThreshold: 10,  // compress after 10 non-system messages
  keepLast: 4,               // always preserve the last 4 messages verbatim
});

// After 10 turns the console will show:
// [agent] History reached 10 messages — compressing…
// [agent] Compressed to 5 messages.

for (let i = 0; i < 20; i++) {
  await agent.sendStream(`Turn ${i}: what is ${i} * 2?`, d => process.stdout.write(d));
}
```

---

## Relationship to Context Management Architecture

This component implements the **Summarizer** node described in [`context-management.md`](./context-management.md).
It is triggered by the message-count threshold rather than a token budget (the **Context Budget** node),
which keeps the implementation simple while still preventing unbounded growth.
