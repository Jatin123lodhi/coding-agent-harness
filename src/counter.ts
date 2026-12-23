import type { TokenUsage } from './types.js';

/**
 * Accumulates token usage across multiple runAgent() calls.
 *
 * Example — single agent:
 *   const tc = new TokenCounter();
 *   const result = await runAgent({ ..., tokenCounter: tc });
 *   console.log(tc.summary());
 *   // Prompt tokens    : 312
 *   // Completion tokens: 87
 *   // Total tokens     : 399
 *
 * Example — orchestrator (many agents):
 *   const tc = new TokenCounter();
 *   const results = await orchestrator.run(tasks, context, tc);
 *   console.log(tc.summary()); // grand total across all tasks
 */
export class TokenCounter {
  promptTokens = 0;
  completionTokens = 0;

  get totalTokens(): number {
    return this.promptTokens + this.completionTokens;
  }

  add(usage: TokenUsage): void {
    this.promptTokens += usage.promptTokens;
    this.completionTokens += usage.completionTokens;
  }

  reset(): void {
    this.promptTokens = 0;
    this.completionTokens = 0;
  }

  summary(): string {
    return [
      `Prompt tokens    : ${this.promptTokens}`,
      `Completion tokens: ${this.completionTokens}`,
      `Total tokens     : ${this.totalTokens}`,
    ].join('\n');
  }
}
