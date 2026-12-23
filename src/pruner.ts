import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * Drops the oldest non-system messages until the history fits within maxMessages.
 * Pure synchronous function — no LLM call, O(1) slice.
 *
 * The system message is always preserved.
 * Tool-call/tool-result pairs are kept together: the slice boundary is adjusted
 * forward if it would split an assistant tool-call from its tool results.
 *
 * @param messages    Current conversation history (may start with a system message).
 * @param maxMessages Maximum number of non-system messages to keep.
 */
export function pruneHistory(
  messages: ChatCompletionMessageParam[],
  maxMessages: number,
): ChatCompletionMessageParam[] {
  const hasSystem = messages[0]?.role === 'system';
  const system = hasSystem ? messages[0] : null;
  const history = hasSystem ? messages.slice(1) : [...messages];

  if (history.length <= maxMessages) return messages;

  let dropCount = history.length - maxMessages;

  // Don't split an assistant tool-call from the tool results that follow it.
  // If the cut lands mid-sequence, advance past the whole sequence.
  while (
    dropCount < history.length &&
    history[dropCount]?.role === 'tool'
  ) {
    dropCount++;
  }

  const kept = history.slice(dropCount);
  const actualDropped = history.length - kept.length;

  console.log(`[pruner] Dropped ${actualDropped} message(s) — keeping last ${kept.length}.`);

  return system ? [system, ...kept] : kept;
}
