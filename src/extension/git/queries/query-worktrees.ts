import * as path from 'path';
import type { GitExec } from '@extension/git/git-exec';
import type { GitWorktree } from '@core/git/domain/git-worktree';
import { parseWorktreeList } from '@core/parsing/parse-worktree-list';
import { samePath } from '@extension/utils/path-compare';

export async function queryWorktrees(
    execRawReadonly: GitExec,
    options: { readonly resolveMainWorktreePath?: boolean } = {},
    signal?: AbortSignal,
): Promise<GitWorktree[]> {
    const output = await execRawReadonly(['worktree', 'list', '--porcelain'], signal);
    const worktrees = parseWorktreeList(output);
    const main = worktrees.find((worktree) => worktree.isMain);
    if (!options.resolveMainWorktreePath || !main) { return worktrees; }
    const commonDir = (await execRawReadonly(['rev-parse', '--path-format=absolute', '--git-common-dir'], signal)).replace(/\r?\n$/, '');
    if (!samePath(main.path, commonDir)) { return worktrees; }
    // Git can report the common git directory as a submodule's main worktree; core.worktree is relative to that directory.
    const configuredPath = (await execRawReadonly(['config', '--path', '--get', 'core.worktree'], signal)).replace(/\r?\n$/, '');
    const mainPath = path.resolve(commonDir, configuredPath);
    return worktrees.map((worktree) => worktree.isMain ? { ...worktree, path: mainPath } : worktree);
}

export async function addWorktree(
    exec: GitExec,
    worktreePath: string,
    branch: string,
    createNew = false,
    startPoint?: string,
    signal?: AbortSignal,
): Promise<void> {
    const args = createNew
        ? ['worktree', 'add', '-b', branch, worktreePath, ...(startPoint ? [startPoint] : [])]
        : ['worktree', 'add', worktreePath, branch];
    await exec(args, signal);
}

export async function removeWorktree(
    exec: GitExec,
    worktreePath: string,
    force = false,
    signal?: AbortSignal,
): Promise<void> {
    const args: string[] = ['worktree', 'remove', worktreePath];
    if (force) { args.push('--force'); }
    await exec(args, signal);
}
