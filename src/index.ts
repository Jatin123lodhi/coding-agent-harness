import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { Agent } from './agent.js';

const rl = readline.createInterface({ input, output });
const agent = new Agent();

console.log('Coding agent ready. Type a message, or "exit" to quit.\n');
output.write('> ');

// Async iterator works for both interactive and piped input.
for await (const raw of rl) {
  const line = raw.trim();
  if (line === 'exit' || line === 'quit') break;

  if (line) {
    try {
      output.write('\n');
      await agent.sendStream(line, delta => output.write(delta));
      output.write('\n\n');
    } catch (err) {
      console.error(`\nError: ${(err as Error).message}\n`);
    }
  }
  output.write('> ');
}

rl.close();
