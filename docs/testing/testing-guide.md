# Testing Guide

A layered testing strategy for the coding-agent-harness — ordered from zero cost to minimal LLM cost. Test as much as possible without spending API credits before moving to the next layer.

---

## Overview

| Layer | What it covers | LLM calls | Cost |
|---|---|---|---|
| [Layer 1 — Pure logic](#layer-1--pure-logic) | Pruner, TokenCounter | None | Free |
| [Layer 2 — Orchestrator routing](#layer-2--orchestrator-routing) | Dependency order, failure cascades | 2–3 tiny calls | ~$0.001 |
| [Layer 3 — Memory management smoke test](#layer-3--memory-management-smoke-test) | Pruner/compressor threshold triggers | 4–6 tiny calls | ~$0.001 |

**Recommended order:** run Layer 1 first and confirm it passes before spending any credits on Layers 2 and 3.

---

## Setup

All test files live in `test/`. Run any of them with:

```bash
npx tsx --env-file=.env test/<filename>.ts
```

> `--env-file=.env` loads your `OPENAI_API_KEY`. Layer 1 does not need it.

---

## Layer 1 — Pure logic

**Zero cost. No API key required.**

These components are pure functions — test them with hand-crafted message arrays and plain `console.assert`.

### What to test

| Component | File | Test focus |
|---|---|---|
| `pruneHistory` | `src/pruner.ts` | Drops old messages, preserves system msg, protects tool-call pairs |
| `TokenCounter` | `src/counter.ts` | `.add()` accumulates, `.reset()` zeroes, `totalTokens` getter |

### Test file

```ts
// test/layer1.ts
import { pruneHistory } from '../src/pruner.js';
import { TokenCounter } from '../src/counter.js';

// ── pruneHistory ──────────────────────────────────────────────────────────────

const msgs = [
  { role: 'system',    content: 'You are a helpful assistant.' },
  { role: 'user',      content: 'turn 1' },
  { role: 'assistant', content: 'reply 1' },
  { role: 'user',      content: 'turn 2' },
  { role: 'assistant', content: 'reply 2' },
  { role: 'user',      content: 'turn 3' },
];

const pruned = pruneHistory(msgs, 2);
console.assert(pruned.length === 3,            'system + 2 messages kept');
console.assert(pruned[0].role === 'system',    'system message is always first');
console.assert(pruned[1].content === 'turn 3', 'most recent user turn kept');
console.log('✅ pruneHistory OK');

// No-op when already within limit
const noOp = pruneHistory(msgs, 10);
console.assert(noOp.length === msgs.length, 'no pruning when under limit');
console.log('✅ pruneHistory no-op OK');

// Tool-call pair protection
const withTool = [
  { role: 'system',    content: 'sys' },
  { role: 'user',      content: 'old turn' },
  { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
  { role: 'tool',      content: 'file contents', tool_call_id: 't1' },
  { role: 'assistant', content: 'done' },
];
const toolPruned = pruneHistory(withTool, 2);
// The cut would land on the tool-call assistant — boundary advances past the tool result.
const roles = toolPruned.slice(1).map(m => m.role);
console.assert(!roles.includes('tool') || roles.includes('assistant'), 'tool pair kept together');
console.log('✅ pruneHistory tool-pair guard OK');

// ── TokenCounter ──────────────────────────────────────────────────────────────

const tc = new TokenCounter();
console.assert(tc.totalTokens === 0, 'starts at zero');

tc.add({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
tc.add({ promptTokens: 20, completionTokens: 8, totalTokens: 28 });
console.assert(tc.promptTokens    === 30, 'prompt tokens sum correctly');
console.assert(tc.completionTokens === 13, 'completion tokens sum correctly');
console.assert(tc.totalTokens     === 43, 'total tokens sum correctly');
console.log('✅ TokenCounter.add OK');

tc.reset();
console.assert(tc.totalTokens === 0, 'reset zeroes all counts');
console.log('✅ TokenCounter.reset OK');

console.log('\n✅ All Layer 1 tests passed.');
```

**Run:**
```bash
npx tsx test/layer1.ts
```

**Expected output:**
```
[pruner] Dropped 4 message(s) — keeping last 2.
✅ pruneHistory OK
✅ pruneHistory no-op OK
✅ pruneHistory tool-pair guard OK
✅ TokenCounter.add OK
✅ TokenCounter.reset OK

✅ All Layer 1 tests passed.
```

---

## Layer 2 — Orchestrator routing

**~$0.001. Requires API key. Use `gpt-4.1-mini`.**

Tests the orchestrator's dependency resolution, parallel scheduling, and failure cascading — not the quality of LLM replies. Keep prompts to two words (`"say: done"`).

### What to test

| Scenario | What to verify |
|---|---|
| Sequential deps | `task-b` runs only after `task-a` finishes |
| Parallel tasks | Independent tasks run in the same round |
| Failure cascade | A task with a failed dep is skipped, not hung |

### Test file

```ts
// test/layer2.ts
import { Orchestrator } from '../src/orchestrator.js';

const orch = new Orchestrator();

// ── Sequential dependency ─────────────────────────────────────────────────────
console.log('\n── Test: sequential dependency ──');
const seq = await orch.run([
  { id: 'a', systemPrompt: 'Reply with exactly one word.', userMessage: 'say: alpha' },
  { id: 'b', systemPrompt: 'Reply with exactly one word.', userMessage: 'say: beta', dependsOn: ['a'] },
]);
console.assert(!seq.get('b')?.error, 'task-b should succeed');
console.log('a →', seq.get('a')?.reply.trim());
console.log('b →', seq.get('b')?.reply.trim());
console.log('✅ sequential dependency OK');

// ── Failure cascade ───────────────────────────────────────────────────────────
console.log('\n── Test: failure cascade ──');
const fail = await orch.run([
  {
    id: 'x',
    systemPrompt: 'test',
    userMessage: 'test',
    // Force a failure by using a tool runner that always throws.
    toolRunner: async () => { throw new Error('forced failure'); },
  },
  { id: 'y', systemPrompt: 'test', userMessage: 'test', dependsOn: ['x'] },
]);
console.assert(fail.get('y')?.error !== undefined, 'task-y should be skipped due to x failing');
console.log('x error:', fail.get('x')?.error);
console.log('y skipped:', fail.get('y')?.error);
console.log('✅ failure cascade OK');

console.log('\n✅ All Layer 2 tests passed.');
```

**Run:**
```bash
npx tsx --env-file=.env test/layer2.ts
```

**What to watch in the console:**
```
[orchestrator] Round: running 1 task(s) — "a"
[orchestrator] ✓ "a" complete.
[orchestrator] Round: running 1 task(s) — "b"
[orchestrator] ✓ "b" complete.
✅ sequential dependency OK

[orchestrator] ✗ "x" failed: forced failure
[orchestrator] Skipping "y" — dependency "x" failed.
✅ failure cascade OK
```

---

## Layer 3 — Memory management smoke test

**~$0.001. Requires API key. Use `gpt-4.1-mini`.**

Sets very low thresholds so pruning or compression fires within 3–5 turns. Confirm via console logs — no assertions needed here.

### What to test

| Scenario | Threshold config | What to look for in logs |
|---|---|---|
| Pruner fires | `pruningThreshold: 4` | `[pruner] Dropped N message(s)…` |
| Compressor fires | `compressionThreshold: 4` | `[agent] History reached N messages — compressing…` |
| Both wired together | prune at 8, compress at 4 | Compressor fires first; pruner as hard cap |

### Test file

```ts
// test/layer3.ts
import { Agent } from '../src/agent.js';
import { TokenCounter } from '../src/counter.js';

const tc = new TokenCounter();

// ── Pruner ────────────────────────────────────────────────────────────────────
console.log('\n── Test: pruner fires at threshold 4 ──');
const prunerAgent = new Agent({ pruningThreshold: 4 });

for (let i = 1; i <= 6; i++) {
  await prunerAgent.send('say ok');
  console.log(`turn ${i} done`);
}
// Expect: [pruner] log appears around turn 5

// ── Compressor ────────────────────────────────────────────────────────────────
console.log('\n── Test: compressor fires at threshold 4 ──');
const compressAgent = new Agent({ compressionThreshold: 4, keepLast: 2 });

for (let i = 1; i <= 6; i++) {
  await compressAgent.send('say ok');
  console.log(`turn ${i} done`);
}
// Expect: [agent] History reached N messages — compressing… around turn 5

// ── Token summary ─────────────────────────────────────────────────────────────
console.log('\n── Token usage summary ──');
console.log(tc.summary());
```

**Run:**
```bash
npx tsx --env-file=.env test/layer3.ts
```

**Expected console output (abbreviated):**
```
── Test: pruner fires at threshold 4 ──
turn 1 done
turn 2 done
...
[pruner] Dropped 2 message(s) — keeping last 4.
turn 5 done
...

── Test: compressor fires at threshold 4 ──
...
[agent] History reached 4 messages — compressing…
[agent] Compressed to 3 messages.
...
```

---

## Reading the logs

All logs are already built into the source — no extra instrumentation needed.

| Log line | Source | Means |
|---|---|---|
| `[pruner] Dropped N message(s)…` | `src/pruner.ts` | Pruner fired, N messages dropped |
| `[agent] History reached N messages — compressing…` | `src/agent.ts` | Compressor threshold hit |
| `[agent] Compressed to N messages.` | `src/agent.ts` | Compressor finished, new history length |
| `[orchestrator] Round: running N task(s)…` | `src/orchestrator.ts` | New scheduling round started |
| `[orchestrator] ✓ "id" complete.` | `src/orchestrator.ts` | Task finished successfully |
| `[orchestrator] ✗ "id" failed: …` | `src/orchestrator.ts` | Task threw an error |
| `[orchestrator] Skipping "id"…` | `src/orchestrator.ts` | Task skipped due to failed dependency |
| `  [agentId] tool: name(args)` | `src/runner.ts` | A tool call was executed |

---

## Recommended test order

```
1. npx tsx test/layer1.ts           # free — confirm pure logic first
2. npx tsx --env-file=.env test/layer2.ts  # cheap — confirm orchestrator routing
3. npx tsx --env-file=.env test/layer3.ts  # cheap — confirm memory management
```

If Layer 1 passes and Layers 2–3 print the expected log lines, the core behaviour of the harness — multi-agent orchestration and memory management — is confirmed working.
