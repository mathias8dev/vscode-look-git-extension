import { CommitResultStatus } from '@protocol/changes/commit-result-status';
import { describe, expect, it } from 'vitest';
import { createInitialChangesState, getChangeCount, reduceChangesState, ChangesViewMode, ChangesSortMode, ChangeSelectionMode, submoduleStashKey } from '@webview/features/changes/changes-state';
import { ChangeSectionId } from '@webview/features/changes/change-tree';
import { ConflictState, RepositoryState, type StatusEntry } from '@protocol/changes/types';
import type { StatusDataPush } from '@protocol/changes/messages';
import { OperationStatus } from '@protocol/shared/operation';
import { SubmoduleStatus, type RepositorySummary } from '@protocol/shared/repo';

describe('changesState', () => {
    it('starts in list loading mode', () => {
        expect(createInitialChangesState()).toEqual(expect.objectContaining({
            viewMode: ChangesViewMode.List,
            sortMode: ChangesSortMode.Path,
            pathFilter: '',
            loading: true,
            error: undefined,
        }));
    });

    it('starts with persisted preferences when provided', () => {
        expect(createInitialChangesState({
            viewMode: ChangesViewMode.List,
            sortMode: ChangesSortMode.Status,
            pathFilter: 'src',
            collapsedSectionIds: [ChangeSectionId.Staged],
            commitMessageHistory: ['feat: one'],
        })).toEqual(expect.objectContaining({
            viewMode: ChangesViewMode.List,
            sortMode: ChangesSortMode.Status,
            pathFilter: 'src',
            collapsedSectionIds: [ChangeSectionId.Staged],
            commitMessageHistory: ['feat: one'],
        }));
    });

    it('stores status data from extension messages', () => {
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/statusData',
                data: {
                    staged: [{ indexStatus: 'M', workTreeStatus: ' ', filePath: 'src/app.ts' }],
                    unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'README.md' }],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [],
                    submodules: [],
                },
            },
        });

        expect(state.loading).toBe(false);
        expect(getChangeCount(state.status)).toBe(2);
        expect(state.stashFilesByIndex).toEqual({});
        expect(state.expandedStashIndexes).toEqual([]);
    });

    it('keeps expanded stashes across matching status refreshes', () => {
        const initialStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                stashes: [
                    { index: 0, message: 'On main: work' },
                    { index: 1, message: 'On main: old work' },
                ],
            }),
        });
        const expandedFirst = reduceChangesState(initialStatus, { type: 'toggleStash', index: 0 });
        const expandedSecond = reduceChangesState(expandedFirst, { type: 'toggleStash', index: 1 });
        const withFiles = reduceChangesState(expandedSecond, {
            type: 'message',
            message: {
                type: 'changes/stashFiles',
                requestId: 'stash-0',
                index: 0,
                files: [{ status: 'M', filePath: 'src/app.ts' }],
            },
        });

        const refreshed = reduceChangesState(withFiles, {
            type: 'message',
            message: statusDataMessage({
                stashes: [{ index: 0, message: 'On main: work' }],
            }),
        });

        expect(refreshed.expandedStashIndexes).toEqual([0]);
        expect(refreshed.stashFilesByIndex[0]).toEqual([{ status: 'M', filePath: 'src/app.ts' }]);
    });

    it('drops expanded stashes when their index now refers to another stash', () => {
        const initialStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                stashes: [{ index: 0, message: 'On main: work' }],
            }),
        });
        const expanded = reduceChangesState(initialStatus, { type: 'toggleStash', index: 0 });
        const withFiles = reduceChangesState(expanded, {
            type: 'message',
            message: {
                type: 'changes/stashFiles',
                requestId: 'stash-0',
                index: 0,
                files: [{ status: 'M', filePath: 'src/app.ts' }],
            },
        });

        const refreshed = reduceChangesState(withFiles, {
            type: 'message',
            message: statusDataMessage({
                stashes: [{ index: 0, message: 'On main: different work' }],
            }),
        });

        expect(refreshed.expandedStashIndexes).toEqual([]);
        expect(refreshed.stashFilesByIndex).toEqual({});
    });

    it('stores protocol errors from extension messages', () => {
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/error',
                message: 'Failed',
                error: { code: 'refreshFailed', message: 'Failed', recoverable: true },
            },
        });

        expect(state.loading).toBe(false);
        expect(state.error).toEqual(expect.objectContaining({ code: 'refreshFailed' }));
    });

    it('stores repository navigator resources from extension messages', () => {
        const repositories = [repositorySummary('repo-a')];
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'repo/repositoriesChanged',
                repositories: { status: 'ready', data: repositories },
                activeContextId: { status: 'ready', data: 'repo-a' },
            },
        });

        expect(state.repositorySummaries).toEqual({ status: 'ready', data: repositories });
        expect(state.activeRepositoryContextId).toEqual({ status: 'ready', data: 'repo-a' });
    });

    it('clears repository data on context changes while preserving navigator resources and preferences', () => {
        const repositories = [repositorySummary('repo-a'), repositorySummary('repo-b')];
        const withNavigator = reduceChangesState(createInitialChangesState({
            viewMode: ChangesViewMode.Tree,
            sortMode: ChangesSortMode.Status,
            pathFilter: 'src',
            collapsedSectionIds: [ChangeSectionId.Unstaged],
            commitMessageHistory: ['feat: previous'],
        }), {
            type: 'message',
            message: {
                type: 'repo/repositoriesChanged',
                repositories: { status: 'ready', data: repositories },
                activeContextId: { status: 'ready', data: 'repo-a' },
            },
        });
        const withStatus = reduceChangesState(withNavigator, {
            type: 'message',
            message: statusDataMessage({
                staged: [{ indexStatus: 'M', workTreeStatus: ' ', filePath: 'src/app.ts' }],
                unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'README.md' }],
            }),
        });
        const selected = reduceChangesState(withStatus, {
            type: 'selectChange',
            selection: {
                itemId: 'src/app.ts',
                visibleItemIds: ['src/app.ts'],
                mode: ChangeSelectionMode.Replace,
            },
        });

        const reset = reduceChangesState(selected, {
            type: 'message',
            message: {
                type: 'repo/contextChanged',
                context: { id: 'repo-b', cwd: '/work/repo-b', kind: 'main', label: 'repo-b' },
            },
        });

        expect(reset.repositorySummaries).toEqual({ status: 'ready', data: repositories });
        expect(reset.activeRepositoryContextId).toEqual({ status: 'ready', data: 'repo-b' });
        expect(reset.status).toEqual(createStatusData());
        expect(reset.selectedItemIds).toEqual([]);
        expect(reset.loading).toBe(true);
        expect(reset.viewMode).toBe(ChangesViewMode.Tree);
        expect(reset.sortMode).toBe(ChangesSortMode.Status);
        expect(reset.pathFilter).toBe('src');
        expect(reset.collapsedSectionIds).toEqual([ChangeSectionId.Unstaged]);
        expect(reset.commitMessageHistory).toEqual(['feat: previous']);
    });

    it('optimistically opens and closes repository navigation detail', () => {
        const repositories = [repositorySummary('repo-a'), repositorySummary('repo-b')];
        const withNavigator = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'repo/repositoriesChanged',
                repositories: { status: 'ready', data: repositories },
                activeContextId: { status: 'ready', data: undefined },
            },
        });
        const withStatus = reduceChangesState(withNavigator, {
            type: 'message',
            message: statusDataMessage({
                unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'README.md' }],
            }),
        });

        const selected = reduceChangesState(withStatus, { type: 'navigateRepository', contextId: 'repo-b' });
        const back = reduceChangesState(selected, { type: 'navigateRepository' });

        expect(selected.activeRepositoryContextId).toEqual({ status: 'ready', data: 'repo-b' });
        expect(selected.status).toEqual(createStatusData());
        expect(selected.loading).toBe(true);
        expect(back.activeRepositoryContextId).toEqual({ status: 'ready', data: undefined });
    });

    it('clears stale changes when repository navigation starts in another webview', () => {
        const loaded = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                unstaged: [{ indexStatus: ' ', workTreeStatus: '?', filePath: '.worktrees/child' }],
            }),
        });

        const navigating = reduceChangesState(loaded, {
            type: 'message',
            message: {
                type: 'repo/navigationStarted',
                context: { id: 'repo-b', cwd: '/work/repo-b', kind: 'main', label: 'repo-b' },
            },
        });

        expect(navigating.status).toEqual(createStatusData());
        expect(navigating.loading).toBe(true);
        expect(navigating.activeRepositoryContextId).toEqual({ status: 'ready', data: 'repo-b' });
    });

    it('keeps protocol errors visible across status refreshes', () => {
        const failed = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/error',
                message: 'Stash pop failed',
                error: { code: 'gitOperationFailed', message: 'Stash pop failed', recoverable: true },
            },
        });
        const refreshed = reduceChangesState(failed, {
            type: 'message',
            message: statusDataMessage({ repositoryState: RepositoryState.Available }),
        });

        expect(refreshed.loading).toBe(false);
        expect(refreshed.error?.message).toBe('Stash pop failed');
    });

    it('clears repository errors when status reports that the repository is missing', () => {
        const failed = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/error',
                message: 'Not a git repository',
                error: { code: 'refreshFailed', message: 'Not a git repository', recoverable: true },
            },
        });

        const unavailable = reduceChangesState(failed, {
            type: 'message',
            message: statusDataMessage({ repositoryState: RepositoryState.Missing }),
        });

        expect(unavailable.status.repositoryState).toBe(RepositoryState.Missing);
        expect(unavailable.error).toBeUndefined();
    });

    it('stores commit feedback from commit result messages', () => {
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: { type: 'changes/commitResult', status: CommitResultStatus.Success },
        });

        expect(state.commitFeedback).toEqual({ status: CommitResultStatus.Success, message: undefined });
    });

    it('clears commit feedback locally', () => {
        const withFeedback = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: { type: 'changes/commitResult', status: CommitResultStatus.Success },
        });
        const cleared = reduceChangesState(withFeedback, { type: 'clearCommitFeedback' });

        expect(cleared.commitFeedback).toBeUndefined();
    });

    it('clears submodule commit feedback locally', () => {
        const withFeedback = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/submoduleCommitResult',
                path: 'modules/lib',
                status: CommitResultStatus.Success,
            },
        });
        const cleared = reduceChangesState(withFeedback, {
            type: 'clearSubmoduleCommitFeedback',
            path: 'modules/lib',
        });

        expect(cleared.submoduleCommitFeedbackByPath).toEqual({});
    });

    it('tracks generated commit message requests and responses', () => {
        const requested = reduceChangesState(createInitialChangesState(), {
            type: 'requestCommitMessageGeneration',
            requestId: 'generate-1',
        });
        const ignored = reduceChangesState(requested, {
            type: 'message',
            message: {
                type: 'changes/generatedCommitMessage',
                requestId: 'old-generate',
                message: 'fix: ignore stale suggestion',
            },
        });
        const received = reduceChangesState(ignored, {
            type: 'message',
            message: {
                type: 'changes/generatedCommitMessage',
                requestId: 'generate-1',
                message: 'feat(changes): generate commit messages',
            },
        });

        expect(requested.commitMessageGenerationRequestId).toBe('generate-1');
        expect(ignored.generatedCommitMessage).toBeUndefined();
        expect(received.commitMessageGenerationRequestId).toBeUndefined();
        expect(received.generatedCommitMessage).toEqual({
            requestId: 'generate-1',
            message: 'feat(changes): generate commit messages',
        });
    });

    it('applies commit message presets without a generation request', () => {
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/commitMessagePreset',
                presetId: 'squash-merge-1',
                message: 'Squashed commit of the following:',
            },
        });

        expect(state.commitMessageGenerationRequestId).toBeUndefined();
        expect(state.commitMessageGenerationError).toBeUndefined();
        expect(state.generatedCommitMessage).toEqual({
            requestId: 'squash-merge-1',
            message: 'Squashed commit of the following:',
        });
    });

    it('keeps language model generation errors near the commit composer', () => {
        const requested = reduceChangesState(createInitialChangesState(), {
            type: 'requestCommitMessageGeneration',
            requestId: 'generate-1',
        });
        const failed = reduceChangesState(requested, {
            type: 'message',
            message: {
                type: 'changes/error',
                requestId: 'generate-1',
                message: 'No language model available',
                error: {
                    code: 'languageModelFailed',
                    message: 'No language model available',
                    recoverable: true,
                },
            },
        });

        expect(failed.commitMessageGenerationRequestId).toBeUndefined();
        expect(failed.commitMessageGenerationError).toEqual(expect.objectContaining({
            message: 'No language model available',
        }));
    });

    it('tracks generated commit message requests per submodule', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
            }),
        });
        const requested = reduceChangesState(withStatus, {
            type: 'requestSubmoduleCommitMessageGeneration',
            path: 'modules/lib',
            requestId: 'sub-generate-1',
        });
        const received = reduceChangesState(requested, {
            type: 'message',
            message: {
                type: 'changes/submoduleGeneratedCommitMessage',
                requestId: 'sub-generate-1',
                path: 'modules/lib',
                message: 'fix(lib): update module',
            },
        });

        expect(requested.submoduleCommitMessageGenerationRequestIdByPath).toEqual({
            'modules/lib': 'sub-generate-1',
        });
        expect(received.submoduleCommitMessageGenerationRequestIdByPath).toEqual({});
        expect(received.generatedSubmoduleCommitMessageByPath['modules/lib']).toEqual({
            requestId: 'sub-generate-1',
            message: 'fix(lib): update module',
        });
    });

    it('applies submodule commit message presets without a generation request', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
            }),
        });
        const state = reduceChangesState(withStatus, {
            type: 'message',
            message: {
                type: 'changes/submoduleCommitMessagePreset',
                path: 'modules/lib',
                presetId: 'submodule-squash-merge-1',
                message: 'Squashed commit of the following:',
            },
        });

        expect(state.submoduleCommitMessageGenerationRequestIdByPath).toEqual({});
        expect(state.submoduleCommitMessageGenerationErrorByPath).toEqual({});
        expect(state.generatedSubmoduleCommitMessageByPath['modules/lib']).toEqual({
            requestId: 'submodule-squash-merge-1',
            message: 'Squashed commit of the following:',
        });
    });

    it('stores language model errors per submodule and prunes removed submodule suggestions', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
            }),
        });
        const requested = reduceChangesState(withStatus, {
            type: 'requestSubmoduleCommitMessageGeneration',
            path: 'modules/lib',
            requestId: 'sub-generate-1',
        });
        const failed = reduceChangesState(requested, {
            type: 'message',
            message: {
                type: 'changes/error',
                requestId: 'sub-generate-1',
                message: 'No language model available',
                error: {
                    code: 'languageModelFailed',
                    message: 'No language model available',
                    recoverable: true,
                },
            },
        });
        const removed = reduceChangesState(failed, {
            type: 'message',
            message: statusDataMessage({ submodules: [] }),
        });

        expect(failed.submoduleCommitMessageGenerationRequestIdByPath).toEqual({});
        expect(failed.submoduleCommitMessageGenerationErrorByPath['modules/lib']).toEqual(expect.objectContaining({
            message: 'No language model available',
        }));
        expect(removed.submoduleCommitMessageGenerationErrorByPath).toEqual({});
    });

    it('remembers commit messages locally', () => {
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'rememberCommitMessage',
            message: 'feat: add changes',
        });

        expect(state.commitMessageHistory).toEqual(['feat: add changes']);
    });

    it('switches view modes locally', () => {
        const state = reduceChangesState(createInitialChangesState(), { type: 'setViewMode', viewMode: ChangesViewMode.List });
        expect(state.viewMode).toBe(ChangesViewMode.List);
    });

    it('stores path filter and sort mode locally', () => {
        const filtered = reduceChangesState(createInitialChangesState(), { type: 'setPathFilter', pathFilter: 'src' });
        const sorted = reduceChangesState(filtered, { type: 'setSortMode', sortMode: ChangesSortMode.Status });
        expect(sorted.pathFilter).toBe('src');
        expect(sorted.sortMode).toBe(ChangesSortMode.Status);
    });

    it('applies extension sort mode from extension messages', () => {
        const state = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: { type: 'changes/applySortMode', sortMode: 'extension' },
        });

        expect(state.sortMode).toBe(ChangesSortMode.Extension);
    });

    it('toggles collapsed sections locally', () => {
        const collapsed = reduceChangesState(createInitialChangesState(), { type: 'toggleSection', sectionId: ChangeSectionId.Unstaged });
        const expanded = reduceChangesState(collapsed, { type: 'toggleSection', sectionId: ChangeSectionId.Unstaged });
        expect(collapsed.collapsedSectionIds).toEqual([ChangeSectionId.Unstaged]);
        expect(expanded.collapsedSectionIds).toEqual([]);
    });

    it('supports replace, toggle, and range file selection', () => {
        const visibleItemIds = ['a', 'b', 'c', 'd'];
        const selectedA = reduceChangesState(createInitialChangesState(), {
            type: 'selectChange',
            selection: { itemId: 'a', visibleItemIds, mode: ChangeSelectionMode.Replace },
        });
        const selectedAC = reduceChangesState(selectedA, {
            type: 'selectChange',
            selection: { itemId: 'c', visibleItemIds, mode: ChangeSelectionMode.Toggle },
        });
        const selectedRange = reduceChangesState(selectedAC, {
            type: 'selectChange',
            selection: { itemId: 'd', visibleItemIds, mode: ChangeSelectionMode.Range },
        });

        expect(selectedA.selectedItemIds).toEqual(['a']);
        expect(selectedAC.selectedItemIds).toEqual(['a', 'c']);
        expect(selectedRange.selectedItemIds).toEqual(['c', 'd']);
    });

    it('clears selection when requested', () => {
        const selected = reduceChangesState(createInitialChangesState(), {
            type: 'selectChange',
            selection: { itemId: 'a', visibleItemIds: ['a'], mode: ChangeSelectionMode.Replace },
        });
        const cleared = reduceChangesState(selected, { type: 'clearSelection' });
        expect(cleared.selectedItemIds).toEqual([]);
        expect(cleared.selectionAnchorId).toBeUndefined();
    });

    it('keeps selected changes across status refreshes while the item still exists', () => {
        const itemId = `${ChangeSectionId.Unstaged}:README.md:`;
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'README.md' }],
            }),
        });
        const selected = reduceChangesState(withStatus, {
            type: 'selectChange',
            selection: { itemId, visibleItemIds: [itemId], mode: ChangeSelectionMode.Replace },
        });

        const refreshed = reduceChangesState(selected, {
            type: 'message',
            message: statusDataMessage({
                unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'README.md' }],
            }),
        });

        expect(refreshed.selectedItemIds).toEqual([itemId]);
        expect(refreshed.selectionAnchorId).toBe(itemId);
    });

    it('drops selected changes across status refreshes when the item disappeared', () => {
        const itemId = `${ChangeSectionId.Unstaged}:README.md:`;
        const selected = reduceChangesState(createInitialChangesState(), {
            type: 'selectChange',
            selection: { itemId, visibleItemIds: [itemId], mode: ChangeSelectionMode.Replace },
        });

        const refreshed = reduceChangesState(selected, {
            type: 'message',
            message: statusDataMessage({
                unstaged: [{ indexStatus: ' ', workTreeStatus: 'M', filePath: 'src/app.ts' }],
            }),
        });

        expect(refreshed.selectedItemIds).toEqual([]);
        expect(refreshed.selectionAnchorId).toBeUndefined();
    });

    it('toggles expanded stashes locally', () => {
        const expanded = reduceChangesState(createInitialChangesState(), { type: 'toggleStash', index: 1 });
        const collapsed = reduceChangesState(expanded, { type: 'toggleStash', index: 1 });

        expect(expanded.expandedStashIndexes).toEqual([1]);
        expect(collapsed.expandedStashIndexes).toEqual([]);
    });

    it('stores stash files by stash index', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                stashes: [{ index: 0, message: 'On main: work' }],
            }),
        });
        const state = reduceChangesState(withStatus, {
            type: 'message',
            message: {
                type: 'changes/stashFiles',
                requestId: 'changes:stash-files:0',
                index: 0,
                files: [{ status: 'M', filePath: 'src/app.ts' }],
            },
        });

        expect(state.loading).toBe(false);
        expect(state.stashFilesByIndex[0]).toEqual([{ status: 'M', filePath: 'src/app.ts' }]);
    });

    it('keeps expanded submodules mounted across parent status refreshes and marks details stale', () => {
        const initialStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/statusData',
                data: {
                    staged: [],
                    unstaged: [],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [],
                    submodules: [
                        { path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty },
                        { path: 'modules/old', name: 'old', status: SubmoduleStatus.Dirty },
                    ],
                },
            },
        });
        const expandedLib = reduceChangesState(initialStatus, { type: 'toggleSubmodule', path: 'modules/lib' });
        const expandedOld = reduceChangesState(expandedLib, { type: 'toggleSubmodule', path: 'modules/old' });
        const withDetails = reduceChangesState(expandedOld, {
            type: 'message',
            message: {
                type: 'changes/submoduleStatusData',
                requestId: 'sub-1',
                path: 'modules/lib',
                data: {
                    staged: [{ indexStatus: 'A', workTreeStatus: ' ', filePath: 'src/new.ts' }],
                    unstaged: [],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [{ index: 0, message: 'On main: work' }],
                },
            },
        });
        const withExpandedStash = reduceChangesState(withDetails, {
            type: 'toggleSubmoduleStash',
            key: submoduleStashKey('modules/lib', 0),
        });
        const withStashFiles = reduceChangesState(withExpandedStash, {
            type: 'message',
            message: {
                type: 'changes/submoduleStashFiles',
                requestId: 'stash-1',
                path: 'modules/lib',
                index: 0,
                files: [{ status: 'M', filePath: 'src/stashed.ts' }],
            },
        });

        const refreshed = reduceChangesState(withStashFiles, {
            type: 'message',
            message: {
                type: 'changes/statusData',
                data: {
                    staged: [],
                    unstaged: [],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [],
                    submodules: [
                        { path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty },
                    ],
                },
            },
        });

        expect(refreshed.expandedSubmodulePaths).toEqual(['modules/lib']);
        expect(refreshed.submoduleStatusByPath['modules/lib']).toEqual(withDetails.submoduleStatusByPath['modules/lib']);
        expect(refreshed.staleSubmoduleStatusPaths).toEqual(['modules/lib']);
        expect(refreshed.expandedSubmoduleStashKeys).toEqual([submoduleStashKey('modules/lib', 0)]);
        expect(refreshed.submoduleStashFilesByKey[submoduleStashKey('modules/lib', 0)]).toEqual([{ status: 'M', filePath: 'src/stashed.ts' }]);
    });

    it('clears stale submodule status after fresh details arrive and prunes changed stashes', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
            }),
        });
        const expanded = reduceChangesState(withStatus, { type: 'toggleSubmodule', path: 'modules/lib' });
        const withDetails = reduceChangesState(expanded, {
            type: 'message',
            message: {
                type: 'changes/submoduleStatusData',
                requestId: 'sub-1',
                path: 'modules/lib',
                data: {
                    staged: [],
                    unstaged: [],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [{ index: 0, message: 'On main: work' }],
                },
            },
        });
        const withExpandedStash = reduceChangesState(withDetails, {
            type: 'toggleSubmoduleStash',
            key: submoduleStashKey('modules/lib', 0),
        });
        const withStashFiles = reduceChangesState(withExpandedStash, {
            type: 'message',
            message: {
                type: 'changes/submoduleStashFiles',
                requestId: 'stash-1',
                path: 'modules/lib',
                index: 0,
                files: [{ status: 'M', filePath: 'src/stashed.ts' }],
            },
        });
        const parentRefresh = reduceChangesState(withStashFiles, {
            type: 'message',
            message: statusDataMessage({
                submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
            }),
        });

        const requested = reduceChangesState(parentRefresh, { type: 'requestSubmoduleStatus', path: 'modules/lib' });
        const freshDetails = reduceChangesState(requested, {
            type: 'message',
            message: {
                type: 'changes/submoduleStatusData',
                requestId: 'sub-2',
                path: 'modules/lib',
                data: {
                    staged: [],
                    unstaged: [],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [{ index: 0, message: 'On main: different work' }],
                },
            },
        });

        expect(freshDetails.staleSubmoduleStatusPaths).toEqual([]);
        expect(freshDetails.expandedSubmoduleStashKeys).toEqual([]);
        expect(freshDetails.submoduleStashFilesByKey).toEqual({});
    });

    it.each(['changes/submoduleStatusesInvalidated', 'changes/statusData'] as const)('invalidates cached details of collapsed submodules on %s', (type) => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({ submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }] }),
        });
        const withDetails = reduceChangesState(withStatus, {
            type: 'message',
            message: {
                type: 'changes/submoduleStatusData', requestId: 'sub-1', path: 'modules/lib',
                data: { staged: [], unstaged: [], conflicts: [], conflictState: ConflictState.None, stashes: [] },
            },
        });

        const invalidated = reduceChangesState(withDetails, {
            type: 'message',
            message: type === 'changes/statusData' ? { type, data: withDetails.status } : { type },
        });
        const expanded = reduceChangesState(invalidated, { type: 'toggleSubmodule', path: 'modules/lib' });

        expect(invalidated.expandedSubmodulePaths).toEqual([]);
        expect(invalidated.staleSubmoduleStatusPaths).toEqual(['modules/lib']);
        expect(invalidated.submoduleStatusByPath['modules/lib']).toBe(withDetails.submoduleStatusByPath['modules/lib']);
        expect(expanded.expandedSubmodulePaths).toEqual(['modules/lib']);
        expect(expanded.staleSubmoduleStatusPaths).toEqual(['modules/lib']);
    });

    it('tracks pending submodule status requests and clears them on response or error', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
            }),
        });
        const loading = reduceChangesState(withStatus, { type: 'requestSubmoduleStatus', path: 'modules/lib' });
        const freshDetails = reduceChangesState(loading, {
            type: 'message',
            message: {
                type: 'changes/submoduleStatusData',
                requestId: 'changes:submodule-status:modules/lib',
                path: 'modules/lib',
                data: { staged: [], unstaged: [], conflicts: [], conflictState: ConflictState.None, stashes: [] },
            },
        });
        const loadingAgain = reduceChangesState(freshDetails, { type: 'requestSubmoduleStatus', path: 'modules/lib' });
        const failed = reduceChangesState(loadingAgain, {
            type: 'message',
            message: {
                type: 'changes/error',
                requestId: 'changes:submodule-status:modules/lib',
                message: 'status failed',
                error: { code: 'gitOperationFailed', message: 'status failed', recoverable: true },
            },
        });

        expect(loading.loadingSubmoduleStatusPaths).toEqual(['modules/lib']);
        expect(freshDetails.loadingSubmoduleStatusPaths).toEqual([]);
        expect(loadingAgain.loadingSubmoduleStatusPaths).toEqual(['modules/lib']);
        expect(failed.loadingSubmoduleStatusPaths).toEqual([]);
    });

    it.each(['changes/submoduleStatusesInvalidated', 'changes/statusData'] as const)('keeps an invalidation received during a pending detail request on %s', (type) => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({ submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }] }),
        });
        const expanded = reduceChangesState(withStatus, { type: 'toggleSubmodule', path: 'modules/lib' });
        const requested = reduceChangesState(expanded, { type: 'requestSubmoduleStatus', path: 'modules/lib' });
        const invalidated = reduceChangesState(requested, {
            type: 'message', message: type === 'changes/statusData' ? { type, data: requested.status } : { type },
        });
        const response = {
            type: 'changes/submoduleStatusData', requestId: 'changes:submodule-status:modules/lib', path: 'modules/lib',
            data: { staged: [], unstaged: [], conflicts: [], conflictState: ConflictState.None, stashes: [] },
        } as const;
        const lateResponse = reduceChangesState(invalidated, { type: 'message', message: response });

        expect(lateResponse.loadingSubmoduleStatusPaths).toEqual([]);
        expect(lateResponse.staleSubmoduleStatusPaths).toEqual(['modules/lib']);

        const retried = reduceChangesState(lateResponse, { type: 'requestSubmoduleStatus', path: 'modules/lib' });
        const freshResponse = reduceChangesState(retried, { type: 'message', message: response });
        expect(freshResponse.staleSubmoduleStatusPaths).toEqual([]);
    });

    it('ignores late submodule detail responses for unknown submodules and stale stashes', () => {
        const withStatus = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: {
                type: 'changes/statusData',
                data: {
                    staged: [],
                    unstaged: [],
                    conflicts: [],
                    conflictState: ConflictState.None,
                    stashes: [],
                    submodules: [{ path: 'modules/lib', name: 'lib', status: SubmoduleStatus.Dirty }],
                },
            },
        });
        const unknownStatus = reduceChangesState(withStatus, {
            type: 'message',
            message: {
                type: 'changes/submoduleStatusData',
                requestId: 'sub-old',
                path: 'modules/removed',
                data: { staged: [], unstaged: [], conflicts: [], conflictState: ConflictState.None, stashes: [] },
            },
        });
        const staleFiles = reduceChangesState(unknownStatus, {
            type: 'message',
            message: {
                type: 'changes/submoduleStashFiles',
                requestId: 'stash-old',
                path: 'modules/lib',
                index: 0,
                files: [{ status: 'M', filePath: 'old.ts' }],
            },
        });

        expect(unknownStatus.submoduleStatusByPath).toEqual({});
        expect(staleFiles.submoduleStashFilesByKey).toEqual({});
    });

    it('tracks operation status and ignores stale completed operations', () => {
        const running = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: { type: 'changes/operationStatus', operationId: 'op-1', status: OperationStatus.Running, command: 'pull' },
        });
        const staleSuccess = reduceChangesState(running, {
            type: 'message',
            message: { type: 'changes/operationStatus', operationId: 'op-0', status: OperationStatus.Success, command: 'fetch' },
        });
        const staleDelegated = reduceChangesState(running, {
            type: 'message',
            message: { type: 'changes/operationStatus', operationId: 'op-0', status: OperationStatus.Delegated, command: 'push' },
        });
        const delegated = reduceChangesState(running, {
            type: 'message',
            message: { type: 'changes/operationStatus', operationId: 'op-1', status: OperationStatus.Delegated, command: 'push' },
        });
        const success = reduceChangesState(running, {
            type: 'message',
            message: { type: 'changes/operationStatus', operationId: 'op-1', status: OperationStatus.Success, command: 'pull' },
        });
        const cleared = reduceChangesState(success, { type: 'clearOperationStatus', operationId: 'op-1' });

        expect(running.operationStatus?.status).toBe(OperationStatus.Running);
        expect(staleSuccess.operationStatus?.operationId).toBe('op-1');
        expect(staleDelegated.operationStatus?.operationId).toBe('op-1');
        expect(delegated.operationStatus).toBeUndefined();
        expect(success.operationStatus?.status).toBe(OperationStatus.Success);
        expect(cleared.operationStatus).toBeUndefined();
    });

    it('clears conflicts-only mode after conflicts disappear', () => {
        const withConflicts = reduceChangesState(createInitialChangesState(), {
            type: 'message',
            message: statusDataMessage({
                conflicts: [{ indexStatus: 'U', workTreeStatus: 'U', filePath: 'conflict.txt' }],
                conflictState: ConflictState.Merge,
            }),
        });
        const conflictsOnly = reduceChangesState(withConflicts, { type: 'setShowConflictsOnly', showConflictsOnly: true });
        const resolved = reduceChangesState(conflictsOnly, {
            type: 'message',
            message: statusDataMessage({ conflicts: [], conflictState: ConflictState.Merge }),
        });

        expect(conflictsOnly.showConflictsOnly).toBe(true);
        expect(resolved.showConflictsOnly).toBe(false);
    });
});

