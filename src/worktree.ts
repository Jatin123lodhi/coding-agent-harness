/**
 * WorktreeOrchestrator — multi-agent isolation via git worktrees.
 *
 * Problem solved: when N agents write to the same file concurrently, in-process
 * locking only serialises writes but cannot detect *semantic* conflicts.  Git
 * worktrees give each agent a fully isolated copy of the repository on its own
 * branch.  After all agents finish, branches are merged back sequentially in
 * dependency order.  Any real conflict surfaces as a standard git merge
 * conflict — the branch is left unmerged so the developer can resolve it with
 * the full git toolchain.
 *
 * Flow
 * ────
 * 1. Validate git repo.
 * 2. Create one worktree per task (temp dir, new branch from HEAD).
 * 3. Run all agents in parallel — each agent's tools are scoped to its
 *    worktree path, so writes never touch any other agent's files.
 * 4. Commit changes in every worktree that produced file output.
 * 5. Merge branches back to HEAD in dependency order (dependencies first).
 *    - On success: branch deleted, worktree removed.
 *    - On conflict: list conflicted files, abort merge, leave branch for
 *      manual resolution, clean up worktree only.
 */

import { execFile as _execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createToolRunner, tools as defaultTools } from './tools.js';
import { runAgent, type AgentTask, type AgentResult, type SharedContext } from './orchestrator.js';

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Run git and always resolve (never rejects) — caller checks exitCode. */
function gitExec(args: string[], cwd: string): Promise<GitResult> {
  return new Promise(resolve => {
    _execFile('git', args, { cwd }, (err, stdout, stderr) => {
      let exitCode = 0;
      if (err) {
        // err.code is a number for non-zero exits, a string (e.g. 'ENOENT') for spawn errors
        const code = (err as any).code;
        exitCode = typeof code === 'number' ? code : 1;
      }
      resolve({
        stdout: (stdout ?? '').toString().trim(),
        stderr: (stderr ?? '').toString().trim(),
        exitCode,
      });
    });
  });
}

