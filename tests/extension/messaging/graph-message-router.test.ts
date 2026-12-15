import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import * as path from 'path';
import { RepoKind, type RepoContext } from '@core/git/domain/repo-context';
import type { GitBranch, GitStatus } from '@core/git/domain/git-status';
import type { GitTag } from '@core/git/domain/git-status';
import type { GitGraphCommit } from '@core/git/domain/git-commit';
import type { GitWorktree } from '@core/git/domain/git-worktree';
import type { GitExecutionContext, GitRuntime } from '@application/ports/git-runtime';
import type { SemanticGitOperation } from '@application/ports/git-operation';
import { GitPushOutcome } from '@application/ports/git-capabilities';
import { GraphOperationStatus, type GraphExtensionToWebviewMessage, type GraphWebviewToExtensionMessage } from '@protocol/graph/messages';
import type { RepositoryLocator } from '@protocol/shared/repo';
import { CliGitRuntime } from '@extension/git/cli-git-runtime';
import { GitCliBackend } from '@extension/git/git-cli-backend';
import { GetGraphDataUseCase, type GraphDataResult } from '@application/usecases/graph/get-graph-data';
import { RuntimeGitRepository } from '@extension/git/runtime-git-repository';
import { RuntimeWorktree } from '@extension/git/runtime-worktree';
import { GraphMessageRouter } from '@extension/messaging/graph-message-router';
import { RepositoryRuntimeRegistrar } from '@extension/repositories/repository-runtime-registrar';
import { createRepoContext } from '@extension/repositories/repo-context-factory';
import { MergeStrategy } from '@application/ports/merge-strategy';
import { resetMockVscode, setQuickPickValue, window, workspace } from '@tests/mocks/vscode';
import { RepositoryRegistry } from '@extension/repositories/repository-registry';
import type { RepositoryContextAccessor } from '@extension/repositories/repository-selection-store';
import { createRemoteWorkflowFixture, createSubmoduleFixture, createTempGitRepo, type TempGitRepo } from '@tests/helpers/git-repo';

