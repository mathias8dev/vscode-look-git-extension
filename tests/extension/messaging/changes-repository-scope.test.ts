import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitExecutionContext, GitRuntime } from '@application/ports/git-runtime';
import type { SemanticGitOperation } from '@application/ports/git-operation';
import { GitPushOutcome } from '@application/ports/git-capabilities';
import { Page } from '@core/git/domain/page';
import type { RepoContext } from '@core/git/domain/repo-context';
import { RepoKind } from '@core/git/domain/repo-context';
import { CommitMode } from '@protocol/changes/types';
import type { ChangesExtensionToWebviewMessage } from '@protocol/changes/messages';
import { RuntimeGitRepository } from '@extension/git/runtime-git-repository';
import { RuntimeWorktree } from '@extension/git/runtime-worktree';
import { ChangesMessageRouter } from '@extension/messaging/changes-message-router';
import { RepositoryRegistry } from '@extension/repositories/repository-registry';
import { createRepoContext, createSubmoduleRepoContext } from '@extension/repositories/repo-context-factory';
import { resetMockVscode, setQuickPickValue, setWarningChoice, window } from '@tests/mocks/vscode';

describe('Changes request repository scope', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        resetMockVscode();
    });

    it('keeps discard confirmation bound to its original repository', async () => {
        const fixture = setup();
        const confirmation = deferred<string | undefined>();
        vi.spyOn(window, 'showWarningMessage').mockImplementation(() => confirmation.promise);

        const request = fixture.router.handle({ type: 'changes/discardFile', filePath: 'file.txt' });
        fixture.repositories.currentContext = fixture.second;
        confirmation.resolve('Discard');
        await request;

        expect(fixture.mutations.map(({ context }) => context.cwd)).toEqual([fixture.first.cwd]);
    });

    it('keeps every file in a discard batch bound to the same repository', async () => {
        const fixture = setup();
        setWarningChoice('Discard');
        fixture.afterMutation = () => { fixture.repositories.currentContext = fixture.second; };

        await fixture.router.handle({ type: 'changes/discardFiles', filePaths: ['one.txt', 'two.txt'] });

        expect(fixture.mutations.map(({ context }) => context.cwd)).toEqual([fixture.first.cwd, fixture.first.cwd]);
    });

    it.each([CommitMode.CommitPush, CommitMode.CommitSync])('keeps all steps of %s in the repository where the commit started', async (mode) => {
        const fixture = setup();
        setQuickPickValue('Pull (--rebase)');
        fixture.afterMutation = () => { fixture.repositories.currentContext = fixture.second; };

        await fixture.router.handle({ type: 'changes/commit', message: 'Commit in first repository', mode });

        expect(fixture.mutations.map(({ operation }) => operation)).toEqual(mode === CommitMode.CommitPush ? ['commit', 'push'] : ['commit', 'pull', 'push']);
        expect(fixture.mutations.every(({ context }) => context.cwd === fixture.first.cwd)).toBe(true);
    });

    it('keeps a submodule action in its original parent after asynchronous path validation', async () => {
        const fixture = setup();
        fixture.router.setKnownSubmodulePaths(['modules/lib']);

        const request = fixture.router.handle({ type: 'changes/submoduleStageFile', submodulePath: 'modules/lib', filePath: 'file.txt' });
        fixture.repositories.currentContext = fixture.second;
        await request;

        expect(fixture.mutations.map(({ context }) => context.cwd)).toEqual([path.resolve(fixture.first.cwd, 'modules/lib')]);
    });

    it('captures native toolbar targets before yielding to asynchronous command handling', async () => {
        const fixture = setup();
        setQuickPickValue('Pull (--rebase)');

        const request = fixture.router.handleToolbarCommand('pull');
        fixture.repositories.currentContext = fixture.second;
        await request;

        expect(fixture.mutations.map(({ context }) => context.cwd)).toEqual([fixture.first.cwd]);
    });

    it('does not send an old toolbar completion status into the newly selected repository', async () => {
        const fixture = setup();
        setQuickPickValue('Pull (--rebase)');
        fixture.afterMutation = () => { fixture.repositories.currentContext = fixture.second; };

        await fixture.router.handleToolbarCommand('pull');

        expect(fixture.messages.filter((message) => message.type === 'changes/operationStatus')).toHaveLength(1);
    });

    it('does not fall back to another repository when the original target closes during a confirmation', async () => {
        const fixture = setup();
        const confirmation = deferred<string | undefined>();
        vi.spyOn(window, 'showWarningMessage').mockImplementation(() => confirmation.promise);
        const request = fixture.router.handle({ type: 'changes/discardFile', filePath: 'file.txt' });
        fixture.registry.unregisterRepositoryTree(fixture.first.id);
        fixture.repositories.currentContext = fixture.second;
        confirmation.resolve('Discard');
        await request;

        expect(fixture.mutations).toEqual([]);
        expect(fixture.messages).toEqual([]);
    });

    it('does not attach a request started without a repository to a newly selected one', async () => {
        const fixture = setup();
        fixture.repositories.currentContext = undefined;
        const request = fixture.router.handle({ type: 'changes/discardFile', filePath: 'file.txt' });
        fixture.repositories.currentContext = fixture.second;
        await request;

        expect(fixture.mutations).toEqual([]);
        expect(fixture.messages).toEqual([]);
    });

    it('discards late submodule details after navigating to a repository with the same relative submodule path', async () => {
        const fixture = setup();
        fixture.router.setKnownSubmodulePaths(['modules/lib']);
        const worktree = fixture.registry.worktrees(fixture.firstChild.id)[0]!;
        const status = deferred<Awaited<ReturnType<typeof worktree.getStatus>>>();
        vi.spyOn(worktree, 'getStatus').mockReturnValue(status.promise);
        const read = fixture.router.handle({ type: 'changes/getSubmoduleStatus', path: 'modules/lib', requestId: 'old-status' });
        await vi.waitFor(() => expect(worktree.getStatus).toHaveBeenCalled());
        fixture.repositories.currentContext = fixture.second;
        status.resolve({ staged: [], unstaged: [], conflicts: [], conflictState: 'none' });
        await read;

        expect(fixture.messages).toEqual([]);
    });
});