/** Run git and throw on non-zero exit. Returns stdout. */
async function gitOrThrow(args: string[], cwd: string): Promise<string> {
  const r = await gitExec(args, cwd);
  if (r.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${r.exitCode}): ${r.stderr || r.stdout}`,
    );
  }
  return r.stdout;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WorktreeAgentResult extends AgentResult {
  /** The git branch created for this agent. */
  branch: string;
  /** Path to the (now-removed) worktree directory. */
  worktreePath: string;
  /** Whether any file changes were committed in the worktree. */
  committed: boolean;
  /** Whether the branch was successfully merged back to HEAD. */
  merged: boolean;
  /**
   * Files that caused a merge conflict (populated when merged === false).
   * The branch is left in the repository for manual resolution.
   */
  conflicts: string[];
}

// Internal session bookkeeping
interface WorktreeSession {
  taskId: string;
  branch: string;
  path: string;
}

// ---------------------------------------------------------------------------
// WorktreeOrchestrator
// ---------------------------------------------------------------------------

export class WorktreeOrchestrator {
  private repoRoot = '';
  private tmpDir = '';
  private sessions: WorktreeSession[] = [];

  // ---- Helpers ------------------------------------------------------------

  /** Convert an arbitrary task ID into a git-safe branch name segment. */
  private safeBranch(taskId: string): string {
    return taskId.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  }

  /**
   * Topological sort so that dependency tasks are merged before the tasks
   * that depend on them (minimises conflicts in common output files).
   */
  private topoSort(tasks: AgentTask[]): AgentTask[] {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const visited = new Set<string>();
    const order: AgentTask[] = [];

    function visit(task: AgentTask) {
      if (visited.has(task.id)) return;
      for (const dep of task.dependsOn ?? []) {
        const depTask = byId.get(dep);
        if (depTask) visit(depTask);
      }
      visited.add(task.id);
      order.push(task);
    }

    for (const task of tasks) visit(task);
    return order;
  }

  /** Build the user message, injecting shared project context. */
  private buildUserMessage(task: AgentTask, context: SharedContext): string {
    const parts: string[] = [task.userMessage];

    if (context.projectRoot) parts.push(`\nProject root: ${context.projectRoot}`);
    if (context.projectFiles?.length) {
      parts.push(`\nProject files:\n${context.projectFiles.map(f => `  ${f}`).join('\n')}`);
    }
    if (context.fileContents && Object.keys(context.fileContents).length > 0) {
      parts.push('\nRelevant file contents:');
      for (const [path, content] of Object.entries(context.fileContents)) {
        parts.push(`\n--- ${path} ---\n${content}`);
      }
    }
    if (context.extraInfo) parts.push(`\n${context.extraInfo}`);

    return parts.join('\n');
  }

  // ---- Cleanup ------------------------------------------------------------

  /**
   * Remove worktrees and delete merged branches.
   * Branches with unresolved conflicts are intentionally kept.
   */
  private async cleanup(results: Map<string, WorktreeAgentResult>): Promise<void> {
    for (const { taskId, branch, path: wtPath } of this.sessions) {
      // Remove the worktree directory (always safe — changes are on the branch)
      const rm = await gitExec(['worktree', 'remove', '--force', wtPath], this.repoRoot);
      if (rm.exitCode === 0) {
        console.log(`[worktree] Removed worktree for "${taskId}".`);
      }

      const result = results.get(taskId);
      if (result?.merged || !result?.committed) {
        // Branch is fully merged (or empty) — safe to delete
        await gitExec(['branch', '-D', branch], this.repoRoot);
      } else if (result?.conflicts.length) {
        console.log(
          `[worktree] Branch "${branch}" kept — resolve conflicts then: git branch -D ${branch}`,
        );
      }
    }

    // Remove the temp parent directory
    await rm(this.tmpDir, { recursive: true, force: true }).catch(() => {/* best-effort */});
  }

  // ---- Main entry point ---------------------------------------------------

  /**
   * Run each task in its own git worktree, then merge results back.
   *
   * @param tasks  The agent tasks to run.
   * @param context  Project-wide context injected into every agent's prompt.
   * @returns  A Map from task ID → WorktreeAgentResult.
   *
   * @throws  If the current directory is not inside a git repository.
   */
  async run(
    tasks: AgentTask[],
    context: SharedContext = {},
  ): Promise<Map<string, WorktreeAgentResult>> {
    // --- 1. Validate git repo ---
    this.repoRoot = await gitOrThrow(['rev-parse', '--show-toplevel'], process.cwd());
    console.log(`[worktree] Repo root: ${this.repoRoot}`);

    // Warn (but don't block) if the working tree has uncommitted changes —
    // worktrees branch from HEAD so those changes won't be visible to agents.
    const dirty = await gitExec(['status', '--porcelain'], this.repoRoot);
    if (dirty.stdout) {
      console.warn(
        '[worktree] ⚠ Uncommitted changes detected. Agents will NOT see them ' +
        '(worktrees branch from HEAD). Consider committing first.',
      );
    }

    // Shared state
    const results = new Map<string, WorktreeAgentResult>();
    this.sessions = [];
    this.tmpDir = await mkdtemp(join(tmpdir(), 'agent-wt-'));
    const timestamp = Date.now();

    try {
      // --- 2. Create one worktree per task ---
      const worktrees = await Promise.all(
        tasks.map(async task => {
          const slug = this.safeBranch(task.id);
          const branch = `agent/${slug}-${timestamp}`;
          const wtPath = join(this.tmpDir, slug);

          await gitOrThrow(['worktree', 'add', wtPath, '-b', branch], this.repoRoot);
          this.sessions.push({ taskId: task.id, branch, path: wtPath });
          console.log(`[worktree] Created worktree for "${task.id}" → branch "${branch}"`);

          return { task, branch, wtPath };
        }),
      );

      // --- 3. Run all agents in parallel (each scoped to its worktree) ---
      console.log(`\n[worktree] Launching ${tasks.length} agent(s) in parallel…`);

      await Promise.all(
        worktrees.map(async ({ task, branch, wtPath }) => {
          // Tool runner writes/reads relative to this agent's worktree only
          const toolRunner = createToolRunner(wtPath);
          const userMessage = this.buildUserMessage(task, context);

          let agentResult: AgentResult;
          try {
            agentResult = await runAgent({
              id: task.id,
              systemPrompt: task.systemPrompt,
              messages: [{ role: 'user', content: userMessage }],
              tools: task.tools ?? defaultTools,
              toolRunner,
            });
            console.log(`[worktree] ✓ Agent "${task.id}" finished.`);
          } catch (err) {
            const error = (err as Error).message;
            console.error(`[worktree] ✗ Agent "${task.id}" threw: ${error}`);
            agentResult = { id: task.id, reply: '', messages: [], error };
          }

          // --- 4. Commit file changes in the worktree ---
          let committed = false;
          try {
            await gitOrThrow(['add', '-A'], wtPath);
            const status = await gitExec(['status', '--porcelain'], wtPath);
            if (status.stdout) {
              await gitOrThrow(
                ['commit', '-m', `agent(${task.id}): task complete\n\nCo-authored by WorktreeOrchestrator`],
                wtPath,
              );
              committed = true;
              console.log(`[worktree] Committed changes for "${task.id}".`);
            } else {
              console.log(`[worktree] No file changes in "${task.id}" — nothing to commit.`);
            }
          } catch (err) {
            console.warn(`[worktree] Could not commit for "${task.id}": ${(err as Error).message}`);
          }

          results.set(task.id, {
            ...agentResult,
            branch,
            worktreePath: wtPath,
            committed,
            merged: false,
            conflicts: [],
          });
        }),
      );

      // --- 5. Merge branches back in dependency order ---
      const mergeOrder = this.topoSort(tasks);
      console.log(
        `\n[worktree] Merging in order: ${mergeOrder.map(t => `"${t.id}"`).join(' → ')}`,
      );

      for (const task of mergeOrder) {
        const result = results.get(task.id)!;

        if (!result.committed) {
          console.log(`[worktree] Skipping merge for "${task.id}" — no changes were committed.`);
          continue;
        }

        console.log(`[worktree] Merging "${result.branch}"…`);
        const merge = await gitExec(
          ['merge', '--no-ff', result.branch, '-m', `Merge agent branch ${result.branch}`],
          this.repoRoot,
        );

        if (merge.exitCode === 0) {
          result.merged = true;
          console.log(`[worktree] ✓ Merged "${task.id}" cleanly.`);
        } else {
          // Identify which files have conflicts
          const conflicted = await gitExec(
            ['diff', '--name-only', '--diff-filter=U'],
            this.repoRoot,
          );
          result.conflicts = conflicted.stdout
            ? conflicted.stdout.split('\n').filter(Boolean)
            : [];

          console.error(
            `[worktree] ✗ Merge conflict for "${task.id}".\n` +
            `  Conflicted files: ${result.conflicts.join(', ') || '(unknown)'}\n` +
            `  Run: git merge --continue   (after resolving)\n` +
            `  Or:  git merge --abort      (to discard this branch's changes)`,
          );

          // Abort so the working tree stays clean for subsequent merges
          await gitExec(['merge', '--abort'], this.repoRoot);
        }
      }
    } finally {
      await this.cleanup(results);
    }

    // --- Summary ---
    const merged = [...results.values()].filter(r => r.merged).length;
    const conflicted = [...results.values()].filter(r => r.conflicts.length > 0).length;
    console.log(
      `\n[worktree] Done — ${merged} merged, ${conflicted} conflict(s), ` +
      `${tasks.length - merged - conflicted} no-op.`,
    );

    return results;
  }
}
