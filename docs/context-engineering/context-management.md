# Context Management — Architecture

The core problem: `messages[]` grows unbounded each turn. At some point it exceeds the model's context window and the API rejects the request. Context management decides what to keep, what to drop, and what to inject.

```mermaid
flowchart TD
    MS["Message Store\nagent.ts\nmessages[] grows each turn"]
    TC["Token Counter\ncounts tokens in history"]
    CB["Context Budget\nenforces token ceiling"]
    PR["Pruner\ndrops oldest messages\n(sliding window)"]
    SM["Summarizer\ncompresses old turns\n(optional LLM call)"]
    SP["System Prompt\nalways pinned — never pruned"]
    CI["Context Injector\nadds file contents per request\n(SharedContext in orchestrator)"]
    FM["Final Messages Array\nassembled, ready to send"]
    OA["OpenAI API\nhard token limit"]

    MS -->|"①  measure"| TC
    TC -.->|"②  token count"| CB
    MS -->|"③  check"| CB
    CB -->|"④  over limit"| PR
    CB -.->|"⑤  compress (optional)"| SM
    PR -.->|"⑥  trim history"| MS
    SM -.->|"⑦  inject summary msg"| MS
    SP -->|"⑧  always first"| FM
    CI -->|"⑨  inject per request"| FM
    MS -->|"⑩  pruned history"| FM
    FM -->|"⑪  send"| OA
```

## Flow — step by step

| Step | From → To | What happens |
|---|---|---|
| ① | Message Store → Token Counter | Measure tokens across the full history |
| ② | Token Counter → Context Budget | Report the token count |
| ③ | Message Store → Context Budget | Check whether the history is over the ceiling |
| ④ | Context Budget → Pruner | Triggered when over the token limit |
| ⑤ | Context Budget → Summarizer | Optional path — compress instead of just dropping |
| ⑥ | Pruner → Message Store | Drop oldest non-system messages to fit the budget |
| ⑦ | Summarizer → Message Store | Inject a single summary message in place of dropped turns |
| ⑧ | System Prompt → Final Messages | Always pinned as the first message |
| ⑨ | Context Injector → Final Messages | Add per-request file contents / task outputs |
| ⑩ | Message Store → Final Messages | Append the pruned conversation history |
| ⑪ | Final Messages → OpenAI API | Send the assembled array to the model |

## Systems

| # | System | File | Status | Role |
|---|---|---|---|---|
| 1 | **Message Store** | `src/agent.ts` | ✅ exists | Raw `messages[]` array — grows every turn |
| 2 | **Token Counter** | — | ❌ not built | Counts tokens across all messages |
| 3 | **Context Budget** | — | ❌ not built | Enforces a max-token ceiling, triggers pruning |
| 4 | **Pruner** | `src/pruner.ts` | ✅ exists | Drops oldest non-system messages (sliding window) — see [pruner.md](./pruner.md) |
| 5 | **Summarizer** | `src/summarizer.ts` | ✅ exists | Compresses old turns into one summary message — see [conversation-history-compressor.md](./conversation-history-compressor.md) |
| 6 | **System Prompt** | `src/agent.ts` | ✅ exists | Always pinned as first message — never removed |
| 7 | **Context Injector** | `src/orchestrator.ts` | ✅ exists | `SharedContext` injects file contents / task outputs per request |
| 8 | **OpenAI API** | — | ✅ external | Hard token limit — rejects if exceeded |

## Key strategies to implement

| Strategy | How it works | Trade-off |
|---|---|---|
| **Sliding window** | Keep last N messages only | Simple but loses early context |
| **Token budget** | Prune until total tokens < ceiling | Precise but needs a tokeniser |
| **Summarization** | LLM compresses old turns into one message | Preserves meaning, costs an extra call |
| **Selective injection** | Only inject file contents relevant to the current task | Reduces noise, needs relevance scoring |

## What exists today

- `Agent.messages[]` grows unbounded — no pruning or token counting.
- `SharedContext` in `Orchestrator` injects project file contents per task, but with no size limit.
- `TokenCounter` (`src/counter.ts`) accumulates token usage across agent runs.
- `compressHistory` (`src/summarizer.ts`) compresses old messages via a message-count threshold.
- `pruneHistory` (`src/pruner.ts`) drops oldest messages (sliding window) — synchronous, no LLM cost.
- Both are wired into `Agent` via `pruningThreshold` and `compressionThreshold` options. Token budget and Context Budget nodes are not yet built.