describe('GraphMessageRouter', () => {
    const repos: TempGitRepo[] = [];

    afterEach(() => {
        while (repos.length) { repos.pop()!.cleanup(); }
        resetMockVscode();
    });

    it('resolves commit detail requests through repository locators', async () => {
        const calls: GitExecutionContext[] = [];
        const runtime: GitRuntime = {
            supports: () => true,
            async execute<TInput = unknown, TResult = unknown>(operation: SemanticGitOperation, context: GitExecutionContext, input: TInput): Promise<TResult> {
                calls.push(context);
                if (operation === 'getCommitFiles') {
                    return [{ status: 'M', filePath: 'modules/auth-kit', isSubmodule: true }] as TResult; // Router test exercises this operation as a file-list result.
                }
                if (operation === 'getCommitMessage') {
                    return `${context.repositoryId}:${commitFromInput(input)}` as TResult; // Router test exercises this operation as a message string.
                }
                throw new Error(`Unexpected operation ${operation}`);
            },
        };
        const registry = new RepositoryRegistry();
        const submoduleRepository = new RuntimeGitRepository({
            repoId: 'submodule-id',
            cwd: '/repo/modules/auth-kit',
            gitDir: '/repo/modules/auth-kit/.git',
            kind: 'submodule',
            label: 'auth-kit',
            parentRepositoryId: 'repo-id',
        }, runtime);
        registry.registerRepository(submoduleRepository);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const repository = {
            repoId: 'submodule-id',
            kind: 'submodule',
            path: '/repo/modules/auth-kit',
            parentRepoId: 'repo-id',
        } satisfies RepositoryLocator;
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/commitDetailsRequest',
            requestId: 'details-1',
            hash: 'abc123',
            repository,
        });

        expect(messages).toContainEqual({
            type: 'graph/commitDetailsResponse',
            requestId: 'details-1',
            hash: 'abc123',
            fullMessage: 'submodule-id:abc123',
            files: [{ status: 'M', filePath: 'modules/auth-kit', isSubmodule: true }],
        });
        expect(calls.map((call) => call.repositoryId)).toEqual(['submodule-id', 'submodule-id']);
    });

    it('returns paginated branch details from a real repository', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        const parent = repo.commitFile('README.md', 'base\n', 'base commit');
        const head = repo.commitFile('src/app.ts', 'export const app = true;\n', 'feature commit');
        const context = repoContext({ id: 'repo-id', cwd: repo.cwd, kind: RepoKind.Main, label: 'repo' });
        const registry = runtimeRegistryForUnbornContext(context);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor(context),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/branchDetailsRequest',
            requestId: 'branch-details-1',
            branch: 'main',
            page: { offset: 0, limit: 1 },
        });

        expect(messages).toContainEqual({
            type: 'graph/branchDetailsResponse',
            requestId: 'branch-details-1',
            page: { offset: 0, limit: 1 },
            details: expect.objectContaining({
                name: 'main',
                isRemote: false,
                isCurrent: true,
                head: expect.objectContaining({ hash: head, parentHashes: [parent] }),
                commits: [expect.objectContaining({ hash: head, message: 'feature commit' })],
                hasMore: true,
                loadedCount: 1,
            }),
        });
    });

    it('does not push graph data when a silent refresh returns the same snapshot', async () => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        const executeGraphData = vi.spyOn(getGraphData, 'execute').mockResolvedValue(graphDataResult());
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: 'repo-id',
            filters: {},
            page: { offset: 0, limit: 300 },
        });
        await router.refreshGraphData();

        expect(messages.filter((message) => message.type === 'graph/dataResponse')).toHaveLength(1);
        expect(messages.filter((message) => message.type === 'graph/dataPush')).toHaveLength(0);
        expect(executeGraphData).toHaveBeenCalledTimes(2);
    });

    it.each(['silent', 'requested', 'first'] as const)('coalesces updates received during a pending %s graph read into a fresh follow-up', async (kind) => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const getGraphData = new GetGraphDataUseCase();
        let finishRead: ((data: GraphDataResult) => void) | undefined;
        let notifyReadStarted: (() => void) | undefined;
        const read = new Promise<GraphDataResult>((resolve) => { finishRead = resolve; });
        const readStarted = new Promise<void>((resolve) => { notifyReadStarted = resolve; });
        const execute = vi.spyOn(getGraphData, 'execute');
        if (kind !== 'first') { execute.mockResolvedValueOnce(graphDataResult()); }
        execute.mockImplementationOnce(async () => { notifyReadStarted?.(); return read; })
            .mockResolvedValue(graphDataResult({ currentUser: 'latest state' }));
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); }, async () => {}, getGraphData,
            undefined, undefined, undefined, undefined, registry,
        );
        const request = { type: 'graph/dataRequest', requestId: 'initial', repoId: 'repo-id', filters: {}, page: { offset: 0, limit: 30 } } as const;
        if (kind !== 'first') { await router.handle(request); }
        const pending = kind === 'silent' ? router.refreshGraphData() : router.handle({ ...request, requestId: 'reload' });
        await readStarted;
        await router.refreshGraphData();
        await router.refreshGraphData();
        finishRead?.(graphDataResult({ currentUser: 'outdated state' }));
        await pending;

        expect(execute).toHaveBeenCalledTimes(kind === 'first' ? 2 : 3);
        expect(messages).toContainEqual(expect.objectContaining({ type: 'graph/dataPush', data: expect.objectContaining({ currentUser: 'latest state' }) }));
    });

    it('drops queued refreshes and late data when resetting a read whose use case does not reject on abort', async () => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const getGraphData = new GetGraphDataUseCase();
        let finishRead: ((data: GraphDataResult) => void) | undefined;
        let notifyReadStarted: (() => void) | undefined;
        const read = new Promise<GraphDataResult>((resolve) => { finishRead = resolve; });
        const readStarted = new Promise<void>((resolve) => { notifyReadStarted = resolve; });
        const execute = vi.spyOn(getGraphData, 'execute').mockResolvedValueOnce(graphDataResult())
            .mockImplementationOnce(async () => { notifyReadStarted?.(); return read; });
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); }, async () => {}, getGraphData,
            undefined, undefined, undefined, undefined, registry,
        );
        const request = { type: 'graph/dataRequest', requestId: 'initial', repoId: 'repo-id', filters: {}, page: { offset: 0, limit: 30 } } as const;
        await router.handle(request);
        messages.length = 0;
        const pending = router.handle({ ...request, requestId: 'cancelled' });
        await readStarted;
        await router.refreshGraphData();
        router.resetRefreshCache();
        finishRead?.(graphDataResult({ currentUser: 'cancelled state' }));
        await pending;

        expect(messages).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])('removes server-deleted branches after fetch and recovers an active branch filter: %s', async filtered => {
        const fixture = createRemoteWorkflowFixture();
        repos.push(fixture.local, fixture.remote, fixture.seed);
        const context = repoContext({ id: 'repo-id', cwd: fixture.local.cwd, kind: RepoKind.Main, label: 'repo' });
        const messages: GraphExtensionToWebviewMessage[] = [];
        const updated = vi.fn(async () => undefined);
        const router = new GraphMessageRouter(repositoryAccessor(context), message => { messages.push(message); }, updated,
            undefined, undefined, undefined, undefined, undefined, runtimeRegistryForUnbornContext(context));
        const filters = filtered ? { branches: ['origin/feature/nested'] } : {};
        const page = { offset: 0, limit: 300 };
        await router.handle({ type: 'graph/dataRequest', requestId: 'before-fetch', repoId: context.id, filters, page });
        expect(messages).toContainEqual(expect.objectContaining({ type: 'graph/dataResponse', data: expect.objectContaining({ branches: expect.arrayContaining([expect.objectContaining({ name: 'origin/feature/nested' })]) }) }));
        fixture.remote.git(['update-ref', '-d', 'refs/heads/feature/nested']);
        messages.length = 0;

        await router.handle({ type: 'graph/repositoryCommand', command: 'fetch' });
        expect(updated).toHaveBeenCalled();
        expect(messages).toContainEqual({ type: 'graph/refreshRequested' });
        await router.refreshGraphData();
        if (filtered) {
            expect(messages).toContainEqual({ type: 'graph/branchFilterInvalidated', branch: 'origin/feature/nested' });
            await router.handle({ type: 'graph/dataRequest', requestId: 'after-fetch', repoId: context.id, filters: {}, page });
        }
        const refreshed = messages.find(message => message.type === (filtered ? 'graph/dataResponse' : 'graph/dataPush'));
        if (!refreshed || (refreshed.type !== 'graph/dataResponse' && refreshed.type !== 'graph/dataPush')) { throw new Error('Expected refreshed graph data.'); }
        expect(refreshed.data.branches.some(branch => branch.name === 'origin/feature/nested')).toBe(false);
        expect(messages.some(message => message.type === 'graph/error')).toBe(false);
        router.dispose();
    });

    it('invalidates a selected branch renamed outside Look Git before refreshing', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        repo.commitFile('README.md', 'initial\n', 'initial commit');
        repo.git(['branch', '-m', 'develop']);
        const context = repoContext({ id: 'repo-id', cwd: repo.cwd, kind: RepoKind.Main, label: 'repo' });
        const registry = runtimeRegistryForUnbornContext(context);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor(context),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: context.id,
            filters: { branches: ['develop'] },
            page: { offset: 0, limit: 300 },
        });
        expect(messages).toContainEqual(expect.objectContaining({
            type: 'graph/dataResponse',
            data: expect.objectContaining({ currentBranch: 'develop' }),
        }));

        messages.length = 0;
        repo.git(['branch', '-m', 'main']);
        await router.refreshGraphData();

        expect(messages).toContainEqual({
            type: 'graph/branchFilterInvalidated',
            branch: 'develop',
        });
        expect(messages.some((message) => message.type === 'graph/error')).toBe(false);
    });

    it('invalidates a stale branch filter before serving a graph data request', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        repo.commitFile('README.md', 'initial\n', 'initial commit');
        repo.git(['branch', '-m', 'develop']);
        repo.git(['branch', '-m', 'main']);
        const context = repoContext({ id: 'repo-id', cwd: repo.cwd, kind: RepoKind.Main, label: 'repo' });
        const registry = runtimeRegistryForUnbornContext(context);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor(context),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: context.id,
            filters: { branches: ['develop'] },
            page: { offset: 0, limit: 300 },
        });

        expect(messages).toEqual([{
            type: 'graph/branchFilterInvalidated',
            branch: 'develop',
        }]);
    });

    it('refreshes submodule branches when the parent graph snapshot has not changed', async () => {
        const fixture = createSubmoduleFixture();
        try {
            const context = createRepoContext(fixture.parent.cwd);
            const registry = new RepositoryRegistry();
            await new RepositoryRuntimeRegistrar().registerContext(registry, context);
            const messages: GraphExtensionToWebviewMessage[] = [];
            const router = new GraphMessageRouter(
                repositoryAccessor(context), (message) => { messages.push(message); }, async () => {},
                undefined, undefined, undefined, undefined, undefined, registry,
            );
            await router.handle({ type: 'graph/dataRequest', requestId: 'parent', repoId: context.id, filters: {}, page: { offset: 0, limit: 30 } });
            await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: 'graph/submodulesPush' })), { timeout: 10000 });
            messages.length = 0;
            fixture.parent.git(['-C', fixture.subPath, 'branch', 'new-child-branch']);

            await router.refreshGraphData();

            await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({
                type: 'graph/submodulesPush',
                submodules: [expect.objectContaining({ branches: expect.arrayContaining([expect.objectContaining({ name: 'new-child-branch' })]) })],
            })), { timeout: 10000 });
            expect(messages.some((message) => message.type === 'graph/dataPush')).toBe(false);
        } finally {
            fixture.cleanup();
        }
    });

    it.each([
        ['worktreePull', true], ['branchPull', true], ['branchUpdate', true],
        ['worktreePull', false], ['branchPull', false], ['branchUpdate', false],
    ] as const)('detects conflicts in the targeted linked worktree after %s (git fails: %s)', async (command, fails) => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const repository = registry.resolveRepository({ repoId: 'repo-id', kind: 'main', path: '/repo' });
        const main = registry.worktrees('repo-id')[0]!;
        vi.spyOn(main, 'getStatus').mockResolvedValue({ staged: [], unstaged: [], conflicts: [], conflictState: 'none' });
        const linked = new RuntimeWorktree({
            repoId: 'repo-id', worktreeId: 'linked-id', path: '/repo-linked', gitDir: '/repo-linked/.git',
            repositoryKind: 'main', isMain: false, head: 'def456', branch: 'feature', dirty: false,
        }, neverRuntime());
        registry.registerWorktree(linked);
        vi.spyOn(repository, 'listBranches').mockResolvedValue([branch()]);
        vi.spyOn(repository, 'listWorktrees').mockResolvedValue([
            gitWorktree({ path: '/repo', head: 'abc123', branch: 'refs/heads/main', isMain: true }),
            gitWorktree({ path: '/repo-linked', head: 'def456', branch: 'refs/heads/feature' }),
        ]);
        vi.spyOn(repository, 'getUpstreamBranch').mockResolvedValue('origin/feature');
        vi.spyOn(repository, 'fetchAll').mockResolvedValue();
        let conflicted = false;
        vi.spyOn(linked, 'getStatus').mockImplementation(async () => ({
            staged: [], unstaged: [], conflicts: conflicted ? [statusEntry('U', 'U', 'conflict.txt')] : [],
            conflictState: conflicted ? 'merge' : 'none',
        }));
        vi.spyOn(linked, 'pull').mockImplementation(async () => {
            conflicted = true;
            if (fails) { throw new Error('Merge conflict'); }
        });
        const messages: GraphExtensionToWebviewMessage[] = [];
        const refresh = vi.fn(async () => {});
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); }, refresh,
            undefined, undefined, undefined, undefined, undefined, registry,
        );
        const message: GraphWebviewToExtensionMessage = command === 'worktreePull'
            ? { type: 'graph/worktreeCommand', command: 'pull', path: linked.path }
            : { type: 'graph/branchCommand', command: command === 'branchPull' ? 'pullBranchWorktree' : 'update', branch: 'feature', isRemote: false };

        setQuickPickValue('Pull (--no-rebase)');
        await router.handle(message);

        expect(messages).toContainEqual(expect.objectContaining({ type: 'graph/operationStatus', status: GraphOperationStatus.Conflict }));
        expect(messages.some((item) => item.type === 'graph/error')).toBe(false);
        expect(refresh).toHaveBeenCalledOnce();
    });

    it.each([false, true])('finishes a squash merge before refreshing views (refresh fails: %s)', async (refreshFails) => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const repository = registry.resolveRepository({ repoId: 'repo-id', kind: 'main', path: '/repo' });
        const worktree = registry.worktrees('repo-id')[0]!;
        vi.spyOn(repository, 'listBranches').mockResolvedValue([branch()]);
        vi.spyOn(worktree, 'getStatus').mockResolvedValue({ staged: [], unstaged: [], conflicts: [], conflictState: 'none' });
        vi.spyOn(worktree, 'merge').mockResolvedValue();
        setQuickPickValue('Squash (--squash)');
        let releaseRefresh: (() => void) | undefined;
        let markRefreshStarted: (() => void) | undefined;
        const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
        const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); }, async () => {
                markRefreshStarted?.();
                await refreshGate;
                if (refreshFails) { throw new Error('View refresh failed'); }
            }, undefined, undefined, undefined, undefined, undefined, registry,
        );

        const request = router.handle({ type: 'graph/branchCommand', command: 'mergeInto', branch: 'feature', isRemote: false });
        await refreshStarted;
        try {
            expect(worktree.merge).toHaveBeenCalledWith('feature', { strategy: MergeStrategy.Squash }, expect.any(AbortSignal));
            expect(messages).toContainEqual(expect.objectContaining({ type: 'graph/operationStatus', status: GraphOperationStatus.Success }));
        } finally {
            releaseRefresh?.();
            await request;
        }
        expect(messages.filter((message) => message.type === 'graph/operationStatus').map((message) => message.status))
            .toEqual([GraphOperationStatus.Running, GraphOperationStatus.Success]);
        if (refreshFails) {
            expect(messages).toContainEqual(expect.objectContaining({ type: 'graph/error', error: expect.objectContaining({ code: 'refreshFailed' }) }));
        }
    });

    it.each([false, true])('runs custom Squash + no-ff after both messages and reports its result before refreshing (conflicts: %s)', async (conflicts) => {
        const fixture = createSubmoduleFixture();
        let request: Promise<void> | undefined;
        let releaseRefresh: (() => void) | undefined;
        const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
        try {
            const { parent, subPath } = fixture;
            parent.git(['-C', subPath, 'checkout', '-b', 'feature']);
            parent.write(`${subPath}/child.txt`, 'incoming\n');
            parent.git(['-C', subPath, 'commit', '-am', 'incoming change']);
            const sourceHead = parent.gitTrim(['-C', subPath, 'rev-parse', 'HEAD']);
            parent.git(['-C', subPath, 'checkout', 'main']);
            parent.write(`${subPath}/${conflicts ? 'child.txt' : 'target.txt'}`, 'target\n');
            parent.git(['-C', subPath, 'add', '-A']);
            parent.git(['-C', subPath, 'commit', '-m', 'target change']);
            const previousHead = parent.gitTrim(['-C', subPath, 'rev-parse', 'HEAD']);
            const context = createRepoContext(parent.cwd);
            const registry = new RepositoryRegistry();
            await new RepositoryRuntimeRegistrar().registerContext(registry, context);
            const child = registry.repositories().find((repository) => repository.kind === 'submodule');
            if (!child) { throw new Error('Expected registered submodule.'); }
            const messages: GraphExtensionToWebviewMessage[] = [];
            const refresh = vi.fn(async () => refreshGate);
            const router = new GraphMessageRouter(
                repositoryAccessor(context), (message) => { messages.push(message); }, refresh,
                undefined, undefined, undefined, vscode.Uri.file('/extension'), undefined, registry,
            );
            workspace.values.set('lookGit.commitMessageEditor', 'editor');
            setQuickPickValue('Squash + no-ff');

            request = router.handle({
                type: 'graph/branchCommand', command: 'mergeInto', branch: 'feature', isRemote: false,
                repository: { repoId: child.repoId, kind: 'submodule', path: child.cwd, parentRepoId: context.id },
            });
            await vi.waitFor(() => expect(window.webviewPanels).toHaveLength(1), { timeout: 10000 });
            expect(operationStatuses(messages)).toEqual([]);
            window.webviewPanels[0]?.webview.messageHandler?.({ type: 'commitMessage/apply', message: 'Squashed feature' });
            await vi.waitFor(() => expect(window.webviewPanels).toHaveLength(2), { timeout: 10000 });
            expect(operationStatuses(messages)).toEqual([]);
            window.webviewPanels[1]?.webview.messageHandler?.({ type: 'commitMessage/apply', message: 'Merge feature (squashed)' });
            await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce(), { timeout: 10000 });

            expect(operationStatuses(messages)).toEqual([
                GraphOperationStatus.Running, conflicts ? GraphOperationStatus.Conflict : GraphOperationStatus.Success,
            ]);
            expect(parent.gitTrim(['-C', subPath, 'rev-parse', 'feature'])).toBe(sourceHead);
            if (conflicts) {
                expect((await registry.worktrees(child.repoId)[0]!.getStatus()).conflicts.map((file) => file.filePath)).toEqual(['child.txt']);
                expect(parent.gitTrim(['-C', subPath, 'rev-parse', 'HEAD'])).toBe(previousHead);
            } else {
                expect(parent.gitTrim(['-C', subPath, 'rev-parse', 'HEAD^1'])).toBe(previousHead);
                expect(parent.gitTrim(['-C', subPath, 'rev-list', '--count', `${previousHead}..HEAD`])).toBe('2');
                expect(parent.gitTrim(['-C', subPath, 'log', '-1', '--format=%s', 'HEAD^2'])).toBe('Squashed feature');
            }
        } finally {
            for (const panel of window.webviewPanels) { panel.dispose(); }
            releaseRefresh?.();
            await request;
            fixture.cleanup();
        }
    });

    it('responds with the default branch and WIP for an initialized repository without commits', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        repo.write('test.py', 'print("hello world")\n');
        const context = repoContext({ id: 'repo-id', cwd: repo.cwd, kind: RepoKind.Main, label: 'repo' });
        const registry = runtimeRegistryForUnbornContext(context);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor(context),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph-empty-main',
            repoId: context.id,
            filters: {},
            page: { offset: 0, limit: 300 },
        });

        expect(messages).toContainEqual(expect.objectContaining({
            type: 'graph/dataResponse',
            requestId: 'graph-empty-main',
            data: expect.objectContaining({
                commits: [],
                currentBranch: 'main',
                branches: expect.arrayContaining([
                    expect.objectContaining({ name: 'main', isCurrent: true, isRemote: false }),
                ]),
                worktreeWips: expect.arrayContaining([
                    expect.objectContaining({
                        path: repo.cwd,
                        branch: 'main',
                        staged: 0,
                        unstaged: 0,
                        untracked: 1,
                        conflicts: 0,
                    }),
                ]),
                hasMore: false,
                loadedCount: 0,
                totalCount: 0,
            }),
        }));
        expect(messages.some((message) => message.type === 'graph/error')).toBe(false);
    });

    it('responds with empty graph data for an initialized worktree context without commits', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        const context = repoContext({ id: 'worktree-id', cwd: repo.cwd, kind: RepoKind.Worktree, parentId: 'repo-id', label: 'repo-worktree' });
        const registry = runtimeRegistryForUnbornContext(context);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const router = new GraphMessageRouter(
            repositoryAccessor(context),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph-empty-worktree',
            repoId: context.id,
            filters: {},
            page: { offset: 0, limit: 300 },
        });

        expect(messages).toContainEqual(expect.objectContaining({
            type: 'graph/dataResponse',
            requestId: 'graph-empty-worktree',
            data: expect.objectContaining({
                commits: [],
                currentBranch: 'main',
                branches: expect.arrayContaining([
                    expect.objectContaining({ name: 'main', isCurrent: true, isRemote: false }),
                ]),
                hasMore: false,
                loadedCount: 0,
                totalCount: 0,
            }),
        }));
        expect(messages.some((message) => message.type === 'graph/error')).toBe(false);
    });

    it('responds with empty graph data for an initialized submodule context without commits', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        const context = repoContext({ id: 'submodule-id', cwd: repo.cwd, kind: RepoKind.Submodule, parentId: 'repo-id', label: 'auth-kit' });
        const registry = runtimeRegistryForUnbornContext(context);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const repository = {
            repoId: context.id,
            kind: 'submodule',
            path: context.cwd,
            parentRepoId: context.parentId,
        } satisfies RepositoryLocator;
        const router = new GraphMessageRouter(
            repositoryAccessor(repoContext({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' })),
            (message) => { messages.push(message); },
            async () => {},
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph-empty-submodule',
            repoId: 'repo-id',
            repository,
            filters: {},
            page: { offset: 0, limit: 300 },
        });

        expect(messages).toContainEqual(expect.objectContaining({
            type: 'graph/dataResponse',
            requestId: 'graph-empty-submodule',
            data: expect.objectContaining({
                repository,
                commits: [],
                currentBranch: 'main',
                branches: expect.arrayContaining([
                    expect.objectContaining({ name: 'main', isCurrent: true, isRemote: false }),
                ]),
                hasMore: false,
                loadedCount: 0,
                totalCount: 0,
            }),
        }));
        expect(messages.some((message) => message.type === 'graph/error')).toBe(false);
    });

    it('resolves worktree WIPs for dirty registered worktrees through the runtime registry', async () => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, statusRuntime());
        registry.registerWorktree(new RuntimeWorktree({
            repoId: 'repo-id',
            worktreeId: 'clean-worktree-id',
            path: '/repo-clean',
            gitDir: '/repo-clean/.git',
            repositoryKind: 'main',
            isMain: false,
            head: 'def456',
            branch: 'feature/clean',
            dirty: false,
        }, statusRuntime()));
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        const executeGraphData = vi.spyOn(getGraphData, 'execute').mockResolvedValue(graphDataResult());
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: 'repo-id',
            filters: {},
            page: { offset: 0, limit: 300 },
        });

        const options = executeGraphData.mock.calls[0]?.[4];
        expect(options?.resolveWorktreeWips).toBeDefined();
        const wips = await options!.resolveWorktreeWips!([
            gitWorktree({ path: '/repo', head: 'abc123', branch: 'main', isMain: true }),
            gitWorktree({ path: '/repo-clean', head: 'def456', branch: 'feature/clean' }),
            gitWorktree({ path: '/repo-unregistered', head: '0123abc', branch: 'feature/orphan' }),
        ]);

        expect(wips).toEqual([{
            path: '/repo',
            head: 'abc123',
            branch: 'main',
            staged: 1,
            unstaged: 1,
            untracked: 1,
            conflicts: 1,
        }]);
    });

    it('excludes an undiscovered nested repository from worktree WIPs and details', async () => {
        const repo = createTempGitRepo();
        repos.push(repo);
        repo.mkdir('android/engage_android');
        repo.git(['-C', 'android/engage_android', 'init', '-q']);
        const parentContext = repoContext({ id: 'repo-id', cwd: repo.cwd, kind: RepoKind.Main, label: 'repo' });
        const status: GitStatus = {
            staged: [],
            unstaged: [
                statusEntry('?', '?', '.gitignore'),
                statusEntry('?', '?', 'android/engage_android/'),
                statusEntry('?', '?', 'notes/'),
            ],
            conflicts: [],
            conflictState: 'none',
        };
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, fixedStatusRuntime(status), repo.cwd);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        const executeGraphData = vi.spyOn(getGraphData, 'execute').mockResolvedValue(graphDataResult());
        const repository = { repoId: 'repo-id', kind: 'main', path: repo.cwd } satisfies RepositoryLocator;
        const router = new GraphMessageRouter(
            repositoryAccessor(parentContext),
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: parentContext.id,
            repository,
            filters: {},
            page: { offset: 0, limit: 300 },
        });
        const resolveWorktreeWips = executeGraphData.mock.calls[0]?.[4]?.resolveWorktreeWips;
        expect(resolveWorktreeWips).toBeDefined();
        const wips = await resolveWorktreeWips!([
            gitWorktree({ path: repo.cwd, head: 'abc123', branch: 'main', isMain: true }),
        ]);
        await router.handle({
            type: 'graph/worktreeDetailsRequest',
            requestId: 'worktree-details-1',
            path: repo.cwd,
            repository,
        });

        expect(wips).toEqual([{
            path: repo.cwd,
            head: 'abc123',
            branch: 'main',
            staged: 0,
            unstaged: 0,
            untracked: 2,
            conflicts: 0,
        }]);
        expect(messages).toContainEqual({
            type: 'graph/worktreeDetailsResponse',
            requestId: 'worktree-details-1',
            path: repo.cwd,
            head: 'abc123',
            branch: 'main',
            files: [
                { status: '?', filePath: '.gitignore', origPath: undefined },
                { status: '?', filePath: 'notes/', origPath: undefined },
            ],
        });
    });

    it('resolves worktree WIPs for a submodule repository locator', async () => {
        const registry = new RepositoryRegistry();
        const runtime = statusRuntime('/repo/modules/auth-kit');
        registry.registerRepository(new RuntimeGitRepository({
            repoId: 'submodule-id',
            cwd: '/repo/modules/auth-kit',
            gitDir: '/repo/modules/auth-kit/.git',
            kind: 'submodule',
            label: 'auth-kit',
            parentRepositoryId: 'repo-id',
        }, runtime));
        registry.registerWorktree(new RuntimeWorktree({
            repoId: 'submodule-id',
            worktreeId: 'submodule-worktree-id',
            path: '/repo/modules/auth-kit',
            gitDir: '/repo/modules/auth-kit/.git',
            repositoryKind: 'submodule',
            parentRepositoryId: 'repo-id',
            isMain: true,
            head: 'sub123',
            branch: 'main',
            dirty: true,
        }, runtime));
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        const executeGraphData = vi.spyOn(getGraphData, 'execute').mockResolvedValue(graphDataResult());
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: 'repo-id',
            repository: {
                repoId: 'submodule-id',
                kind: 'submodule',
                path: '/repo/modules/auth-kit',
                parentRepoId: 'repo-id',
            },
            filters: {},
            page: { offset: 0, limit: 300 },
        });

        const options = executeGraphData.mock.calls[0]?.[4];
        expect(options?.resolveWorktreeWips).toBeDefined();
        const wips = await options!.resolveWorktreeWips!([
            gitWorktree({ path: '/repo/modules/auth-kit', head: 'sub123', branch: 'main', isMain: true }),
        ]);

        expect(wips).toEqual([{
            path: '/repo/modules/auth-kit',
            head: 'sub123',
            branch: 'main',
            staged: 1,
            unstaged: 1,
            untracked: 1,
            conflicts: 1,
        }]);
    });

    it('pushes graph data when a silent refresh returns a changed snapshot', async () => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        vi.spyOn(getGraphData, 'execute')
            .mockResolvedValueOnce(graphDataResult())
            .mockResolvedValueOnce(graphDataResult({
                commits: [commit({ hash: 'def456', shortHash: 'def456', message: 'change' })],
            }));
        const router = new GraphMessageRouter(
            repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: 'repo-id',
            filters: {},
            page: { offset: 0, limit: 300 },
        });
        await router.refreshGraphData();

        expect(messages.filter((message) => message.type === 'graph/dataResponse')).toHaveLength(1);
        expect(messages.filter((message) => message.type === 'graph/dataPush')).toHaveLength(1);
    });

    it('pushes empty graph data instead of a runtime error after the active repository closes', async () => {
        const context = { id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' } satisfies RepoContext;
        const repositories: { currentContext: RepoContext | undefined; readonly contexts: readonly RepoContext[] } = {
            currentContext: context,
            contexts: [context],
        };
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        vi.spyOn(getGraphData, 'execute').mockResolvedValue(graphDataResult());
        const router = new GraphMessageRouter(
            repositories,
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        await router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: context.id,
            filters: {},
            page: { offset: 0, limit: 300 },
        });
        repositories.currentContext = undefined;
        registry.clear();

        await router.refreshGraphData();

        expect(messages).toContainEqual(expect.objectContaining({
            type: 'graph/dataPush',
            repoId: '',
            data: expect.objectContaining({ commits: [], branches: [], worktrees: [] }),
        }));
        expect(messages.some((message) => message.type === 'graph/error')).toBe(false);
    });

    it('cancels graph requests when the repository refresh cache is reset', async () => {
        const context = { id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' } satisfies RepoContext;
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, neverRuntime());
        const messages: GraphExtensionToWebviewMessage[] = [];
        const getGraphData = new GetGraphDataUseCase();
        let markRequestStarted: (() => void) | undefined;
        const requestStarted = new Promise<void>((resolve) => { markRequestStarted = resolve; });
        vi.spyOn(getGraphData, 'execute').mockImplementation(async (_repository, _filters, _page, signal) => {
            markRequestStarted?.();
            return new Promise<GraphDataResult>((_resolve, reject) => {
                signal?.addEventListener('abort', () => {
                    const error = new Error('Graph request was cancelled.');
                    error.name = 'AbortError';
                    reject(error);
                }, { once: true });
            });
        });
        const router = new GraphMessageRouter(
            repositoryAccessor(context),
            (message) => { messages.push(message); },
            async () => {},
            getGraphData,
            undefined,
            undefined,
            undefined,
            undefined,
            registry,
        );

        const request = router.handle({
            type: 'graph/dataRequest',
            requestId: 'graph:replace:0:0',
            repoId: context.id,
            filters: {},
            page: { offset: 0, limit: 300 },
        });
        await requestStarted;

        router.resetRefreshCache();
        await request;

        expect(messages.some((message) => message.type === 'graph/dataResponse')).toBe(false);
        expect(messages.some((message) => message.type === 'graph/error')).toBe(false);
    });

    it('does not report success or refresh when native publication is delegated', async () => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, pushRuntime(GitPushOutcome.Delegated, true));
        const messages: GraphExtensionToWebviewMessage[] = [];
        const onRepositoryUpdated = vi.fn(async () => {});
        const router = graphRouter(registry, messages, onRepositoryUpdated);

        await router.handle({ type: 'graph/branchCommand', command: 'push', branch: 'main', isRemote: false });

        expect(messages
            .filter((message) => message.type === 'graph/operationStatus')
            .map((message) => message.status))
            .toEqual([GraphOperationStatus.Running, GraphOperationStatus.Delegated]);
        expect(onRepositoryUpdated).not.toHaveBeenCalled();
    });

    it('reports success and refreshes after a completed branch push', async () => {
        const registry = new RepositoryRegistry();
        const runtime = pushRuntime(GitPushOutcome.Completed, true);
        registerRuntimeRepository(registry, runtime);
        const messages: GraphExtensionToWebviewMessage[] = [];
        const onRepositoryUpdated = vi.fn(async () => {});
        const router = graphRouter(registry, messages, onRepositoryUpdated);

        await router.handle({ type: 'graph/branchCommand', command: 'push', branch: 'main', isRemote: false });

        expect(operationStatuses(messages)).toEqual([GraphOperationStatus.Running, GraphOperationStatus.Success]);
        expect(onRepositoryUpdated).toHaveBeenCalledOnce();
    });

    it('does not report success or refresh when a worktree publication is delegated', async () => {
        const registry = new RepositoryRegistry();
        registerRuntimeRepository(registry, pushRuntime(GitPushOutcome.Delegated, false));
        const messages: GraphExtensionToWebviewMessage[] = [];
        const onRepositoryUpdated = vi.fn(async () => {});
        const router = graphRouter(registry, messages, onRepositoryUpdated);

        await router.handle({ type: 'graph/worktreeCommand', command: 'push' });

        expect(operationStatuses(messages)).toEqual([GraphOperationStatus.Running, GraphOperationStatus.Delegated]);
        expect(onRepositoryUpdated).not.toHaveBeenCalled();
    });
});