function setup() {
    const first = createRepoContext('/repo-one');
    const second = createRepoContext('/repo-two');
    const firstChild = createSubmoduleRepoContext(path.resolve(first.cwd, 'modules/lib'), first.id);
    const secondChild = createSubmoduleRepoContext(path.resolve(second.cwd, 'modules/lib'), second.id);
    const repositories: { currentContext: RepoContext | undefined; contexts: readonly RepoContext[] } = {
        currentContext: first, contexts: [first, second, firstChild, secondChild],
    };
    const mutations: { operation: SemanticGitOperation; context: GitExecutionContext }[] = [];
    const state = { afterMutation: () => {} };
    const runtime: GitRuntime = {
        supports: () => true,
        async execute<TInput, TResult>(operation: SemanticGitOperation, context: GitExecutionContext, _input: TInput): Promise<TResult> {
            let result: unknown;
            switch (operation) {
                case 'getStatus': result = { staged: [], unstaged: [], conflicts: [], conflictState: 'none' }; break;
                case 'listStashes': result = new Page([], false); break;
                case 'getSquashMergeMessage': result = undefined; break;
                case 'listBranches': result = [{ name: 'main', isCurrent: true, isRemote: false, upstream: 'upstream/main', ahead: 1, behind: 0 }]; break;
                case 'discard': case 'stage': case 'commit': case 'push': case 'pull':
                    mutations.push({ operation, context });
                    state.afterMutation();
                    result = operation === 'push' ? GitPushOutcome.Completed : undefined;
                    break;
                default: throw new Error(`Unexpected operation ${operation}`);
            }
            return result as TResult; // The fixture returns the result defined by each semantic operation.
        },
    };
    const registry = new RepositoryRegistry();
    for (const context of repositories.contexts) {
        const kind = context.kind === RepoKind.Submodule ? 'submodule' : 'main';
        registry.registerRepository(new RuntimeGitRepository({ repoId: context.id, cwd: context.cwd, gitDir: `${context.cwd}/.git`, kind, label: context.label, parentRepositoryId: context.parentId }, runtime));
        registry.registerWorktree(new RuntimeWorktree({ repoId: context.id, worktreeId: context.id, path: context.cwd, gitDir: `${context.cwd}/.git`, repositoryKind: kind, isMain: true, head: 'abc123', branch: 'main', dirty: false }, runtime));
    }
    const messages: ChangesExtensionToWebviewMessage[] = [];
    const router = new ChangesMessageRouter(repositories, (message) => { messages.push(message); }, async () => {}, async () => {}, undefined, registry);
    return Object.assign(state, { first, second, firstChild, repositories, mutations, messages, registry, router });
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
    let resolvePromise: (value: T) => void = () => {};
    const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
    return { promise, resolve: resolvePromise };
}
