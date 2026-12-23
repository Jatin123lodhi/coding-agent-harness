import { tools as defaultTools } from './tools.js';
import type {  AgentResult, AgentTask, SharedContext } from './types.js';
import { runAgent } from './runner.js';
import { buildUserMessage } from './context.js';

export class Orchestrator {
  /**
   * Detect tasks that write the same file and chain them so they never run
   * concurrently.  Earlier writers in the task array take priority.
   */
  private resolveFileConflicts(tasks: AgentTask[]): void {
    const fileWriters: Record<string, string[]> = {};

    for (const task of tasks) {
      for (const file of task.writesFiles ?? []) {
        (fileWriters[file] ??= []).push(task.id);
      }
    }

    for (const [file, ids] of Object.entries(fileWriters)) {
      if (ids.length < 2) continue;
      console.log(`[orchestrator] File conflict on "${file}" — serialising: ${ids.join(' → ')}`);
      for (let i = 1; i < ids.length; i++) {
        const task = tasks.find(t => t.id === ids[i])!;
        // Add implicit dependency only if not already declared.
        if (!task.dependsOn?.includes(ids[i - 1])) {
          task.dependsOn = [...(task.dependsOn ?? []), ids[i - 1]];
        }
      }
    }
  }


  /**
   * Run a set of tasks respecting their declared dependencies.
   *
   * - Independent tasks run in parallel via Promise.all.
   * - Tasks whose dependencies haven't finished wait for the next scheduling
   *   round.
   * - A task is skipped (and marked failed) when any of its dependencies
   *   failed.
   * - Throws if a deadlock is detected (cyclic deps or impossible state).
   *
   * Returns a Map from task ID → AgentResult.
   */
  async run(
    tasks: AgentTask[],
    context: SharedContext = {},
  ): Promise<Map<string, AgentResult>> {
    // Work on defensive copies so dependency injection doesn't mutate the caller.
    const taskList: AgentTask[] = tasks.map(t => ({
      ...t,
      dependsOn: [...(t.dependsOn ?? [])],
      writesFiles: [...(t.writesFiles ?? [])],
    }));

    this.resolveFileConflicts(taskList);

    const results = new Map<string, AgentResult>();
    const failed = new Set<string>();

    while (results.size + failed.size < taskList.length) {
      // Identify tasks that are ready to run this round.
      const ready: AgentTask[] = [];
      for (const task of taskList) {
        if (results.has(task.id) || failed.has(task.id)) continue;

        const deps = task.dependsOn ?? [];

        // If any dep failed, cascade the failure.
        const blockedByFailure = deps.find(d => failed.has(d));
        if (blockedByFailure) {
          console.log(`[orchestrator] Skipping "${task.id}" — dependency "${blockedByFailure}" failed.`);
          failed.add(task.id);
          results.set(task.id, {
            id: task.id,
            reply: '',
            messages: [],
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            error: `Dependency "${blockedByFailure}" failed.`,
          });
          continue;
        }

        if (deps.every(d => results.has(d))) {
          ready.push(task);
        }
      }

      if (ready.length === 0) {
        const stuck = taskList.filter(t => !results.has(t.id) && !failed.has(t.id));
        if (stuck.length > 0) {
          throw new Error(
            `[orchestrator] Deadlock — tasks blocked (cyclic dependency?): ${stuck.map(t => t.id).join(', ')}`,
          );
        }
        break; // all done
      }

      console.log(`\n[orchestrator] Round: running ${ready.length} task(s) in parallel — ${ready.map(t => `"${t.id}"`).join(', ')}`);

      // Spawn all ready tasks concurrently.
      await Promise.all(
        ready.map(async task => {
          const userMessage = buildUserMessage(task, context, results);
          try {
            const result = await runAgent({
              id: task.id,
              systemPrompt: task.systemPrompt,
              messages: [{ role: 'user', content: userMessage }],
              tools: task.tools ?? defaultTools,
              toolRunner: task.toolRunner,
            });
            results.set(task.id, result);
            console.log(`[orchestrator] ✓ "${task.id}" complete.`);
          } catch (err) {
            const error = (err as Error).message;
            console.error(`[orchestrator] ✗ "${task.id}" failed: ${error}`);
            failed.add(task.id);
            results.set(task.id, { id: task.id, reply: '', messages: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, error });
          }
        }),
      );
    }

    return results;
  }
}