function graphRouter(
    registry: RepositoryRegistry,
    messages: GraphExtensionToWebviewMessage[],
    onRepositoryUpdated: () => Promise<void>,
): GraphMessageRouter {
    return new GraphMessageRouter(
        repositoryAccessor({ id: 'repo-id', cwd: '/repo', kind: RepoKind.Main, label: 'repo' }),
        (message) => { messages.push(message); },
        onRepositoryUpdated,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        registry,
    );
}

function pushRuntime(outcome: GitPushOutcome, includeBranches: boolean): GitRuntime {
    return {
        supports: () => true,
        async execute<TInput = unknown, TResult = unknown>(operation: SemanticGitOperation, _context: GitExecutionContext, _input: TInput): Promise<TResult> {
            if (includeBranches && operation === 'listBranches') {
                return [branch({ upstream: undefined })] as TResult; // The fixture returns the result defined by this semantic operation.
            }
            if (operation === 'getStatus') {
                return { staged: [], unstaged: [], conflicts: [], conflictState: 'none' } as TResult; // The fixture returns the result defined by this semantic operation.
            }
            if (operation === 'push' || operation === 'pushBranch') {
                return outcome as TResult; // The fixture returns the result defined by this semantic operation.
            }
            throw new Error(`Unexpected operation ${operation}`);
        },
    };
}

