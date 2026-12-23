import type { AgentResult, AgentTask, SharedContext } from './types.js';

/**
   * Build the user message for a task by appending:
   * 1. Shared project context (root path, file list, file contents, extra info).
   * 2. Outputs from completed dependency tasks.
*/

export function buildUserMessage(
    task: AgentTask,
    context: SharedContext,
    results: Map<string, AgentResult>,
  ): string {
    const parts: string[] = [task.userMessage];

    // --- Shared project context ---
    if (context.projectRoot) {
      parts.push(`\nProject root: ${context.projectRoot}`);
    }
    if (context.projectFiles?.length) {
      parts.push(`\nProject file tree:\n${context.projectFiles.map(f => `  ${f}`).join('\n')}`);
    }
    if (context.fileContents && Object.keys(context.fileContents).length > 0) {
      parts.push('\nRelevant file contents:');
      for (const [path, content] of Object.entries(context.fileContents)) {
        parts.push(`\n--- ${path} ---\n${content}`);
      }
    }
    if (context.extraInfo) {
      parts.push(`\n${context.extraInfo}`);
    }

    // --- Dependency results ---
    const deps = task.dependsOn ?? [];
    if (deps.length > 0) {
      parts.push('\nOutputs from prerequisite tasks:');
      for (const depId of deps) {
        const r = results.get(depId);
        if (r) {
          parts.push(r.error
            ? `[${depId}] FAILED: ${r.error}`
            : `[${depId}]: ${r.reply}`);
        }
      }
    }

    return parts.join('\n');
  }