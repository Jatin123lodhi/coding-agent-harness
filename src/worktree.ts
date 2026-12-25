import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export interface WorktreeHandle {
  taskId: string;
  path: string;
  branch: string;
}

function git(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

export function isGitRepo(root: string): boolean {
  return git(['rev-parse', '--git-dir'], root).ok;
}

/** Create an isolated worktree for a task on a fresh branch. */
export function createWorktree(root: string, taskId: string): WorktreeHandle {
  const safeName = taskId.replace(/[^a-z0-9]/gi, '-');
  const branch = `agent/${safeName}`;
  const path = mkdtempSync(join(tmpdir(), `agent-${safeName}-`));
  const r = git(['worktree', 'add', path, '-b', branch], root);
  if (!r.ok) throw new Error(`git worktree add failed: ${r.stderr}`);
  return { taskId, path, branch };
}

/** Stage and commit all changes in the worktree. No-op if nothing changed. */
export function commitWorktree(handle: WorktreeHandle): void {
  const status = git(['status', '--porcelain'], handle.path);
  if (!status.stdout) return;
  git(['add', '-A'], handle.path);
  const r = git(['commit', '-m', `agent/${handle.taskId}: task complete`], handle.path);
  if (!r.ok) throw new Error(`git commit failed in worktree for "${handle.taskId}": ${r.stderr}`);
}

/** Merge the task's branch back into the repo's current branch. */
export function mergeBranch(root: string, handle: WorktreeHandle): void {
  const r = git(['merge', '--no-ff', handle.branch, '-m', `orchestrator: merge ${handle.branch}`], root);
  if (!r.ok) throw new Error(`Merge conflict on "${handle.branch}": ${r.stderr}`);
}

/** Remove the worktree directory and delete its branch. Best-effort. */
export function removeWorktree(root: string, handle: WorktreeHandle): void {
  git(['worktree', 'remove', handle.path, '--force'], root);
  git(['branch', '-d', handle.branch], root);
}
