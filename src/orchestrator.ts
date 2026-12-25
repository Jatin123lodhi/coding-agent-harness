import { tools as defaultTools, createToolRunner } from './tools.js';
import type { AgentResult, AgentTask, SharedContext } from './types.js';
import { runAgent } from './runner.js';
import { buildUserMessage } from './context.js';
import { isGitRepo, createWorktree, commitWorktree, mergeBranch, removeWorktree } from './worktree.js';
import type { WorktreeHandle } from './worktree.js';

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

    const projectRoot = context.projectRoot;
    const useWorktrees = !!projectRoot && isGitRepo(projectRoot);
    if (useWorktrees) {
      console.log('[orchestrator] Git repo detected — running tasks in isolated worktrees.');
    }

    const results = new Map<string, AgentResult>();
    const failed = new Map<string, AgentResult>();

    // Track every worktree created so the finally block can clean up survivors.
    const activeHandles = new Set<WorktreeHandle>();

    const settled = () => results.size + failed.size;

    try { while (settled() < taskList.length) {
      // Identify tasks that are ready to run this round.
      const ready: AgentTask[] = [];
      for (const task of taskList) {
        if (results.has(task.id) || failed.has(task.id)) continue;

        const deps = task.dependsOn ?? [];

        // If any dep failed, cascade the failure.
        const blockedByFailure = deps.find(d => failed.has(d));
        if (blockedByFailure) {
          console.log(`[orchestrator] Skipping "${task.id}" — dependency "${blockedByFailure}" failed.`);
          failed.set(task.id, {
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

      // Create a worktree per task (skips any that fail to create).
      const handles = new Map<string, WorktreeHandle>();
      if (useWorktrees) {
        for (const task of ready) {
          try {
            const handle = createWorktree(projectRoot!, task.id);
            handles.set(task.id, handle);
            activeHandles.add(handle);
          } catch (err) {
            const error = (err as Error).message;
            console.error(`[orchestrator] ✗ "${task.id}" — worktree creation failed: ${error}`);
            failed.set(task.id, { id: task.id, reply: '', messages: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, error });
          }
        }
      }

      // Run all tasks that have a worktree (or all tasks if not using worktrees).
      const runnable = ready.filter(t => !failed.has(t.id));

      await Promise.all(
        runnable.map(async task => {
          const handle = handles.get(task.id);
          const toolRunner = handle
            ? createToolRunner(handle.path)
            : task.toolRunner;
          const userMessage = buildUserMessage(task, context, results);
          try {
            const result = await runAgent({
              id: task.id,
              systemPrompt: task.systemPrompt,
              messages: [{ role: 'user', content: userMessage }],
              tools: task.tools ?? defaultTools,
              toolRunner,
            });
            results.set(task.id, result);
            console.log(`[orchestrator] ✓ "${task.id}" complete.`);
          } catch (err) {
            const error = (err as Error).message;
            console.error(`[orchestrator] ✗ "${task.id}" failed: ${error}`);
            failed.set(task.id, { id: task.id, reply: '', messages: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, error });
          }
        }),
      );

      // Commit and merge each successful task's worktree back, sequentially.
      if (useWorktrees) {
        for (const task of runnable) {
          const handle = handles.get(task.id);
          if (!handle) continue;
          if (results.has(task.id)) {
            try {
              commitWorktree(handle);
              mergeBranch(projectRoot!, handle);
              console.log(`[orchestrator] ↳ merged "${task.id}" into working branch.`);
            } catch (err) {
              const error = (err as Error).message;
              console.error(`[orchestrator] ✗ "${task.id}" — merge failed: ${error}`);
              failed.set(task.id, { ...results.get(task.id)!, error });
              results.delete(task.id);
            }
          }
          removeWorktree(projectRoot!, handle);
          activeHandles.delete(handle);
        }
      }
    } } finally {
      // Guarantee cleanup of any worktrees left open by a crash or early throw.
      if (useWorktrees) {
        for (const handle of activeHandles) {
          console.warn(`[orchestrator] cleanup: removing leaked worktree for "${handle.taskId}"`);
          removeWorktree(projectRoot!, handle);
        }
      }
    }

    // Merge failures into results so the caller gets a complete picture.
    for (const [id, result] of failed) {
      results.set(id, result);
    }

    return results;
  }
}