function operationStatuses(messages: readonly GraphExtensionToWebviewMessage[]): readonly GraphOperationStatus[] {
    return messages
        .filter((message) => message.type === 'graph/operationStatus')
        .map((message) => message.status);
}

function commitFromInput(input: unknown): string {
    if (typeof input === 'object' && input !== null && 'commit' in input && typeof input.commit === 'string') {
        return input.commit;
    }
    throw new Error('Expected commit input.');
}

function statusRuntime(dirtyCwd = '/repo'): GitRuntime {
    return {
        supports: () => true,
        async execute<TInput = unknown, TResult = unknown>(operation: SemanticGitOperation, context: GitExecutionContext, _input: TInput): Promise<TResult> {
            if (operation !== 'getStatus') { throw new Error(`Unexpected operation ${operation}`); }
            if (context.cwd === dirtyCwd) {
                return {
                    staged: [statusEntry('M', ' ', 'staged.txt')],
                    unstaged: [statusEntry(' ', 'M', 'modified.txt'), statusEntry('?', '?', 'untracked.txt')],
                    conflicts: [statusEntry('U', 'U', 'conflict.txt')],
                    conflictState: 'merge',
                } as TResult;
            }
            return { staged: [], unstaged: [], conflicts: [], conflictState: 'none' } as TResult;
        },
    };
}

