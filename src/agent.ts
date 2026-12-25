import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createToolRunner, tools } from './tools.js';
import { runAgent } from './runner.js';
import { Orchestrator } from './orchestrator.js';
import { compressHistory } from './summarizer.js';
import { pruneHistory } from './pruner.js';

function gatherProjectFiles(root: string): string[] {
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.cache']);
  const projectFiles: string[] = [];

  function walk(dir: string, rel: string) {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const abs = join(dir, entry);
      const relPath = rel ? `${rel}/${entry}` : entry;
      if (statSync(abs).isDirectory()) {
        walk(abs, relPath);
      } else {
        projectFiles.push(relPath);
      }
    }
  }

  walk(root, '');
  return projectFiles;
}

const SYSTEM_PROMPT =
  'You are a coding assistant working in the user\'s project directory. ' +
  'Use the available tools when you need to inspect or modify files. Be concise.';

/**
 * Stateful multi-turn agent.  Each call to send() continues the same
 * conversation.  The inner agentic loop is handled by runAgent().
 */
export class Agent {
  private messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
  ];

  constructor(
    private readonly options: {
      maxSteps?: number;
      /**
       * Drop oldest messages when non-system messages exceed this count.
       * Fast, no LLM call. Runs before compression.
       */
      pruningThreshold?: number;
      /**
       * Compress history with an LLM summary when non-system messages exceed
       * this count. Runs after pruning (if both are set, use different values).
       */
      compressionThreshold?: number;
      /** How many recent messages to keep verbatim after compression. Default: 4. */
      keepLast?: number;
    } = {},
  ) {}

  /**
   * Builds a tool runner that has spawn_subagent wired up.
   * Sub-agents get the same runner so they can spawn further agents.
   */
  private makeRunner(): (name: string, rawArgs: string) => Promise<string> {
    return createToolRunner(process.cwd(), {
      runOrchestrator: async (tasks) => {
        const orch = new Orchestrator();
        const projectRoot = process.cwd();
        const projectFiles = gatherProjectFiles(projectRoot);
        const results = await orch.run(tasks as any, { projectRoot, projectFiles });
        const lines: string[] = [];
        for (const [id, result] of results) {
          lines.push(result.error
            ? `[${id}] FAILED: ${result.error}`
            : `[${id}]: ${result.reply}`);
        }
        return lines.join('\n\n');
      },
      spawnSubagent: async (task, systemPrompt) => {
        const id = crypto.randomUUID().slice(0, 8);
        console.log(`[agent] spawning sub-agent ${id}`);
        const result = await runAgent({
          id,
          systemPrompt: systemPrompt ?? SYSTEM_PROMPT,
          messages: [{ role: 'user', content: task }],
          tools,
          toolRunner: this.makeRunner(),
          maxSteps: this.options.maxSteps,
        });
        console.log(`[agent] sub-agent ${id} done.`);
        return result.reply;
      },
    });
  }

  private maybePrune(): void {
    const threshold = this.options.pruningThreshold;
    if (!threshold) return;
    // -1 to exclude the system message from the count.
    if (this.messages.length - 1 >= threshold) {
      this.messages = pruneHistory(this.messages, threshold);
    }
  }

  private async maybeCompress(): Promise<void> {
    const threshold = this.options.compressionThreshold;
    if (!threshold) return;
    if (this.messages.length - 1 >= threshold) {
      console.log(`[agent] History reached ${this.messages.length - 1} messages — compressing…`);
      this.messages = await compressHistory(this.messages, this.options.keepLast);
      console.log(`[agent] Compressed to ${this.messages.length - 1} messages.`);
    }
  }

  async send(userText: string): Promise<string> {
    this.maybePrune();
    await this.maybeCompress();
    this.messages.push({ role: 'user', content: userText });
    const result = await runAgent({
      id: 'main',
      systemPrompt: SYSTEM_PROMPT,
      messages: this.messages,
      tools,
      toolRunner: this.makeRunner(),
      maxSteps: this.options.maxSteps,
    });
    this.messages = result.messages;
    return result.reply;
  }

  /** Same as send() but streams text deltas to onChunk as they arrive. */
  async sendStream(userText: string, onChunk: (delta: string) => void): Promise<string> {
    this.maybePrune();
    await this.maybeCompress();
    this.messages.push({ role: 'user', content: userText });
    const result = await runAgent({
      id: 'main',
      systemPrompt: SYSTEM_PROMPT,
      messages: this.messages,
      tools,
      toolRunner: this.makeRunner(),
      maxSteps: this.options.maxSteps,
      onChunk,
    });
    this.messages = result.messages;
    return result.reply;
  }
}
