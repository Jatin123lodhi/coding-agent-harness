import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { TokenCounter } from './counter.js';

export interface AgentConfig {
  /** Optional label used in logs. Defaults to a short UUID. */
  id?: string;
  systemPrompt: string;
  /** Initial conversation. Must contain at least one user message. */
  messages: ChatCompletionMessageParam[];
  tools?: ChatCompletionTool[];
  /** Custom tool dispatcher. Defaults to the project-wide runTool(). */
  toolRunner?: (name: string, rawArgs: string) => Promise<string>;
  maxSteps?: number;
  model?: string;
  /** Called with each text delta as the model streams its reply. */
  onChunk?: (delta: string) => void;
  /** Optional shared counter — accumulates token usage across all runAgent() calls. */
  tokenCounter?: TokenCounter;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AgentResult {
  id: string;
  reply: string;
  /** Full conversation history (including the system message). */
  messages: ChatCompletionMessageParam[];
  usage: TokenUsage;
  error?: string;
}

export interface AgentTask {
  id: string;
  systemPrompt: string;
  /** The task instruction. Shared context is appended automatically. */
  userMessage: string;
  tools?: ChatCompletionTool[];
  toolRunner?: (name: string, rawArgs: string) => Promise<string>;
  /** IDs of tasks whose output this task needs as input. */
  dependsOn?: string[];
  /**
   * Declare files this task writes so the orchestrator can serialize
   * conflicting writers automatically.
   */
  writesFiles?: string[];
}

export interface SharedContext {
  projectRoot?: string;
  /** File paths to surface to every subagent as awareness. */
  projectFiles?: string[];
  /** Key = relative path, value = file content to inject. */
  fileContents?: Record<string, string>;
  /** Any free-form text appended to every task prompt. */
  extraInfo?: string;
}