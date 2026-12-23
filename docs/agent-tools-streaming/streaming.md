# Streaming Architecture

Text deltas flow from OpenAI → `runAgent` → `Agent` → REPL → stdout in real time.  
Tool calls are executed in a side loop before the stream continues.

```mermaid
flowchart LR
    REPL["REPL\nindex.ts"]
    Agent["Agent\nagent.ts"]
    runAgent["runAgent\nrunner.ts\nstream:true + onChunk"]
    OpenAI["OpenAI API\nstreams chunks"]
    ToolRunner["Tool Runner\ntools.ts"]
    stdout["stdout\nprocess.stdout"]

    REPL -->|"① sendStream()"| Agent
    Agent -->|"② onChunk cb"| runAgent
    runAgent -->|"③ stream req"| OpenAI
    OpenAI -.->|"④ delta chunks"| runAgent
    runAgent -->|"⑤ tool call"| ToolRunner
    ToolRunner -.->|"⑥ result"| runAgent
    runAgent -.->|"⑦ onChunk(delta)"| Agent
    Agent -.->|"⑧ delta"| REPL
    REPL -->|"⑨ write(delta)"| stdout
```

## Flow (numbered steps)

| # | From → To | What happens |
|---|---|---|
| ① | REPL → Agent | User input triggers `sendStream()` on the `Agent` instance |
| ② | Agent → runAgent | Agent appends user message to history and calls `runAgent()` with an `onChunk` callback |
| ③ | runAgent → OpenAI | `runAgent` opens a streaming chat completion request (`stream: true`) |
| ④ | OpenAI → runAgent | API returns a stream of delta chunks (text content + tool call fragments) |
| ⑤ | runAgent → ToolRunner | When a complete tool call is assembled from deltas, it is dispatched to the tool runner |
| ⑥ | ToolRunner → runAgent | Tool result is returned and appended to messages; loop re-enters step ③ |
| ⑦ | runAgent → Agent | Each text delta fires the `onChunk(delta)` callback back to the caller |
| ⑧ | Agent → REPL | Agent forwards the delta to the REPL's stream handler |
| ⑨ | REPL → stdout | REPL writes the delta immediately with `process.stdout.write()` |

## Systems

| System | File | Role |
|---|---|---|
| **REPL** | `src/index.ts` | Calls `sendStream()`, writes deltas to stdout as they arrive |
| **Agent** | `src/agent.ts` | Holds conversation history, passes `onChunk` callback to `runAgent` |
| **runAgent()** | `src/runner.ts` | Opens the stream with `stream: true`, fires `onChunk` on each text delta |
| **OpenAI API** | — | Returns streamed chunks (content + tool call deltas) |
| **Tool Runner** | `src/tools.ts` | Executed in a side loop when tool calls arrive mid-stream |
| **stdout** | — | Receives and prints each delta immediately |

## Key implementation points

- Solid arrows = request/call path
- Dashed arrows = streaming / async response path
- Tool calls are accumulated from deltas, then executed in parallel after the stream ends
- `onChunk` is optional — omitting it silently streams without output (used by `Agent.send()`)
