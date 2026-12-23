import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import type { ChatCompletionTool } from 'openai/resources/chat/completions';

// ---------------------------------------------------------------------------
// Tool definitions — identical regardless of which root directory is used
// ---------------------------------------------------------------------------

export const tools: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the project directory and return its contents.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file, e.g. "src/index.ts"' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write (or overwrite) a text file inside the project directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path, e.g. "src/output.ts"' },
          content: { type: 'string', description: 'Full content to write.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories inside a project path (non-recursive by default).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to list. Defaults to project root.' },
          recursive: { type: 'boolean', description: 'If true, descend into subdirectories.' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'orchestrate',
      description:
        'Define a multi-agent task graph and run it. Use when the work can be split into ' +
        'independent subtasks (e.g. frontend + backend) or sequential stages ' +
        '(e.g. plan → implement → test). Each task runs as its own agent. ' +
        'Tasks with dependsOn receive the output of their dependencies automatically.',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: 'Ordered list of tasks. Tasks with no dependsOn run in parallel.',
            items: {
              type: 'object',
              properties: {
                id:           { type: 'string', description: 'Unique task identifier.' },
                systemPrompt: { type: 'string', description: 'Role/persona for this agent.' },
                userMessage:  { type: 'string', description: 'The instruction for this agent.' },
                dependsOn:    { type: 'array', items: { type: 'string' }, description: 'IDs of tasks that must finish first.' },
                writesFiles:  { type: 'array', items: { type: 'string' }, description: 'Files this task writes (prevents conflicts).' },
              },
              required: ['id', 'systemPrompt', 'userMessage'],
            },
          },
        },
        required: ['tasks'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spawn_subagent',
      description:
        'Delegate a self-contained subtask to a fresh agent with its own conversation context. ' +
        'Use when a subtask is independent (e.g. "read and summarise file X", "write tests for Y") ' +
        'and would pollute the main context if done inline.',
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'The full instruction for the sub-agent.',
          },
          system_prompt: {
            type: 'string',
            description: 'Optional system-prompt override. Defaults to the standard coding-assistant prompt.',
          },
        },
        required: ['task'],
        additionalProperties: false,
      },
    },
  },
];

// ---------------------------------------------------------------------------
// createToolRunner(root) — returns a runTool dispatcher bound to `root`
// ---------------------------------------------------------------------------

/**
 * Returns a tool dispatcher whose file operations are sandboxed to `root`.
 * Pass the worktree path here when running agents in isolated git worktrees.
 */
export function createToolRunner(
  root: string,
  options: {
    /** Called when the LLM invokes spawn_subagent. Provided by Agent so runner.ts stays out of tools.ts. */
    spawnSubagent?: (task: string, systemPrompt?: string) => Promise<string>;
    /** Called when the LLM invokes orchestrate. Provided by Agent to avoid circular imports. */
    runOrchestrator?: (tasks: unknown[]) => Promise<string>;
  } = {},
): (name: string, rawArgs: string) => Promise<string> {
  function guardPath(rawPath: string): string {
    const full = resolve(root, rawPath);
    const rel = relative(root, full);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Path "${rawPath}" is outside the allowed directory.`);
    }
    return full;
  }

  async function readFileTool(args: { path: string }): Promise<string> {
    const full = guardPath(args.path);
    const text = await readFile(full, 'utf8');
    return text.length > 20_000 ? text.slice(0, 20_000) + '\n...[truncated]' : text;
  }

  async function writeFileTool(args: { path: string; content: string }): Promise<string> {
    const full = guardPath(args.path);
    await writeFile(full, args.content, 'utf8');
    return `Written ${args.content.length} chars to "${args.path}".`;
  }

  async function listFilesTool(args: { path?: string; recursive?: boolean }): Promise<string> {
    const dir = guardPath(args.path ?? '.');

    async function collect(current: string, prefix: string): Promise<string[]> {
      const entries = await readdir(current, { withFileTypes: true });
      const lines: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && (entry.name === 'node_modules' || entry.name === '.git')) continue;
        const entryPath = join(prefix, entry.name);
        lines.push(entry.isDirectory() ? `${entryPath}/` : entryPath);
        if (args.recursive && entry.isDirectory()) {
          lines.push(...(await collect(join(current, entry.name), entryPath)));
        }
      }
      return lines;
    }

    const lines = await collect(dir, args.path ?? '.');
    return lines.length > 0 ? lines.join('\n') : '(empty directory)';
  }

  async function orchestrateTool(args: { tasks: unknown[] }): Promise<string> {
    if (!options.runOrchestrator) {
      return 'Error: orchestrate is not wired into this tool runner.';
    }
    return options.runOrchestrator(args.tasks);
  }

  async function spawnSubagentTool(args: { task: string; system_prompt?: string }): Promise<string> {
    if (!options.spawnSubagent) {
      return 'Error: spawn_subagent is not wired into this tool runner.';
    }
    return options.spawnSubagent(args.task, args.system_prompt);
  }

  const impls: Record<string, (args: any) => Promise<string>> = {
    read_file: readFileTool,
    write_file: writeFileTool,
    list_files: listFilesTool,
    orchestrate: orchestrateTool,
    spawn_subagent: spawnSubagentTool,
  };

  return async (name: string, rawArgs: string): Promise<string> => {
    const fn = impls[name];
    if (!fn) return `Error: unknown tool "${name}".`;
    try {
      return await fn(JSON.parse(rawArgs || '{}'));
    } catch (err) {
      return `Error: ${(err as Error).message}`;
    }
  };
}

// ---------------------------------------------------------------------------
// Default runner scoped to process.cwd() — backward-compatible
// ---------------------------------------------------------------------------

export const runTool = createToolRunner(process.cwd());
