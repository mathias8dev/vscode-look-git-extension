import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeRepositoryFactory } from '@extension/git/runtime-repository-factory';
import { RepoKind, type RepoContext } from '@core/git/domain/repo-context';
import type { GitExecutionContext, GitRuntime } from '@application/ports/git-runtime';
import type { SemanticGitOperation } from '@application/ports/git-operation';
import type { GitStatus } from '@core/git/domain/git-status';
import type { GitWorktree } from '@core/git/domain/git-worktree';
import { stableRepoContextId } from '@extension/repositories/repo-context-id';
import { CliGitRuntime } from '@extension/git/cli-git-runtime';
import { GitCliBackend } from '@extension/git/git-cli-backend';
import { createSubmoduleFixture, createTempGitRepo, normalizePathForCompare, type TempGitRepo } from '@tests/helpers/git-repo';
import { createSubmoduleRepoContext } from '@extension/repositories/repo-context-factory';

describe('RuntimeRepositoryFactory', () => {
    const repos: TempGitRepo[] = [];

    afterEach(() => {
        while (repos.length) { repos.pop()!.cleanup(); }
    });

    it('creates runtime repositories from repository contexts', async () => {
        const runtime = runtimeWith();
        const factory = new RuntimeRepositoryFactory(runtime);
        const repository = factory.createRepository({
            id: 'repo',
            cwd: '/repo',
            kind: RepoKind.Main,
            label: 'repo',
        });

        expect(repository).toMatchObject({
            repoId: 'repo',
            cwd: '/repo',
            gitDir: path.join('/repo', '.git'),
            kind: 'main',
            label: 'repo',
            runtime,
        });
    });

    it('creates runtime worktrees with head, branch, and dirty facts', async () => {
        const runtime = runtimeWith({
            statusByCwd: {
                '/repo': {
                    staged: [{ indexStatus: 'M', workTreeStatus: ' ', filePath: 'a.ts' }],
                    unstaged: [],
                    conflicts: [],
                    conflictState: 'none',
                },
            },
        });
        const factory = new RuntimeRepositoryFactory(runtime);
        const worktree = await factory.createMainWorktree({
            id: 'repo',
            cwd: '/repo',
            kind: RepoKind.Main,
            label: 'repo',
        });

        expect(worktree).toMatchObject({
            repoId: 'repo',
            worktreeId: 'repo',
            path: '/repo',
            isMain: true,
            head: 'abc123',
            branch: 'main',
            dirty: true,
            runtime,
        });
    });

    it('creates the main runtime worktree for an initialized repository without commits', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        const runtime = new CliGitRuntime((args, runtimeContext, options) => new GitCliBackend(runtimeContext.cwd).run(args, options));
        const factory = new RuntimeRepositoryFactory(runtime);

        const worktree = await factory.createMainWorktree({
            id: 'repo',
            cwd: repo.cwd,
            kind: RepoKind.Main,
            label: 'repo',
        });

        expect(worktree).toMatchObject({
            repoId: 'repo',
            worktreeId: 'repo',
            path: repo.cwd,
            isMain: true,
            head: 'HEAD',
            branch: 'main',
            dirty: false,
            runtime,
        });
    });

    it('creates the main runtime worktree for an initialized worktree context without commits', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        const runtime = new CliGitRuntime((args, runtimeContext, options) => new GitCliBackend(runtimeContext.cwd).run(args, options));
        const factory = new RuntimeRepositoryFactory(runtime);

        const worktree = await factory.createMainWorktree({
            id: 'worktree-id',
            cwd: repo.cwd,
            kind: RepoKind.Worktree,
            parentId: 'repo-id',
            label: 'repo-worktree',
        });

        expect(worktree).toMatchObject({
            repoId: 'repo-id',
            worktreeId: 'worktree-id',
            path: repo.cwd,
            isMain: false,
            head: 'HEAD',
            branch: 'main',
            dirty: false,
            runtime,
        });
    });

    it('creates the main runtime worktree for an initialized submodule context without commits', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        const runtime = new CliGitRuntime((args, runtimeContext, options) => new GitCliBackend(runtimeContext.cwd).run(args, options));
        const factory = new RuntimeRepositoryFactory(runtime);

        const worktree = await factory.createMainWorktree({
            id: 'submodule-id',
            cwd: repo.cwd,
            kind: RepoKind.Submodule,
            parentId: 'repo-id',
            label: 'auth-kit',
        });

        expect(worktree).toMatchObject({
            repoId: 'submodule-id',
            worktreeId: 'submodule-id',
            path: repo.cwd,
            isMain: true,
            head: 'HEAD',
            branch: 'main',
            dirty: false,
            runtime,
        });
    });

    it('uses parent repository id for linked worktree contexts', async () => {
        const runtime = runtimeWith();
        const factory = new RuntimeRepositoryFactory(runtime);
        const context = {
            id: 'worktree',
            cwd: '/repo-linked',
            kind: RepoKind.Worktree,
            parentId: 'repo',
            label: 'repo-linked',
        } satisfies RepoContext;

        const repository = factory.createRepository(context);
        const worktree = await factory.createMainWorktree(context);

        expect(repository.repoId).toBe('repo');
        expect(worktree.repoId).toBe('repo');
        expect(worktree.worktreeId).toBe('worktree');
        expect(worktree.isMain).toBe(false);
    });

    it('creates runtime worktrees for linked worktrees discovered from the repository', async () => {
        const runtime = runtimeWith({
            worktrees: [
                gitWorktree('/repo', 'abc123', 'refs/heads/main', true),
                gitWorktree('/repo-linked', 'def456', 'refs/heads/feature/linked', false),
            ],
            statusByCwd: {
                '/repo-linked': {
                    staged: [],
                    unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'linked.ts' }],
                    conflicts: [],
                    conflictState: 'none',
                },
            },
        });
        const factory = new RuntimeRepositoryFactory(runtime);
        const worktrees = await factory.createWorktrees({
            id: 'repo',
            cwd: '/repo',
            kind: RepoKind.Main,
            label: 'repo',
        });

        expect(worktrees).toHaveLength(2);
        expect(worktrees[1]).toMatchObject({
            repoId: 'repo',
            worktreeId: stableRepoContextId('/repo-linked'),
            path: '/repo-linked',
            isMain: false,
            head: 'def456',
            branch: 'refs/heads/feature/linked',
            dirty: true,
            runtime,
        });
    });

    it('skips prunable linked worktrees during runtime registration', async () => {
        const runtime = runtimeWith({
            worktrees: [
                gitWorktree('/repo', 'abc123', 'refs/heads/main', true),
                { ...gitWorktree('/tmp/missing', 'def456', 'refs/heads/missing', false), isPrunable: true },
            ],
            statusByCwd: {
                '/tmp/missing': {
                    staged: [],
                    unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'missing.ts' }],
                    conflicts: [],
                    conflictState: 'none',
                },
            },
        });
        const factory = new RuntimeRepositoryFactory(runtime);
        const worktrees = await factory.createWorktrees({
            id: 'repo',
            cwd: '/repo',
            kind: RepoKind.Main,
            label: 'repo',
        });

        expect(worktrees.map((worktree) => worktree.path)).toEqual(['/repo']);
    });

    it('maps submodule contexts to submodule repositories', async () => {
        const runtime = runtimeWith();
        const factory = new RuntimeRepositoryFactory(runtime);
        const repository = factory.createRepository({
            id: 'sub',
            cwd: '/repo/sub',
            kind: RepoKind.Submodule,
            parentId: 'repo',
            label: 'sub',
        });

        expect(repository).toMatchObject({
            repoId: 'sub',
            kind: 'submodule',
        });
    });

    it('uses the submodule working directory for its main worktree instead of the git metadata directory', async () => {
        const fixture = createSubmoduleFixture();
        try {
            const childPath = path.join(fixture.parent.cwd, fixture.subPath);
            const context = createSubmoduleRepoContext(childPath, 'parent');
            const factory = new RuntimeRepositoryFactory();
            const repository = factory.createRepository(context);

            expect((await repository.listWorktrees()).map((worktree) => worktree.path)).toEqual([childPath]);
            expect((await factory.createWorktrees(context)).map((worktree) => worktree.path)).toEqual([childPath]);

            const linkedPath = path.join(fixture.parent.cwd, 'child-linked');
            fixture.parent.git(['-C', fixture.subPath, 'worktree', 'add', '-b', 'linked', linkedPath]);
            const fromLinked = factory.createRepository({ ...context, cwd: linkedPath });
            expect((await fromLinked.listWorktrees()).map((worktree) => normalizePathForCompare(worktree.path)))
                .toEqual([childPath, linkedPath].map(normalizePathForCompare));
        } finally {
            fixture.cleanup();
        }
    });

    it.skipIf(process.platform === 'win32')('preserves spaces at the end of a submodule working directory', async () => {
        const fixture = createSubmoduleFixture();
        try {
            const subPath = 'modules/child with space ';
            fixture.parent.git(['mv', fixture.subPath, subPath]);
            const childPath = path.join(fixture.parent.cwd, subPath);
            const context = createSubmoduleRepoContext(childPath, 'parent');
            const repository = new RuntimeRepositoryFactory().createRepository(context);

            expect((await repository.listWorktrees()).map((worktree) => worktree.path)).toEqual([childPath]);
        } finally {
            fixture.cleanup();
        }
    });
});