function fixedStatusRuntime(status: GitStatus): GitRuntime {
    return {
        supports: () => true,
        async execute<_TInput = unknown, TResult = unknown>(operation: SemanticGitOperation): Promise<TResult> {
            if (operation !== 'getStatus') { throw new Error(`Unexpected operation ${operation}`); }
            return status as TResult; // The fixture returns the result defined by this semantic operation.
        },
    };
}

function statusEntry(indexStatus: string, workTreeStatus: string, filePath: string) {
    return { indexStatus, workTreeStatus, filePath };
}

function gitWorktree(overrides: { path: string; head: string; branch: string | undefined; isMain?: boolean }): GitWorktree {
    return {
        path: overrides.path,
        head: overrides.head,
        branch: overrides.branch,
        isMain: overrides.isMain ?? false,
        isDetached: false,
        isLocked: false,
    };
}

function neverRuntime(): GitRuntime {
    return {
        supports: () => false,
        async execute<TInput = unknown, TResult = unknown>(operation: SemanticGitOperation, _context: GitExecutionContext, _input: TInput): Promise<TResult> {
            throw new Error(`Unexpected operation ${operation}`);
        },
    };
}

function registerRuntimeRepository(registry: RepositoryRegistry, runtime: GitRuntime, cwd = '/repo'): void {
    registry.registerRepository(new RuntimeGitRepository({
        repoId: 'repo-id',
        cwd,
        gitDir: path.join(cwd, '.git'),
        kind: 'main',
        label: 'repo',
    }, runtime));
    registry.registerWorktree(new RuntimeWorktree({
        repoId: 'repo-id',
        worktreeId: 'repo-id',
        path: cwd,
        gitDir: path.join(cwd, '.git'),
        repositoryKind: 'main',
        isMain: true,
        head: 'abc123',
        branch: 'main',
        dirty: false,
    }, runtime));
}

