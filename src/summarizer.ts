import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { runAgent } from './runner.js';
import type { TokenCounter } from './counter.js';

const SUMMARIZER_PROMPT =
  'You are a conversation summarizer. ' +
  'Given a conversation transcript, produce a concise summary that preserves: ' +
  'key facts, decisions made, files read or written, and any code produced. ' +
  'Be brief — aim for a few short paragraphs at most.';

/**
 * Compresses old messages in-place by replacing them with a single LLM summary.
 *
 * Layout of the returned array:
 *   [ system?, { role: 'assistant', content: '[Summary] …' }, ...tail ]
 *
 * @param messages  The current conversation history (may start with a system msg).
 * @param keepLast  Number of recent messages to keep verbatim (default 4).
 *                  Keeps immediate context fresh; tool-call pairs stay intact.
 * @param tokenCounter  Optional shared counter — compression tokens are added to it.
 */
export async function compressHistory(
  messages: ChatCompletionMessageParam[],
  keepLast = 4,
  tokenCounter?: TokenCounter,
): Promise<ChatCompletionMessageParam[]> {
  const hasSystem = messages[0]?.role === 'system';
  const system = hasSystem ? messages[0] : null;
  const history = hasSystem ? messages.slice(1) : [...messages];

  // Not enough messages to compress.
  if (history.length <= keepLast) return messages;

  const toCompress = history.slice(0, history.length - keepLast);
  const tail = history.slice(history.length - keepLast);

  // Serialise old messages to plain text for the summariser.
  const transcript = toCompress
    .map(m => {
      const role = m.role.toUpperCase();
      const text =
        typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
          ? m.content
              .filter(p => p.type === 'text')
              .map(p => (p as { text: string }).text)
              .join(' ')
          : '[non-text content]';
      return `${role}: ${text}`;
    })
    .join('\n\n');

  const result = await runAgent({
    id: 'summarizer',
    systemPrompt: SUMMARIZER_PROMPT,
    messages: [{ role: 'user', content: transcript }],
    tools: [],       // no tools — pure LLM call
    maxSteps: 1,
    tokenCounter,
  });

  const summaryMsg: ChatCompletionMessageParam = {
    role: 'assistant',
    content: `[Earlier conversation summary]\n${result.reply}`,
  };

  return [
    ...(system ? [system] : []),
    summaryMsg,
    ...tail,
  ];
}