function runtimeWith(overrides: Partial<{
    readonly headByCwd: Readonly<Record<string, string>>;
    readonly currentBranchByCwd: Readonly<Record<string, string>>;
    readonly statusByCwd: Readonly<Record<string, GitStatus>>;
    readonly worktrees: readonly GitWorktree[];
}> = {}): GitRuntime {
    return {
        supports: () => true,
        execute: async <TInput, TResult>(operation: SemanticGitOperation, context: GitExecutionContext, _input: TInput): Promise<TResult> => {
            switch (operation) {
                case 'resolveRef':
                    return (overrides.headByCwd?.[context.cwd] ?? 'abc123') as TResult;
                case 'listBranches':
                    return [{
                        name: overrides.currentBranchByCwd?.[context.cwd] ?? 'main',
                        isRemote: false,
                        isCurrent: true,
                        hash: overrides.headByCwd?.[context.cwd] ?? 'abc123',
                        ahead: 0,
                        behind: 0,
                    }] as TResult;
                case 'getStatus':
                    return (overrides.statusByCwd?.[context.cwd] ?? cleanStatus()) as TResult;
                case 'listWorktrees':
                    return (overrides.worktrees ?? []) as TResult;
                default:
                    throw new Error(`Unexpected operation: ${operation}`);
            }
        },
    };
}

function cleanStatus(): GitStatus {
    return {
        staged: [],
        unstaged: [],
        conflicts: [],
        conflictState: 'none',
    };
}

function gitWorktree(path: string, head: string, branch: string | undefined, isMain: boolean): GitWorktree {
    return {
        path,
        head,
        branch,
        isMain,
        isDetached: branch === undefined,
        isLocked: false,
    };
}