function runtimeRegistryForUnbornContext(context: RepoContext): RepositoryRegistry {
    const registry = new RepositoryRegistry();
    const runtime = new CliGitRuntime((args, runtimeContext, options) => new GitCliBackend(runtimeContext.cwd).run(args, options));
    const repoId = context.kind === RepoKind.Worktree ? context.parentId ?? context.id : context.id;
    const repositoryKind = context.kind === RepoKind.Submodule ? 'submodule' : 'main';
    registry.registerRepository(new RuntimeGitRepository({
        repoId,
        cwd: context.cwd,
        gitDir: `${context.cwd}/.git`,
        kind: repositoryKind,
        label: context.label,
        parentRepositoryId: context.kind === RepoKind.Submodule ? context.parentId : undefined,
    }, runtime));
    registry.registerWorktree(new RuntimeWorktree({
        repoId,
        worktreeId: context.id,
        path: context.cwd,
        gitDir: `${context.cwd}/.git`,
        repositoryKind,
        parentRepositoryId: context.kind === RepoKind.Submodule ? context.parentId : undefined,
        isMain: context.kind !== RepoKind.Worktree,
        head: 'HEAD',
        branch: undefined,
        dirty: false,
    }, runtime));
    return registry;
}

function repoContext(context: RepoContext): RepoContext {
    return context;
}

