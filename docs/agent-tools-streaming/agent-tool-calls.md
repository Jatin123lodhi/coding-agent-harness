# Agent with Tool Calls — Architecture

`runAgent()` is the core loop: call OpenAI → receive `tool_calls` → execute via Tool Runner → feed results back → repeat until a plain reply is returned.

```mermaid
flowchart LR
    REPL["REPL\nindex.ts"]
    Agent["Agent\nagent.ts\nmanages history"]
    runAgent["runAgent\norchestrator.ts\n① call OpenAI\n② run tools\n③ repeat"]
    OpenAI["OpenAI API\nreturns tool_calls"]
    ToolRunner["Tool Runner\ntools.ts"]
    FS["File System\nread / write / list"]
    ToolDefs["Tool Definitions\nread_file · write_file · list_files"]

    REPL -->|"user msg"| Agent
    Agent -->|"call"| runAgent
    runAgent -->|"request"| OpenAI
    OpenAI -.->|"tool_calls"| runAgent
    runAgent -->|"execute"| ToolRunner
    ToolRunner -.->|"result"| runAgent
    ToolRunner -->|"fs ops"| FS
    ToolDefs -.->|"schema"| runAgent
    runAgent -.->|"reply"| Agent
    Agent -.->|"print"| REPL
```

## Systems

| System | File | Role |
|---|---|---|
| **REPL** | `src/index.ts` | Entry point — reads user input, prints final reply |
| **Agent** | `src/agent.ts` | Maintains conversation history across turns, calls `runAgent` |
| **runAgent()** | `src/orchestrator.ts` | The agentic loop — calls OpenAI, executes tool calls, repeats until done |
| **OpenAI API** | — | Returns a response with optional `tool_calls` array |
| **Tool Runner** | `src/tools.ts` | Dispatches tool calls to the right implementation, sandboxed to project root |
| **File System** | — | Actual `read_file`, `write_file`, `list_files` operations |
| **Tool Definitions** | `src/tools.ts` | JSON schemas passed to OpenAI so it knows what tools exist |

## Loop behaviour

```
while steps < maxSteps:
    response = OpenAI(messages, tools)
    if no tool_calls → return reply        ← done
    execute all tool_calls in parallel
    append results to messages
    continue loop
```