function repositorySummary(id: string): RepositorySummary {
    return {
        context: { id, cwd: `/work/${id}`, kind: 'main', label: id },
        branch: 'main',
        upstream: 'origin/main',
        hasRemote: true,
        branchCount: 2,
        submoduleCount: 0,
        worktreeCount: 1,
        stagedCount: 0,
        unstagedCount: 0,
        conflictCount: 0,
    };
}

type StatusDataOverrides = {
    readonly repositoryState?: RepositoryState;
    readonly staged?: readonly StatusEntry[];
    readonly unstaged?: readonly StatusEntry[];
    readonly stashes?: readonly { readonly index: number; readonly message: string }[];
    readonly submodules?: readonly { readonly path: string; readonly name: string; readonly status: SubmoduleStatus }[];
    readonly conflicts?: readonly StatusEntry[];
    readonly conflictState?: ConflictState;
};

function statusDataMessage(overrides: StatusDataOverrides = {}): StatusDataPush {
    return {
        type: 'changes/statusData',
        data: createStatusData(overrides),
    };
}

function createStatusData(overrides: StatusDataOverrides = {}) {
    return {
        repositoryState: overrides.repositoryState ?? RepositoryState.Missing,
        staged: overrides.staged ?? [],
        unstaged: overrides.unstaged ?? [],
        conflicts: overrides.conflicts ?? [],
        conflictState: overrides.conflictState ?? ConflictState.None,
        stashes: overrides.stashes ?? [],
        submodules: overrides.submodules ?? [],
    };
}