function repositoryAccessor(
    currentContext: RepoContext | undefined,
    contexts: readonly RepoContext[] = currentContext ? [currentContext] : [],
): RepositoryContextAccessor {
    return { currentContext, contexts };
}

function graphDataResult(overrides: Partial<GraphDataResult> = {}): GraphDataResult {
    return {
        branches: [branch()],
        tags: [] satisfies readonly GitTag[],
        commits: [commit()],
        currentBranchCommitHashes: ['abc123'],
        currentBranch: 'main',
        currentUser: 'Mathias',
        hasMore: false,
        loadedCount: overrides.commits?.length ?? 1,
        totalCount: overrides.commits?.length ?? 1,
        hasRemotes: false,
        worktrees: [],
        worktreeWips: [],
        submodules: [],
        warnings: [],
        ...overrides,
    };
}

function branch(overrides: Partial<GitBranch> = {}): GitBranch {
    return {
        name: 'main',
        isRemote: false,
        isCurrent: true,
        hash: 'abc123',
        ahead: 0,
        behind: 0,
        ...overrides,
    };
}

function commit(overrides: Partial<GitGraphCommit> = {}): GitGraphCommit {
    return {
        hash: 'abc123',
        shortHash: 'abc123',
        message: 'initial',
        authorName: 'Mathias',
        authorEmail: 'mathias@example.com',
        authorDate: '2026-06-21T00:00:00.000Z',
        parentHashes: [],
        refs: [],
        ...overrides,
    };
}
