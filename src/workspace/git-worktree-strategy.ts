import { err, ok, type Result } from "neverthrow"
import type { BoardTask } from "../board/types.ts"
import { extractSlugFromTask, getEffectiveTaskId } from "./slug.ts"
import type {
  WorkspaceDoneError,
  WorkspaceDoneOptions,
  WorkspaceDoneResult,
  WorkspaceLifecycleContext,
  WorkspaceLifecycleStrategy,
  WorkspaceStartError,
  WorkspaceStartOptions,
  WorkspaceStartResult,
} from "./types.ts"

const DEFAULT_BRANCH_PREFIX = "task/"
const DEFAULT_WORKTREES_DIR = "../.{repo}.worktrees"
const DEFAULT_BASE_BRANCH = "main"

export class GitWorktreeStrategy implements WorkspaceLifecycleStrategy {
  readonly name = "worktree" as const

  onStart(
    task: BoardTask,
    ctx: WorkspaceLifecycleContext,
    _options?: WorkspaceStartOptions,
  ): Result<WorkspaceStartResult, WorkspaceStartError> {
    const effectiveId = getEffectiveTaskId(task)
    const slug = extractSlugFromTask(task)
    const branchPrefix = ctx.config.branchPrefix ?? DEFAULT_BRANCH_PREFIX
    const branchName = ctx.vcs.deriveBranchName(branchPrefix, effectiveId, slug)

    if (ctx.vcsCtx.currentBranch === branchName) {
      return err({
        kind: "ALREADY_STARTED",
        message: `Task is already started: currently active on branch ${branchName}`,
      })
    }

    const existingWorktreeResult = ctx.vcs.resolveWorktreePath(effectiveId, ctx.cwd)
    if (existingWorktreeResult.isOk()) {
      return err({
        kind: "ALREADY_STARTED",
        message: `Task is already started: active worktree found at ${existingWorktreeResult.value}`,
      })
    }

    if (ctx.vcsCtx.repoRoot == null) {
      return err({
        kind: "GIT_CONFLICT",
        message: "Git repository root not found for worktree creation",
      })
    }

    const worktreesDirTemplate = ctx.config.worktreesDir ?? DEFAULT_WORKTREES_DIR
    const worktreePath = ctx.vcs.deriveWorktreePath(
      ctx.vcsCtx.repoRoot,
      worktreesDirTemplate,
      effectiveId,
      slug,
    )

    const worktreeResult = ctx.vcs.createWorktree(worktreePath, branchName, ctx.cwd)
    if (worktreeResult.isErr()) {
      return err({
        kind: "GIT_CONFLICT",
        message: worktreeResult.error.message,
      })
    }

    return ok({
      branchName,
      strategy: this.name,
      worktreePath,
      gitSkipped: false,
    })
  }

  validateDone(
    task: BoardTask,
    ctx: WorkspaceLifecycleContext,
    options?: WorkspaceDoneOptions,
  ): Result<void, WorkspaceDoneError> {
    const willMerge =
      options?.noMerge !== undefined ? !options.noMerge : ctx.config.autoMerge !== false
    if (ctx.vcsCtx.isWorktree && willMerge) {
      const displayId = task.document.id ?? task.filename
      const mainRepo = ctx.vcsCtx.repoRoot ?? "the main repository"
      return err({
        kind: "GIT_ERROR",
        message: `Cannot run 'dirban done' with auto-merge from inside a linked worktree. Run 'dirban done ${displayId}' from ${mainRepo} instead, or pass --no-merge.`,
      })
    }
    return ok(undefined)
  }

  onDone(
    task: BoardTask,
    ctx: WorkspaceLifecycleContext,
    options?: WorkspaceDoneOptions,
  ): Result<WorkspaceDoneResult, WorkspaceDoneError> {
    const effectiveId = getEffectiveTaskId(task)
    const target = this.resolveWorktreeTarget(ctx, effectiveId)
    if (target == null) {
      return ok({
        gitSkipped: true,
        message: "Not currently on task branch or worktree; skipped git merge.",
      })
    }

    const { isWorktree, worktreeCwd, taskBranch } = target

    const baseBranch = options?.baseBranch ?? DEFAULT_BASE_BRANCH

    if (taskBranch === baseBranch) {
      return ok({
        gitSkipped: true,
        message: `Already on base branch ${baseBranch}; skipped git merge.`,
      })
    }

    const shouldSkipMerge =
      options?.noMerge !== undefined ? options.noMerge === true : ctx.config.autoMerge === false

    if (shouldSkipMerge) {
      return ok({
        mergedBranch: undefined,
        baseBranch,
        worktreeRemoved: false,
        gitSkipped: true,
        message: `Worktree for ${taskBranch} retained without merging (--no-merge).`,
      })
    }

    const commitMessage = `docs: complete task ${effectiveId} and move to done`

    const mergeResult = ctx.vcs.autoMergeAndCleanup({
      taskBranch,
      baseBranch,
      isWorktree,
      cwd: worktreeCwd,
      commitMessage,
      mergeStrategy: options?.mergeStrategy ?? ctx.config.mergeStrategy,
    })

    if (mergeResult.isErr()) {
      return err({
        kind: "GIT_ERROR",
        message: mergeResult.error.message,
      })
    }

    return ok({
      mergedBranch: taskBranch,
      baseBranch,
      worktreeRemoved: mergeResult.value.worktreeRemoved,
      gitSkipped: false,
    })
  }

  private resolveWorktreeTarget(
    ctx: WorkspaceLifecycleContext,
    effectiveId: string,
  ): { isWorktree: boolean; worktreeCwd: string; taskBranch: string } | undefined {
    const detectedId = ctx.vcs.extractTaskId(ctx.vcsCtx.currentBranch, ctx.cwd)
    const isTaskBranchOrWorktree =
      ctx.vcsCtx.isWorktree
      || (detectedId != null
        && effectiveId !== ""
        && (detectedId === effectiveId || effectiveId.endsWith(detectedId)))

    if (isTaskBranchOrWorktree && ctx.vcsCtx.currentBranch != null) {
      return {
        isWorktree: ctx.vcsCtx.isWorktree ?? false,
        worktreeCwd: ctx.cwd,
        taskBranch: ctx.vcsCtx.currentBranch,
      }
    }

    if (effectiveId === "") return undefined

    const wtRes = ctx.vcs.resolveWorktreePath(effectiveId, ctx.cwd)
    if (wtRes.isErr()) return undefined

    const listRes = ctx.vcs.listWorktrees(ctx.cwd)
    const entry = listRes.isOk() ? listRes.value.find((e) => e.path === wtRes.value) : undefined
    if (entry?.branchRef == null) return undefined

    return {
      isWorktree: true,
      worktreeCwd: wtRes.value,
      taskBranch: entry.branchRef,
    }
  }
}
