# Multi-Agent Orchestration — Architecture

Multiple agents run as parallel workers. The Orchestrator decides which tasks are ready, builds each agent's context, runs them concurrently, stores results, and loops until every task is done or failed.

```mermaid
flowchart TD
    TD["Task Definitions\nAgentTask[]\nid · systemPrompt · dependsOn · writesFiles"]
    SC["Shared Context\nSharedContext\nfiles · projectRoot · extraInfo"]
    FCD["File Conflict Detector\nresolveFileConflicts()\nadds implicit deps for same-file writers"]
    DR["Dependency Resolver\nchecks dependsOn[]\nfinds tasks whose deps are all done"]
    SCH["Scheduler\npicks ready tasks each round\nOrchestrator.run() loop"]
    CI["Context Injector\nbuildUserMessage()\nshared context + dep outputs"]
    AR["Agent Runners\nrunAgent() × N — parallel\nPromise.all"]
    OA["OpenAI API\none call per agent"]
    RS["Result Store\nMap&lt;id, AgentResult&gt;\nreply + full history"]
    FC["Failure Cascade\nskips tasks whose dependency failed"]

    TD -->|"① pass tasks"| FCD
    TD -.->|"② dep graph"| DR
    SC -->|"③ inject"| DR
    FCD -->|"④ add implicit deps"| SCH
    DR -->|"⑤ ready tasks"| SCH
    SCH -->|"⑥ dispatch"| CI
    CI -->|"⑦ task messages"| AR
    AR -->|"⑧ API call"| OA
    AR -.->|"⑨ result"| RS
    AR -.->|"⑩ on error"| FC
    FC -->|"⑪ mark failed"| RS
    RS -.->|"⑫ next round"| SCH
    RS -.->|"dep outputs"| CI
```

## Flow — step by step

| Step | From → To | What happens |
|---|---|---|
| ① | Task Definitions → File Conflict Detector | All tasks passed in; detector scans `writesFiles` |
| ② | Task Definitions → Dependency Resolver | Dep graph (`dependsOn[]`) handed to resolver |
| ③ | Shared Context → Dependency Resolver | Project files / extra info made available |
| ④ | File Conflict Detector → Scheduler | Implicit `dependsOn` added for conflicting writers |
| ⑤ | Dependency Resolver → Scheduler | Tasks whose deps are all complete marked ready |
| ⑥ | Scheduler → Context Injector | Ready batch dispatched for message assembly |
| ⑦ | Context Injector → Agent Runners | Each task gets its full user message (shared ctx + dep outputs) |
| ⑧ | Agent Runners → OpenAI API | Each agent runs its own agentic loop, calls model |
| ⑨ | Agent Runners → Result Store | Completed results stored by task id |
| ⑩ | Agent Runners → Failure Cascade | Error thrown → failure recorded |
| ⑪ | Failure Cascade → Result Store | Downstream dependents marked failed / skipped |
| ⑫ | Result Store → Scheduler | Loop repeats — picks next ready batch |

## Systems

| # | System | File | Role |
|---|---|---|---|
| 1 | **Task Definitions** | caller | `AgentTask[]` — id, systemPrompt, userMessage, dependsOn, writesFiles |
| 2 | **Shared Context** | `src/orchestrator.ts` | Project root, file list, file contents injected into every task |
| 3 | **File Conflict Detector** | `src/orchestrator.ts` `resolveFileConflicts()` | Serializes tasks that write the same file by adding implicit deps |
| 4 | **Dependency Resolver** | `src/orchestrator.ts` `Orchestrator.run()` | Finds tasks whose `dependsOn` deps are all complete |
| 5 | **Scheduler** | `src/orchestrator.ts` round loop | Picks the ready batch each round, detects deadlocks |
| 6 | **Context Injector** | `src/orchestrator.ts` `buildUserMessage()` | Assembles each task's prompt with shared context + dep outputs |
| 7 | **Agent Runners** | `src/orchestrator.ts` `runAgent()` | Executes tasks in parallel via `Promise.all` |
| 8 | **OpenAI API** | external | Each agent calls the model independently |
| 9 | **Result Store** | `src/orchestrator.ts` `Map<string, AgentResult>` | Holds replies and full histories for all completed tasks |
| 10 | **Failure Cascade** | `src/orchestrator.ts` `failed` Set | Skips and marks failed any task whose dependency failed |

## Key behaviours

| Behaviour | How it works |
|---|---|
| **Parallel execution** | All ready tasks in a round run via `Promise.all` |
| **Sequential when needed** | `dependsOn` forces ordering; file conflicts add implicit deps automatically |
| **Dep output passing** | A task's reply is injected into the prompts of tasks that depend on it |
| **Deadlock detection** | If no tasks are ready but some are unfinished → throws with the blocked task ids |
| **Failure isolation** | A failed task cascades only to its direct and transitive dependents |
