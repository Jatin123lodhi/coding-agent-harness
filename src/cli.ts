#!/usr/bin/env node

/**
 * CLI entry point for my-coding-agent.
 *
 * Usage
 *   my-coding-agent                        interactive REPL
 *   my-coding-agent "explain src/index.ts" single-shot (print reply, exit)
 *   my-coding-agent --dir /path/to/proj    target a specific project
 *   my-coding-agent --model gpt-4o -s 20   override model / max steps
 *   my-coding-agent --help
 *
 * IMPORTANT: all cwd-sensitive imports (agent, tools, orchestrator) are
 * dynamically imported AFTER process.chdir() so their ROOT paths resolve
 * to the correct project directory.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

/** Read package.json from the package root (one level above dist/). */
function readPackageJson(): { name: string; version: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/cli.js → package root is one level up
  const pkgPath = join(here, '..', 'package.json');
  return JSON.parse(readFileSync(pkgPath, 'utf8'));
}

/**
 * Load a .env file from `dir` into process.env.
 * - Silently skips if the file does not exist.
 * - Never overwrites vars that are already set (shell takes precedence).
 */
function loadDotenv(dir: string): void {
  try {
    const text = readFileSync(join(dir, '.env'), 'utf8');
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      const rawVal = line.slice(eq + 1).trim();
      // Strip surrounding quotes
      const val = rawVal.replace(/^(['"`])(.*)\1$/, '$2');
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    // .env not found — that's fine
  }
}

// ---------------------------------------------------------------------------
// Argument parser (no external dependency)
// ---------------------------------------------------------------------------

interface CliArgs {
  model?: string;
  maxSteps?: number;
  dir?: string;
  orchestrate?: string; // path to a tasks JSON file
  help: boolean;
  version: boolean;
  prompt?: string;   // positional: the prompt string for single-shot mode
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { help: false, version: false };

  // Expand --flag=value into two tokens
  const tokens: string[] = [];
  for (const a of argv) {
    const m = a.match(/^(--[a-z-]+)=(.+)$/);
    if (m) { tokens.push(m[1], m[2]); } else { tokens.push(a); }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    switch (t) {
      case '-h': case '--help':      args.help = true; break;
      case '-V': case '--version':   args.version = true; break;
      case '-m': case '--model':     args.model = tokens[++i]; break;
      case '-s': case '--max-steps': {
        const n = parseInt(tokens[++i] ?? '', 10);
        if (!isNaN(n)) args.maxSteps = n;
        break;
      }
      case '-d': case '--dir':       args.dir = tokens[++i]; break;
      case '-o': case '--orchestrate': args.orchestrate = tokens[++i]; break;
      default:
        if (!t.startsWith('-') && args.prompt === undefined) {
          args.prompt = t;
        }
    }
  }
  return args;
}

function printHelp(name: string, version: string): void {
  console.log(`
${name} v${version} — AI coding assistant for any project

Usage:
  ${name} [options] [prompt]

Options:
  -m, --model <model>     LLM model  (default: $OPENAI_MODEL or gpt-4.1-mini)
  -s, --max-steps <n>     Max tool-call steps per turn  (default: 10)
  -d, --dir <path>        Project root directory  (default: current directory)
  -o, --orchestrate <f>   Run a task graph from a JSON file and exit.
  -h, --help              Show this help
  -V, --version           Show version

Modes:
  Interactive (default)   Start a REPL session in the project directory.
  Single-shot             Pass a prompt to get one reply and exit.
  Orchestrate             Pass --orchestrate tasks.json to run a multi-agent task graph.

Environment:
  OPENAI_API_KEY          Required. Your OpenAI API key.
  OPENAI_MODEL            Default model (overridden by --model).

A .env file in the project directory is loaded automatically.

Examples:
  ${name}
  ${name} --dir ~/projects/my-app
  ${name} --model gpt-4o "explain src/index.ts"
  ${name} -d ~/projects/my-app -m gpt-4o "list all exported functions"
`.trim());
}

function printBanner(name: string, version: string, projectDir: string, model: string): void {
  const line = '-'.repeat(56);
  console.log(line);
  console.log(`  ${name}  v${version}`);
  console.log(`  Project : ${projectDir}`);
  console.log(`  Model   : ${model}`);
  console.log(`  Type a message, or "exit" / Ctrl+C to quit.`);
  console.log(line);
}

// ---------------------------------------------------------------------------
// Main — runs with top-level await (ES2022 + NodeNext)
// ---------------------------------------------------------------------------

const pkg = readPackageJson();
const BIN_NAME = pkg.name;
const VERSION  = pkg.version;

const args = parseArgs(process.argv.slice(2));

// --help / --version — no imports needed
if (args.help)    { printHelp(BIN_NAME, VERSION); process.exit(0); }
if (args.version) { console.log(`${BIN_NAME} ${VERSION}`); process.exit(0); }

// Resolve the target project directory
const projectDir = args.dir ? resolve(args.dir) : process.cwd();
process.chdir(projectDir);  // must happen before importing cwd-sensitive modules

// Load .env from the project dir (before reading OPENAI_MODEL / OPENAI_API_KEY)
loadDotenv(projectDir);

// Forward --model flag to the env var that orchestrator.ts reads
if (args.model) process.env.OPENAI_MODEL = args.model;

// Guard: fail fast with a helpful message if no API key is set
if (!process.env.OPENAI_API_KEY) {
  console.error(
    `Error: OPENAI_API_KEY is not set.\n` +
    `  Set it in your shell profile (export OPENAI_API_KEY=sk-...)  or\n` +
    `  add it to a .env file in ${projectDir}`,
  );
  process.exit(1);
}

const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

// Dynamic import — picks up the cwd and env vars set above
const { Agent } = await import('./agent.js');

// ---------------------------------------------------------------------------
// Orchestrate mode  —  my-coding-agent --orchestrate tasks.json
// ---------------------------------------------------------------------------
if (args.orchestrate !== undefined) {
  const { readFileSync } = await import('node:fs');
  const { Orchestrator } = await import('./orchestrator.js');

  const tasksPath = resolve(args.orchestrate);
  let tasks: unknown;
  try {
    tasks = JSON.parse(readFileSync(tasksPath, 'utf8'));
  } catch {
    console.error(`Error: could not read task graph from "${tasksPath}"`);
    process.exit(1);
  }

  if (!Array.isArray(tasks)) {
    console.error('Error: tasks file must be a JSON array of AgentTask objects.');
    process.exit(1);
  }

  const orch = new Orchestrator();
  const projectFiles = gatherProjectFiles(projectDir);
  const results = await orch.run(tasks as any, { projectRoot: projectDir, projectFiles });

  console.log('\n── Orchestration results ──────────────────────────────');
  for (const [id, result] of results) {
    if (result.error) {
      console.log(`\n[${id}] FAILED: ${result.error}`);
    } else {
      console.log(`\n[${id}]\n${result.reply}`);
    }
    console.log(`  tokens: ${result.usage.totalTokens}`);
  }
  console.log('───────────────────────────────────────────────────────');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Single-shot mode
// ---------------------------------------------------------------------------
if (args.prompt !== undefined) {
  try {
    const agent = new Agent({ maxSteps: args.maxSteps });
    const reply = await agent.send(args.prompt);
    console.log(reply);
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Interactive REPL mode
// ---------------------------------------------------------------------------
printBanner(BIN_NAME, VERSION, projectDir, model);
console.log();

const agent = new Agent({ maxSteps: args.maxSteps });
const rl = readline.createInterface({ input, output });

// Handle Ctrl+C gracefully
rl.on('SIGINT', () => {
  console.log('\nBye.');
  rl.close();
  process.exit(0);
});

output.write('> ');

for await (const raw of rl) {
  const line = raw.trim();

  if (line === 'exit' || line === 'quit') break;

  if (line) {
    try {
      const reply = await agent.send(line);
      console.log(`\n${reply}\n`);
    } catch (err) {
      console.error(`\nError: ${(err as Error).message}\n`);
    }
  }

  output.write('> ');
}

rl.close();
console.log('Bye.');
