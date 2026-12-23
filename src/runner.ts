import type { AgentConfig, AgentResult } from './types.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import OpenAI from 'openai';
import { tools as defaultTools, runTool as defaultRunTool } from './tools.js';
const MODEL = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';
const MAX_STEPS = 10;
const client = new OpenAI();

/**
 * Runs one agent loop to completion and returns the final reply plus the full
 * conversation history.  Can be called standalone or by the Orchestrator.
 *
 * - Prepends `systemPrompt` as a system message if `messages` doesn't already
 *   start with one.
 * - Executes all tool calls in a single response step in parallel.
 * - Returns when the model stops calling tools or `maxSteps` is reached.
 */

// ---------------------------------------------------------------------------
// runAgent() — reusable single-task agent runner
// ---------------------------------------------------------------------------

export async function runAgent(config: AgentConfig): Promise<AgentResult> {
  const id = config.id ?? crypto.randomUUID().slice(0, 8);
  const model = config.model ?? MODEL;
  const maxSteps = config.maxSteps ?? MAX_STEPS;
  const tools = config.tools ?? defaultTools;
  const toolRunner = config.toolRunner ?? defaultRunTool;

  // Build a local copy of the conversation so we don't mutate the caller's array.
  const messages: ChatCompletionMessageParam[] = [...config.messages];
  if (messages[0]?.role !== 'system') {
    messages.unshift({ role: 'system', content: config.systemPrompt });
  }

  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;

  for (let step = 0; step < maxSteps; step++) {
    const stream = await client.chat.completions.create({
      model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      stream: true,
      stream_options: { include_usage: true },
    });

    // Accumulate streamed deltas into a full assistant message.
    let content = '';
    const tcMap: Record<number, { id: string; name: string; arguments: string }> = {};

    for await (const chunk of stream) {
      // Usage arrives on the final chunk (choices is empty).
      if (chunk.usage) {
        totalPromptTokens += chunk.usage.prompt_tokens;
        totalCompletionTokens += chunk.usage.completion_tokens;
      }

      const delta = chunk.choices[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        content += delta.content;
        config.onChunk?.(delta.content);
      }

      for (const tc of delta.tool_calls ?? []) {
        if (!tcMap[tc.index]) tcMap[tc.index] = { id: '', name: '', arguments: '' };
        if (tc.id) tcMap[tc.index].id = tc.id;
        if (tc.function?.name) tcMap[tc.index].name += tc.function.name;
        if (tc.function?.arguments) tcMap[tc.index].arguments += tc.function.arguments;
      }
    }

    const toolCalls = Object.values(tcMap);
    const msg: ChatCompletionMessageParam = toolCalls.length > 0
      ? {
          role: 'assistant',
          content: content || null,
          tool_calls: toolCalls.map(tc => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        }
      : { role: 'assistant', content };

    messages.push(msg);

    // No tool calls → model is done.
    if (toolCalls.length === 0) {
      const usage = {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
      };
      config.tokenCounter?.add(usage);
      return { id, reply: content, messages, usage };
    }

    // Execute all tool calls in this step in parallel, preserve result order.
    const toolResults = await Promise.all(
      toolCalls.map(async tc => {
        console.log(`  [${id}] tool: ${tc.name}(${tc.arguments})`);
        const output = await toolRunner(tc.name, tc.arguments);
        return { role: 'tool' as const, tool_call_id: tc.id, content: output };
      }),
    );
    messages.push(...toolResults);
  }

  const usage = {
    promptTokens: totalPromptTokens,
    completionTokens: totalCompletionTokens,
    totalTokens: totalPromptTokens + totalCompletionTokens,
  };
  config.tokenCounter?.add(usage);
  return { id, reply: `Stopped after ${maxSteps} steps without a final answer.`, messages, usage };
}