import { pushOperationStatus } from '@extension/utils/push-operation-status';
import * as vscode from 'vscode';
import * as path from 'path';
import {
    GraphOperationCategory,
    GraphOperationStatus,
    TagCommand,
    type GraphWebviewToExtensionMessage,
    type GraphExtensionToWebviewMessage,
    type GraphDataResponse,
    type GraphDataRequest,
    type CommitDetailsResponse,
    type WorktreeDetailsResponse,
    type BranchDetailsResponse,
    type OpenWorktreeDiffRequest,
    type GraphOperationStatusPush,
} from '@protocol/graph/messages';
import type { GraphData, GraphFilters, GraphSubmoduleInfo } from '@protocol/graph/types';
import type { ErrorCode, RequestId } from '@protocol/shared/base';
import type { RepositoryLocator, WorktreeLocator } from '@protocol/shared/repo';
import type { GitStatus } from '@core/git/domain/git-status';
import type { GitWorktree } from '@core/git/domain/git-worktree';
import { summarizeStatusEntries } from '@core/parsing/parse-status';
import type { GitRepository, Worktree } from '@application/ports/git-topology';
import { GitPushOutcome } from '@application/ports/git-capabilities';
import { GetGraphDataUseCase, type GraphDataResult, type GraphWorktreeWip } from '@application/usecases/graph/get-graph-data';
import { GetCommitDetailsUseCase } from '@application/usecases/graph/get-commit-details';
import { GetWorktreeDetailsUseCase } from '@application/usecases/graph/get-worktree-details';
import { GetBranchDetailsUseCase } from '@application/usecases/graph/get-branch-details';
import { GetTagPublicationUseCase } from '@application/usecases/graph/get-tag-publication';
import { openComparisonPanel } from '@extension/views/comparison-panel';
import type { RepositoryContextAccessor } from '@extension/repositories/repository-selection-store';
import { toProtocolBranch, toProtocolGraphCommit, toProtocolGraphSubmodule, toProtocolWorktree } from '@extension/mapping/to-protocol';
import { runCommitCommand } from '@extension/commands/commit-commands';
import { runBranchCommand } from '@extension/commands/branch-commands';
import { runTagCommand } from '@extension/commands/tag-commands';
import { runWorktreeCommand } from '@extension/commands/worktree-commands';
import { requireRuntimeRepository, requireRuntimeWorktree, type RuntimeCommandTargets } from '@extension/commands/runtime-command-targets';
import { operationActionsForStatus } from '@extension/utils/operation-feedback';
import { openWorktreeGitlinkDiff } from '@extension/utils/gitlink-diff';
import { emptyDiffUri, openCommitFileDiff } from '@extension/utils/diff-uris';
import { gitBlobUri } from '@extension/utils/git-blob-file-system';
import { createErrorPayload, isAbortError } from '@extension/messaging/error-serialization';
import { appendErrorToOutput, showErrorOutput } from '@extension/messaging/error-output-channel';
import type { RepositoryRegistry } from '@extension/repositories/repository-registry';
import { requireRuntimeLocator } from '@extension/repositories/runtime-repository-locator';
import { stableRepoContextId } from '@extension/repositories/repo-context-id';
import { graphDataEqual } from '@protocol/shared/protocol-data-equality';
import { DISTINCT_MESSAGE_LAST_VALUE_ONLY, DistinctMessagePoster } from '@extension/messaging/distinct-message-poster';
import { samePath } from '@extension/utils/path-compare';
import {
    excludeNestedRepositoryChanges,
    excludeNestedRepositoryWorktreeFiles,
    nestedRepositoryPaths,
    resolveNestedRepositoryPaths,
} from '@extension/repositories/nested-repository-boundaries';

type PostMessage = (msg: GraphExtensionToWebviewMessage) => void;
const ACTIVE_REPOSITORY_KEY = 'active';
const NO_REPOSITORY_ID = '';
const GRAPH_REFRESH_OFFSET = 0;
const GRAPH_REFRESH_LIMIT = 300;

interface BranchFilterInvalidation {
    readonly branch: string;
    readonly repository?: RepositoryLocator;
}

interface GraphCommandResult {
    readonly outcome?: GitPushOutcome | false;
    readonly repositoryUpdate?: { readonly invalidatedBranchFilter?: BranchFilterInvalidation };
}

interface OperationConflicts {
    readonly worktree: Worktree;
    readonly files: ReadonlySet<string>;
}

type LastGraphDataRequest = Pick<GraphDataRequest, 'repoId' | 'repository' | 'filters' | 'page'>;

export class GraphMessageRouter {
    private readonly pending = new Map<string, AbortController>();
    private readonly graphDataPoster: DistinctMessagePoster<GraphExtensionToWebviewMessage, GraphData>;
    private lastGraphDataRequest: LastGraphDataRequest | undefined;

    private queuedGraphRefreshKey: string | undefined;
    private operationSequence = 0;

    constructor(
        private readonly repositories: RepositoryContextAccessor,
        private readonly postMessage: PostMessage,
        private readonly onRepositoryUpdated: () => Promise<void> = async () => {},
        private readonly getGraphData = new GetGraphDataUseCase(),
        private readonly getCommitDetails = new GetCommitDetailsUseCase(),
        private readonly getWorktreeDetails = new GetWorktreeDetailsUseCase(),
        private readonly extensionUri?: vscode.Uri,
        private readonly storageUri?: vscode.Uri,
        private readonly runtimeRepositories?: RepositoryRegistry,
        private readonly getBranchDetails = new GetBranchDetailsUseCase(),
    ) {
        this.graphDataPoster = new DistinctMessagePoster(postMessage, graphDataEqual, DISTINCT_MESSAGE_LAST_VALUE_ONLY);
    }

    dispose(): void {
        for (const ctrl of this.pending.values()) { ctrl.abort(); }
        this.pending.clear();
        this.queuedGraphRefreshKey = undefined;
    }

    async handle(msg: GraphWebviewToExtensionMessage): Promise<void> {
        const operation = graphOperationForMessage(msg);
        const operationId = operation ? this.nextOperationId() : undefined;
        const startOperation = () => {
            if (operation && operationId) {
                this.postGraphOperation({ ...operation, operationId, status: GraphOperationStatus.Running });
            }
        };
        if (msg.type !== 'graph/branchCommand' || msg.command !== 'mergeInto') { startOperation(); }
        let existingConflicts: OperationConflicts | undefined;
        let result: GraphCommandResult | undefined;

        try {
            existingConflicts = await this.conflictFilesBeforeOperation(msg);
            result = await this.dispatch(msg, startOperation);
            const outcome = result?.outcome;
            if (outcome === false) {
                if (operationId) { this.postMessage({ type: 'graph/operationDismissed', operationId }); }
                return;
            }
            if (operation && operationId) {
                this.postGraphOperation({
                    ...operation,
                    operationId,
                    status: await this.detectOperationConflicts(msg, existingConflicts)
                        ? GraphOperationStatus.Conflict
                        : outcome === undefined ? GraphOperationStatus.Success : pushOperationStatus(outcome),
                });
            }
        } catch (error) {
            if (isAbortError(error)) {
                if (operationId) { this.postMessage({ type: 'graph/operationDismissed', operationId }); }
                return;
            }
            if (operation && operationId) {
                if (await this.detectOperationConflicts(msg, existingConflicts, error)) {
                    this.postGraphOperation({ ...operation, operationId, status: GraphOperationStatus.Conflict });
                    await this.refreshAfterRepositoryMutation();
                    return;
                }
                this.postGraphOperation({ ...operation, operationId, status: GraphOperationStatus.Failed });
            }
            this.postGraphError(error, {
                requestId: requestIdOf(msg),
                operation: msg.type,
                code: errorCodeFor(msg),
                notifyUser: shouldNotifyUserForError(msg),
            });
            if (shouldRefreshAfterFailedRepositoryMutation(msg)) {
                await this.refreshAfterRepositoryMutation();
            }
            return;
        }
        if (result?.repositoryUpdate) { await this.refreshAfterRepositoryMutation(result.repositoryUpdate.invalidatedBranchFilter); }
    }

    private async conflictFilesBeforeOperation(msg: GraphWebviewToExtensionMessage): Promise<OperationConflicts | undefined> {
        if (!shouldRefreshAfterFailedRepositoryMutation(msg)) { return undefined; }
        const worktree = requireRuntimeWorktree(this.runtimeTargetsForMutation(msg));
        return { worktree, files: conflictFileSet(await worktree.getStatus()) };
    }

    private async detectOperationConflicts(
        msg: GraphWebviewToExtensionMessage,
        existingConflicts: OperationConflicts | undefined,
        error?: unknown,
    ): Promise<boolean> {
        if (!existingConflicts) { return false; }
        try {
            const status = await existingConflicts.worktree.getStatus();
            if (!hasNewConflicts(conflictFileSet(status), existingConflicts.files)) { return false; }
            if (error !== undefined) {
                const payload = createErrorPayload(error, {
                    code: errorCodeFor(msg),
                    operation: msg.type,
                    recoverable: true,
                });
                appendErrorToOutput(payload.error, 'graph');
            }
            return true;
        } catch (statusError) {
            this.postGraphError(statusError, { operation: 'graph/conflictStatus', code: 'refreshFailed' });
            return false;
        }
    }

    private async dispatch(msg: GraphWebviewToExtensionMessage, onMergeStarted: () => void): Promise<GraphCommandResult | undefined> {
        switch (msg.type) {
            case 'graph/ready':
                break;

            case 'graph/refresh':
                this.requestGraphRefresh();
                break;

            case 'graph/showOutput':
                showErrorOutput();
                break;

            case 'graph/dataRequest': {
                const repoId = this.repoIdForRequest(msg.repoId);
                const key = graphRequestKey(repoId, msg.repository, 'replace');
                this.abortPendingGraphSubmodules(repoId, msg.repository);
                this.pending.get(key)?.abort();
                const ctrl = new AbortController();
                this.pending.set(key, ctrl);
                this.lastGraphDataRequest = graphDataRequestSnapshot(msg);
                try {
                    if (await this.invalidateMissingBranchFilter(msg.filters, msg.repository, ctrl.signal)) { return; }
                    const data = await this.buildGraphData(msg.filters, msg.page.offset, msg.page.limit, ctrl.signal, msg.repository, false);
                    ctrl.signal.throwIfAborted();
                    this.graphDataPoster.remember(key, data);
                    const response: GraphDataResponse = { type: 'graph/dataResponse', requestId: msg.requestId, data };
                    this.postMessage(response);
                    this.requestGraphSubmoduleHydration(repoId, msg.repository, data);
                } finally {
                    await this.finishGraphDataRead(key, ctrl);
                }
                break;
            }

            case 'graph/loadMore': {
                const repoId = this.repoIdForRequest(msg.repoId);
                const key = graphRequestKey(repoId, msg.repository, 'more');
                this.pending.get(key)?.abort();
                const ctrl = new AbortController();
                this.pending.set(key, ctrl);
                try {
                    if (await this.invalidateMissingBranchFilter(msg.filters, msg.repository, ctrl.signal)) { return; }
                    const data = await this.buildGraphData(msg.filters, msg.page.offset, msg.page.limit, ctrl.signal, msg.repository, false);
                    ctrl.signal.throwIfAborted();
                    const response: GraphDataResponse = { type: 'graph/dataResponse', requestId: msg.requestId, data };
                    this.postMessage(response);
                } finally {
                    if (this.pending.get(key) === ctrl) { this.pending.delete(key); }
                }
                break;
            }

            case 'graph/commitDetailsRequest': {
                const runtimeRepo = this.runtimeTargetsForRepository(msg.repository).repository;
                if (!runtimeRepo) { throw new Error('No runtime repository available.'); }
                const details = await this.getCommitDetails.execute(runtimeRepo, msg.hash);
                const response: CommitDetailsResponse = {
                    type: 'graph/commitDetailsResponse',
                    requestId: msg.requestId,
                    hash: details.hash,
                    fullMessage: details.fullMessage,
                    files: details.files.map((file) => ({
                        status: file.status,
                        filePath: file.filePath,
                        origPath: file.origPath,
                        parentHash: file.parentHash,
                        ...(file.isSubmodule ? { isSubmodule: true } : {}),
                    })),
                };
                this.postMessage(response);
                break;
            }

            case 'graph/worktreeDetailsRequest': {
                const runtimeWorktree = this.runtimeTargetsForWorktree(msg.repository, msg.worktree, msg.path).worktree;
                if (!runtimeWorktree) { throw new Error('No runtime worktree available.'); }
                const details = await this.getWorktreeDetails.execute(runtimeWorktree);
                const repositoryPaths = await this.nestedRepositoryPathsForWorktree(
                    msg.repository,
                    runtimeWorktree.path,
                    details.files.filter((file) => file.status === '?').map((file) => file.filePath),
                );
                const response: WorktreeDetailsResponse = {
                    type: 'graph/worktreeDetailsResponse',
                    requestId: msg.requestId,
                    path: details.path,
                    head: details.head,
                    branch: details.branch,
                    files: excludeNestedRepositoryWorktreeFiles(details.files, repositoryPaths),
                };
                this.postMessage(response);
                break;
            }

            case 'graph/branchDetailsRequest': {
                const runtimeRepo = this.runtimeTargetsForRepository(msg.repository).repository;
                if (!runtimeRepo) { throw new Error('No runtime repository available.'); }
                const key = `branch-details:${runtimeRepo.repoId}`;
                this.pending.get(key)?.abort();
                const ctrl = new AbortController();
                this.pending.set(key, ctrl);
                try {
                    const details = await this.getBranchDetails.execute(runtimeRepo, msg.branch, {
                        limit: msg.page.limit,
                        ...(msg.page.offset > 0 ? { encodedCursor: String(msg.page.offset) } : {}),
                    }, ctrl.signal);
                    const response: BranchDetailsResponse = {
                        type: 'graph/branchDetailsResponse',
                        requestId: msg.requestId,
                        page: msg.page,
                        details: {
                            ...toProtocolBranch(details.branch),
                            remote: details.remote,
                            remoteUrl: details.remoteUrl,
                            head: details.head ? toProtocolGraphCommit(details.head) : undefined,
                            commits: details.commits.items.map(toProtocolGraphCommit),
                            hasMore: details.commits.hasMore,
                            loadedCount: msg.page.offset + details.commits.items.length,
                        },
                    };
                    this.postMessage(response);
                } finally {
                    if (this.pending.get(key) === ctrl) { this.pending.delete(key); }
                }
                break;
            }

            case 'graph/repositoryCommand':
                return this.handleRepositoryCommand(msg);

            case 'graph/branchCommand':
                return this.handleBranchCommand(msg, onMergeStarted);

            case 'graph/tagCommand':
                return this.handleTagCommand(msg);

            case 'graph/tagStatusRequest': {
                const repository = this.requireRuntimeRepositoryForRequest(msg.repository);
                const key = `tagStatus:${repository.repoId}`;
                this.pending.get(key)?.abort();
                const controller = new AbortController();
                this.pending.set(key, controller);
                try {
                    const tags = await new GetTagPublicationUseCase().execute(repository, msg.tags, controller.signal);
                    controller.signal.throwIfAborted();
                    this.postMessage({ type: 'graph/tagStatusResponse', requestId: msg.requestId, tags,
                        ...repositoryMessageProperty(msg.repository), checkedAt: new Date().toISOString() });
                } finally {
                    if (this.pending.get(key) === controller) { this.pending.delete(key); }
                }
                break;
            }

            case 'graph/worktreeCommand':
                return this.handleWorktreeCommand(msg);

            case 'graph/commitCommand':
                return this.handleCommitCommand(msg);

            case 'graph/compareBranches':
                if (!this.extensionUri) { throw new Error('The extension URI is required to open branch comparison.'); }
                openComparisonPanel(this.requireRuntimeRepositoryForRequest(msg.repository), this.extensionUri, msg.baseRef, msg.headRef);
                break;

            case 'graph/openDiff': {
                const repository = this.requireRuntimeRepositoryForRequest(msg.repository);
                const key = `commitDiff:${repository.repoId}`;
                this.pending.get(key)?.abort();
                const controller = new AbortController();
                this.pending.set(key, controller);
                try {
                    await openCommitFileDiff(repository, msg, undefined, controller.signal);
                } finally {
                    if (this.pending.get(key) === controller) { this.pending.delete(key); }
                }
                break;
            }

            case 'graph/openWorktreeDiff': {
                if (msg.isSubmodule) {
                    await openWorktreeGitlinkDiff(requireRuntimeWorktree(this.runtimeTargetsForWorktree(msg.repository, msg.worktree, msg.worktreePath)), msg);
                    break;
                }
                const { left, right } = await createWorktreeDiffUris(msg, this.runtimeTargetsForWorktree(msg.repository, msg.worktree, msg.worktreePath));
                await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(msg.filePath)} (${path.basename(msg.worktreePath)})`);
                break;
            }

            default:
                break;
        }
    }

    async pushGraphData(filters: GraphFilters | undefined, signal: AbortSignal | undefined): Promise<void> {
        try {
            const context = this.repositories.currentContext;
            if (!context) {
                this.postEmptyGraphDataIfChanged();
                return;
            }
            const graphFilters = filters ?? {};
            if (await this.invalidateMissingBranchFilter(graphFilters, undefined, signal)) { return; }
            const data = await this.buildGraphData(graphFilters, GRAPH_REFRESH_OFFSET, GRAPH_REFRESH_LIMIT, signal, undefined, false);
            this.postGraphDataPushIfChanged(context.id, undefined, data);
        } catch (error) {
            if (isAbortError(error)) { return; }
            this.postGraphError(error, { operation: 'graph/refresh', code: 'refreshFailed' });
        }
    }

    async refreshGraphData(): Promise<void> {
        if (!this.repositories.currentContext) {
            this.resetRefreshCache();
            this.postEmptyGraphDataIfChanged();
            return;
        }
        if (!this.lastGraphDataRequest) {
            this.requestGraphRefresh();
            return;
        }

        const repoId = this.repoIdForRequest(this.lastGraphDataRequest.repoId);
        const key = graphRequestKey(repoId, this.lastGraphDataRequest.repository, 'replace');
        if (this.pending.has(key)) {
            this.queuedGraphRefreshKey = key;
            return;
        }

        const ctrl = new AbortController();
        this.pending.set(key, ctrl);
        try {
            const request = this.lastGraphDataRequest;
            if (await this.invalidateMissingBranchFilter(request.filters, request.repository, ctrl.signal)) {
                this.lastGraphDataRequest = {
                    ...request,
                    filters: { ...request.filters, branches: undefined },
                };
                return;
            }
            const data = await this.buildGraphData(
                request.filters,
                request.page.offset,
                request.page.limit,
                ctrl.signal,
                request.repository,
                false,
            );
            ctrl.signal.throwIfAborted();
            this.postGraphDataPushIfChanged(repoId, request.repository, data);
        } catch (error) {
            if (isAbortError(error)) { return; }
            this.postGraphError(error, { operation: 'graph/refresh', code: 'refreshFailed' });
        } finally {
            await this.finishGraphDataRead(key, ctrl);
        }
    }

    private async finishGraphDataRead(key: string, controller: AbortController): Promise<void> {
        if (this.pending.get(key) !== controller) { return; }
        this.pending.delete(key);
        if (this.queuedGraphRefreshKey === key) {
            this.queuedGraphRefreshKey = undefined;
            await this.refreshGraphData();
        }
    }

    resetRefreshCache(): void {
        for (const ctrl of this.pending.values()) { ctrl.abort(); }
        this.pending.clear();
        this.graphDataPoster.clear();
        this.lastGraphDataRequest = undefined;
        this.queuedGraphRefreshKey = undefined;
    }

    private async buildGraphData(
        filters: GraphFilters,
        offset: number,
        limit: number,
        signal?: AbortSignal,
        repository?: RepositoryLocator,
        includeSubmoduleRepositories = true,
    ): Promise<GraphData> {
        const runtimeRepo = this.requireRuntimeRepositoryForRequest(repository);
        const result = await this.getGraphData.execute(runtimeRepo, filters, { offset, limit }, signal, {
            includeSubmoduleRepositories,
            resolveWorktreeWips: (worktrees, wipSignal) => this.resolveWorktreeWips(repository, worktrees, wipSignal),
        });
        for (const warning of result.warnings) {
            this.postGraphError(warning.error, {
                operation: warning.operation,
                code: 'optionalDataUnavailable',
            });
        }
        return toProtocolGraphData(result, repositoryLocatorForRuntimeRepository(runtimeRepo));
    }

    private repoIdForRequest(repoId: string | undefined): string {
        return repoId ?? this.repositories.currentContext?.id ?? NO_REPOSITORY_ID;
    }

    private abortPendingGraphSubmodules(repoId: string, repository: RepositoryLocator | undefined): void {
        this.pending.get(graphRequestKey(repoId, repository, 'submodules'))?.abort();
    }

    private requestGraphSubmoduleHydration(repoId: string, repository: RepositoryLocator | undefined, data: GraphData): void {
        if (data.submodules.length === 0) { return; }

        const targetRepository = repository ?? data.repository;
        const key = graphRequestKey(repoId, targetRepository, 'submodules');
        this.pending.get(key)?.abort();
        const ctrl = new AbortController();
        this.pending.set(key, ctrl);

        void this.buildGraphSubmodules(targetRepository, ctrl.signal)
            .then((submodules) => {
                if (ctrl.signal.aborted || this.pending.get(key) !== ctrl || submodules.length === 0) { return; }
                this.postMessage({
                    type: 'graph/submodulesPush',
                    repoId,
                    ...repositoryMessageProperty(targetRepository),
                    submodules,
                });
            })
            .catch((error: unknown) => {
                if (isAbortError(error)) { return; }
                this.postGraphError(error, {
                    operation: 'graph/submodulesHydration',
                    code: 'optionalDataUnavailable',
                });
            })
            .finally(() => {
                if (this.pending.get(key) === ctrl) { this.pending.delete(key); }
            });
    }

    private postGraphDataPushIfChanged(repoId: string, repository: RepositoryLocator | undefined, data: GraphData): void {
        const key = graphRequestKey(repoId, repository, 'replace');
        this.graphDataPoster.postIfChanged(key, data, { type: 'graph/dataPush', repoId, data });
        this.requestGraphSubmoduleHydration(repoId, repository, data);
    }

    private postEmptyGraphDataIfChanged(): void {
        this.postGraphDataPushIfChanged(NO_REPOSITORY_ID, undefined, emptyGraphData());
    }

    private async invalidateMissingBranchFilter(
        filters: GraphFilters,
        repository: RepositoryLocator | undefined,
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (!filters.branches?.length) { return false; }
        const branches = await this.requireRuntimeRepositoryForRequest(repository).listBranches(signal);
        const availableRefs = new Set<string>(['HEAD']);
        for (const branch of branches) {
            availableRefs.add(branch.name);
            availableRefs.add(branch.isRemote ? `refs/remotes/${branch.name}` : `refs/heads/${branch.name}`);
        }
        const missingBranch = filters.branches.find((branch) => !availableRefs.has(branch));
        if (!missingBranch) { return false; }
        this.postBranchFilterInvalidation({ branch: missingBranch, repository });
        return true;
    }

    private async buildGraphSubmodules(repository: RepositoryLocator | undefined, signal?: AbortSignal): Promise<readonly GraphSubmoduleInfo[]> {
        const runtimeRepo = this.requireRuntimeRepositoryForRequest(repository);
        const submoduleStatuses = await runtimeRepo.listSubmodules(signal);
        return Promise.all(submoduleStatuses.map(async (submodule) => {
            const submoduleRepository = submoduleRepositoryLocator(runtimeRepo, submodule.path, submodule.status);
            if (!submoduleRepository || !this.runtimeRepositories) {
                return toProtocolGraphSubmodule({ path: submodule.path, status: submodule.status, branches: [], worktrees: [] }, submoduleRepository);
            }
            try {
                const childRepository = this.runtimeRepositories.resolveRepository(submoduleRepository);
                const [branches, worktrees] = await Promise.all([
                    childRepository.listBranches(signal),
                    childRepository.listWorktrees(signal),
                ]);
                return toProtocolGraphSubmodule({ path: submodule.path, status: submodule.status, branches, worktrees }, submoduleRepository);
            } catch (error) {
                if (isAbortError(error)) { throw error; }
                this.postGraphError(error, {
                    operation: `graph/submoduleRepository:${submodule.path}`,
                    code: 'optionalDataUnavailable',
                });
                return toProtocolGraphSubmodule({ path: submodule.path, status: submodule.status, branches: [], worktrees: [] }, submoduleRepository);
            }
        }));
    }

    private requireRuntimeRepositoryForRequest(repository: RepositoryLocator | undefined): GitRepository {
        const targets = this.runtimeTargetsForRepository(repository);
        if (!targets.repository) { throw new Error('Runtime repository is not available.'); }
        return targets.repository;
    }

    private async resolveWorktreeWips(
        repository: RepositoryLocator | undefined,
        worktrees: readonly GitWorktree[],
        signal?: AbortSignal,
    ): Promise<readonly GraphWorktreeWip[]> {
        const runtimeWorktrees = this.runtimeTargetsForRepository(repository).worktrees ?? [];
        const wips = await Promise.all(worktrees.map(async (worktree): Promise<GraphWorktreeWip | undefined> => {
            const runtimeWorktree = runtimeWorktrees.find((candidate) => samePath(candidate.path, worktree.path));
            if (!runtimeWorktree) { return undefined; }
            try {
                const status = await runtimeWorktree.getStatus(signal);
                const visibleStatus = excludeNestedRepositoryChanges(
                    status,
                    await this.nestedRepositoryPathsForWorktree(
                        repository,
                        worktree.path,
                        untrackedStatusPaths(status),
                        signal,
                    ),
                );
                return toGraphWorktreeWip(worktree, visibleStatus);
            } catch (error) {
                // One unreadable worktree (locked, pruned mid-refresh) must not hide the others' WIP rows.
                if (isAbortError(error)) { throw error; }
                return undefined;
            }
        }));
        return wips.filter((wip): wip is GraphWorktreeWip => wip !== undefined);
    }

    private async nestedRepositoryPathsForWorktree(
        repository: RepositoryLocator | undefined,
        worktreePath: string,
        untrackedPaths: readonly string[],
        signal?: AbortSignal,
    ): Promise<ReadonlySet<string>> {
        const context = this.repositories.contexts.find((candidate) => samePath(candidate.cwd, worktreePath))
            ?? (repository
                ? this.repositories.contexts.find((candidate) => candidate.id === repository.repoId
                    || samePath(candidate.cwd, repository.path))
                : this.repositories.currentContext);
        const knownRepositoryPaths = context ? nestedRepositoryPaths(context, this.repositories.contexts) : new Set<string>();
        return resolveNestedRepositoryPaths(worktreePath, untrackedPaths, knownRepositoryPaths, signal);
    }

    private async handleRepositoryCommand(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/repositoryCommand' }>): Promise<GraphCommandResult> {
        const runtimeRepo = this.requireRuntimeRepositoryForRequest(msg.repository);
        switch (msg.command) {
            case 'fetch':
                await runtimeRepo.fetchAll({});
                break;
        }
        return { repositoryUpdate: {} };
    }

    private async handleBranchCommand(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/branchCommand' }>, onMergeStarted: () => void): Promise<GraphCommandResult> {
        const runtimeTargets = this.runtimeTargetsForRepository(msg.repository);
        const repo = requireRuntimeRepository(runtimeTargets);
        const result = await runBranchCommand(repo, msg.command, msg.branch, msg.isRemote, undefined, runtimeTargets, this.extensionUri, this.storageUri, undefined, onMergeStarted);
        if (!result.shouldRefresh) { return { outcome: result.pushOutcome ?? false }; }
        // `delete` removes the branch and `rename` frees its old name; if the graph is
        // filtered to that branch, the next reload would query a now-missing ref, so the
        // webview has to drop the filter first.
        const invalidatesBranchFilter = msg.command === 'delete' || msg.command === 'rename';
        return {
            outcome: result.pushOutcome ?? (msg.command === 'push' ? GitPushOutcome.NotPushed : undefined),
            repositoryUpdate: invalidatesBranchFilter
                ? { invalidatedBranchFilter: { branch: msg.branch, repository: msg.repository } }
                : {},
        };
    }

    private async handleWorktreeCommand(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/worktreeCommand' }>): Promise<GraphCommandResult> {
        const runtimeTargets = msg.path
            ? this.runtimeTargetsForWorktree(msg.repository, msg.worktree, msg.path)
            : this.runtimeTargetsForRepository(msg.repository);
        const repo = requireRuntimeRepository(runtimeTargets);
        const result = await runWorktreeCommand(repo, msg.command, msg.path, runtimeTargets);
        return {
            outcome: result.pushOutcome ?? (result.shouldRefresh ? undefined : false),
            ...(result.shouldRefresh ? { repositoryUpdate: {} } : {}),
        };
    }

    private async handleTagCommand(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/tagCommand' }>): Promise<GraphCommandResult> {
        const targets = this.runtimeTargetsForRepository(msg.repository);
        const repository = requireRuntimeRepository(targets);
        const key = `tagCommand:${repository.repoId}`;
        this.pending.get(key)?.abort();
        const controller = new AbortController();
        this.pending.set(key, controller);
        try {
            const changed = await runTagCommand(repository, requireRuntimeWorktree(targets), msg.command, msg.tag, controller.signal);
            controller.signal.throwIfAborted();
            if (!changed) { return { outcome: false }; }
            if (msg.command === TagCommand.Push || msg.command === TagCommand.Delete) { this.postMessage({ type: 'graph/tagStatusInvalidated', ...repositoryMessageProperty(msg.repository) }); }
            return { repositoryUpdate: {} };
        } catch (error) {
            // Remote deletion can succeed before a local deletion fails.
            if (msg.command === TagCommand.Delete) { this.postMessage({ type: 'graph/tagStatusInvalidated', ...repositoryMessageProperty(msg.repository) }); }
            throw error;
        } finally {
            if (this.pending.get(key) === controller) { this.pending.delete(key); }
        }
    }

    private async handleCommitCommand(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/commitCommand' }>): Promise<GraphCommandResult | undefined> {
        const runtimeTargets = this.runtimeTargetsForRepository(msg.repository);
        const shouldRefresh = await runCommitCommand(requireRuntimeRepository(runtimeTargets), msg.command, msg.hash, msg.hashes, undefined, undefined, undefined, diffExplanationScopeFor(msg.repository), this.extensionUri, this.storageUri, undefined, runtimeTargets);
        if (shouldRefresh) { return { repositoryUpdate: {} }; }
    }

    private runtimeTargetsForRepository(repository: RepositoryLocator | undefined): RuntimeCommandTargets {
        if (repository && this.runtimeRepositories) {
            try {
                const runtimeRepository = this.runtimeRepositories.resolveRepository(repository);
                const worktrees = this.runtimeRepositories.worktrees(runtimeRepository.repoId);
                const worktree = worktrees.find((candidate) => candidate.isMain) ?? worktrees[0];
                return {
                    repository: runtimeRepository,
                    ...(worktree ? { worktree } : {}),
                    worktrees,
                };
            } catch {
                return {};
            }
        }
        try {
            return requireRuntimeLocator(this.runtimeRepositories, this.repositories.currentContext).targets();
        } catch {
            return {};
        }
    }

    private runtimeTargetsForMutation(msg: GraphWebviewToExtensionMessage): RuntimeCommandTargets {
        if (msg.type === 'graph/worktreeCommand' && msg.path) {
            return this.runtimeTargetsForWorktree(msg.repository, msg.worktree, msg.path);
        }
        const targets = this.runtimeTargetsForRepository(repositoryOf(msg));
        if (msg.type === 'graph/branchCommand'
            && (msg.command === 'pullBranchWorktree' || msg.command === 'update' || msg.command === 'push')) {
            const worktree = targets.worktrees?.find((candidate) => candidate.branch?.replace(/^refs\/heads\//, '') === msg.branch);
            if (worktree) { return { ...targets, worktree }; }
        }
        return targets;
    }

    private runtimeTargetsForWorktree(
        repository: RepositoryLocator | undefined,
        worktree: WorktreeLocator | undefined,
        worktreePath: string,
    ): RuntimeCommandTargets {
        if (repository && this.runtimeRepositories) {
            try {
                const runtimeRepository = this.runtimeRepositories.resolveRepository(repository);
                const worktrees = this.runtimeRepositories.worktrees(runtimeRepository.repoId);
                const resolvedWorktree = worktree
                    ? this.runtimeRepositories.resolveWorktree(worktree)
                    : worktrees.find((candidate) => samePath(candidate.path, worktreePath));
                return {
                    repository: runtimeRepository,
                    ...(resolvedWorktree ? { worktree: resolvedWorktree } : {}),
                    worktrees,
                };
            } catch {
                return {};
            }
        }
        try {
            return requireRuntimeLocator(this.runtimeRepositories, this.repositories.currentContext).targetsForWorktreePath(worktreePath);
        } catch {
            return {};
        }
    }

    private postGraphError(
        error: unknown,
        options: { readonly requestId?: RequestId; readonly operation: string; readonly code: ErrorCode; readonly notifyUser?: boolean },
    ): void {
        const payload = createErrorPayload(error, {
            code: options.code,
            operation: options.operation,
            recoverable: true,
        });
        appendErrorToOutput(payload.error, 'graph');
        this.postMessage({
            type: 'graph/error',
            requestId: options.requestId,
            ...payload,
        });
        if (options.notifyUser) {
            void vscode.window.showErrorMessage(payload.message);
        }
    }

    private postGraphOperation(operation: Omit<GraphOperationStatusPush, 'type'>): void {
        this.postMessage({
            type: 'graph/operationStatus',
            ...operation,
            actions: operation.actions ?? operationActionsForStatus(operation.status),
        });
    }

    private nextOperationId(): string {
        this.operationSequence += 1;
        return `graph-op-${this.operationSequence}`;
    }

    private async refreshAfterRepositoryChange(invalidatedBranchFilter?: BranchFilterInvalidation): Promise<void> {
        if (invalidatedBranchFilter) {
            this.postBranchFilterInvalidation(invalidatedBranchFilter);
        } else {
            this.requestGraphRefresh();
        }
        await this.onRepositoryUpdated();
    }

    private async refreshAfterRepositoryMutation(invalidatedBranchFilter?: BranchFilterInvalidation): Promise<void> {
        try {
            await this.refreshAfterRepositoryChange(invalidatedBranchFilter);
        } catch (error) {
            this.postGraphError(error, {
                operation: 'graph/refreshAfterRepositoryMutation',
                code: 'refreshFailed',
            });
        }
    }

    private postBranchFilterInvalidation(invalidation: BranchFilterInvalidation): void {
        this.postMessage({
            type: 'graph/branchFilterInvalidated',
            branch: invalidation.branch,
            ...repositoryMessageProperty(invalidation.repository),
        });
    }

    requestGraphRefresh(): void {
        this.postMessage({ type: 'graph/refreshRequested' });
    }
}

type GraphOperationDescriptor = Omit<GraphOperationStatusPush, 'type' | 'operationId' | 'status'>;

function toProtocolGraphData(result: GraphDataResult, repository: RepositoryLocator): GraphData {
    const currentBranchCommits = new Set(result.currentBranchCommitHashes);
    return {
        repository,
        branches: result.branches.map(toProtocolBranch),
        tags: result.tags.map((tag) => ({ name: tag.name, hash: tag.hash, ...(tag.objectHash ? { objectHash: tag.objectHash } : {}) })),
        commits: result.commits.map((commit) => ({
            ...toProtocolGraphCommit(commit),
            canCherryPick: !currentBranchCommits.has(commit.hash),
        })),
        currentBranch: result.currentBranch,
        currentUser: result.currentUser,
        hasMore: result.hasMore,
        loadedCount: result.loadedCount,
        totalCount: result.totalCount,
        hasRemotes: result.hasRemotes,
        worktrees: result.worktrees.map((worktree) => toProtocolWorktree(worktree, repository.repoId)),
        worktreeWips: result.worktreeWips,
        submodules: result.submodules.map((submodule) => toProtocolGraphSubmodule(
            submodule,
            submoduleRepositoryLocator(repository, submodule.path, submodule.status),
        )),
    };
}

function toGraphWorktreeWip(worktree: GitWorktree, status: GitStatus): GraphWorktreeWip | undefined {
    const summary = summarizeStatusEntries(status);
    if (summary.staged + summary.unstaged + summary.untracked + summary.conflicts === 0) { return undefined; }
    return {
        path: worktree.path,
        head: worktree.head,
        branch: worktree.branch?.replace(/^refs\/heads\//, ''),
        ...summary,
    };
}

function untrackedStatusPaths(status: GitStatus): readonly string[] {
    return [...status.staged, ...status.unstaged, ...status.conflicts]
        .filter((entry) => entry.indexStatus === '?' || entry.workTreeStatus === '?')
        .map((entry) => entry.filePath);
}

function graphRequestKey(repoId: string, repository: RepositoryLocator | undefined, kind: 'replace' | 'more' | 'submodules'): string {
    return `${repoId}:${repository?.repoId ?? ACTIVE_REPOSITORY_KEY}:${kind}`;
}

function graphDataRequestSnapshot(request: GraphDataRequest): LastGraphDataRequest {
    return {
        repoId: request.repoId,
        repository: request.repository,
        filters: request.filters,
        page: request.page,
    };
}

function requestIdOf(msg: GraphWebviewToExtensionMessage): RequestId | undefined {
    return 'requestId' in msg ? msg.requestId : undefined;
}

function repositoryOf(msg: GraphWebviewToExtensionMessage): RepositoryLocator | undefined {
    return 'repository' in msg ? msg.repository : undefined;
}

function repositoryMessageProperty(repository: RepositoryLocator | undefined): { readonly repository: RepositoryLocator } | Record<string, never> {
    return repository ? { repository } : {};
}

function repositoryLocatorForRuntimeRepository(repository: GitRepository): RepositoryLocator {
    return {
        repoId: repository.repoId,
        kind: repository.kind,
        path: repository.cwd,
        ...(repository.parentRepositoryId ? { parentRepoId: repository.parentRepositoryId } : {}),
    };
}

function submoduleRepositoryLocator(parent: GitRepository | RepositoryLocator, submodulePath: string, status: string): RepositoryLocator | undefined {
    if (status === '-') { return undefined; }
    const parentPath = 'cwd' in parent ? parent.cwd : parent.path;
    const submoduleCwd = path.resolve(parentPath, submodulePath);
    return {
        repoId: stableRepoContextId(submoduleCwd),
        kind: 'submodule',
        path: submoduleCwd,
        parentRepoId: parent.repoId,
    };
}

function errorCodeFor(msg: GraphWebviewToExtensionMessage): ErrorCode {
    if (msg.type === 'graph/openDiff' || msg.type === 'graph/openWorktreeDiff') { return 'vscodeCommandFailed'; }
    return 'gitOperationFailed';
}

function shouldNotifyUserForError(msg: GraphWebviewToExtensionMessage): boolean {
    return msg.type === 'graph/branchCommand'
        || msg.type === 'graph/tagCommand'
        || msg.type === 'graph/compareBranches'
        || msg.type === 'graph/commitCommand'
        || msg.type === 'graph/worktreeCommand'
        || msg.type === 'graph/repositoryCommand'
        || msg.type === 'graph/openDiff'
        || msg.type === 'graph/openWorktreeDiff';
}

function shouldRefreshAfterFailedRepositoryMutation(msg: GraphWebviewToExtensionMessage): boolean {
    switch (msg.type) {
        case 'graph/branchCommand':
            return msg.command === 'checkoutRebaseOnto'
                || msg.command === 'rebaseOnto'
                || msg.command === 'mergeInto'
                || msg.command === 'pullBranchWorktree'
                || msg.command === 'push'
                || (msg.command === 'update' && !msg.isRemote);
        case 'graph/commitCommand':
            return msg.command === 'cherryPick'
                || msg.command === 'revertCommit'
                || msg.command === 'dropCommit'
                || msg.command === 'editCommitMessage'
                || msg.command === 'fixup'
                || msg.command === 'squashInto'
                || msg.command === 'resetCurrentBranchToHere'
                || msg.command === 'undoCommit';
        case 'graph/worktreeCommand':
            return msg.command === 'pull'
                || msg.command === 'checkoutBranch'
                || msg.command === 'commit'
                || msg.command === 'stash';
        default:
            return false;
    }
}

function conflictFileSet(status: GitStatus): ReadonlySet<string> {
    return new Set(status.conflicts.map((entry) => entry.filePath));
}

function hasNewConflicts(current: ReadonlySet<string>, previous: ReadonlySet<string>): boolean {
    for (const filePath of current) {
        if (!previous.has(filePath)) { return true; }
    }
    return false;
}

function graphOperationForMessage(msg: GraphWebviewToExtensionMessage): GraphOperationDescriptor | undefined {
    switch (msg.type) {
        case 'graph/tagCommand':
            return msg.command !== TagCommand.NewBranch ? {
                category: GraphOperationCategory.Tag,
                command: msg.command,
                target: msg.tag,
                ...repositoryMessageProperty(msg.repository),
            } : undefined;
        case 'graph/repositoryCommand':
            return {
                category: GraphOperationCategory.Repository,
                command: msg.command,
                ...repositoryMessageProperty(msg.repository),
            };
        case 'graph/branchCommand':
            return graphBranchOperation(msg);
        case 'graph/worktreeCommand':
            return graphWorktreeOperation(msg);
        case 'graph/commitCommand':
            return graphCommitOperation(msg);
        default:
            return undefined;
    }
}

function graphBranchOperation(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/branchCommand' }>): GraphOperationDescriptor | undefined {
    switch (msg.command) {
        case 'checkout':
        case 'checkoutRebaseOnto':
        case 'push':
        case 'update':
        case 'rebaseOnto':
        case 'planInteractiveRebaseOnto':
        case 'mergeInto':
        case 'pullBranchWorktree':
        case 'pushBranchWorktree':
        case 'lockBranchWorktree':
        case 'unlockBranchWorktree':
            return {
                category: GraphOperationCategory.Branch,
                command: msg.command,
                target: msg.branch,
                background: msg.command === 'push'
                    || msg.command === 'pullBranchWorktree'
                    || msg.command === 'pushBranchWorktree',
                ...repositoryMessageProperty(msg.repository),
            };
        case 'newBranchFrom':
        case 'newWorktreeFromBranch':
        case 'delete':
        case 'rename':
        case 'removeBranchWorktree':
        case 'openBranchWorktree':
        case 'revealBranchWorktree':
        case 'compareWithCurrent':
        case 'showDiffWithWorkingTree':
        case 'compareBranchWithWorktree':
        case 'showDiffWithBranchWorktree':
            return undefined;
    }
}

function graphWorktreeOperation(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/worktreeCommand' }>): GraphOperationDescriptor | undefined {
    switch (msg.command) {
        case 'fetch':
        case 'pull':
        case 'push':
        case 'lock':
        case 'unlock':
            return {
                category: GraphOperationCategory.Worktree,
                command: msg.command,
                target: msg.path,
                background: msg.command === 'fetch' || msg.command === 'pull' || msg.command === 'push',
                ...repositoryMessageProperty(msg.repository),
            };
        case 'commit':
        case 'stash':
        case 'newBranch':
        case 'checkoutBranch':
        case 'add':
        case 'remove':
        case 'removeForce':
        case 'open':
        case 'openInNewWindow':
        case 'reveal':
        case 'showDiffWithHead':
        case 'showDiffWithMainWorktree':
            return undefined;
    }
}

function graphCommitOperation(msg: Extract<GraphWebviewToExtensionMessage, { readonly type: 'graph/commitCommand' }>): GraphOperationDescriptor | undefined {
    switch (msg.command) {
        case 'cherryPick':
        case 'checkoutRevision':
        case 'revertCommit':
        case 'fixup':
            return {
                category: GraphOperationCategory.Commit,
                command: msg.command,
                target: msg.hash,
                ...repositoryMessageProperty(msg.repository),
            };
        case 'resetCurrentBranchToHere':
        case 'undoCommit':
        case 'editCommitMessage':
        case 'squashInto':
        case 'dropCommit':
        case 'interactiveRebaseFromHere':
        case 'pushAllUpToHere':
        case 'newBranch':
        case 'newTag':
        case 'newWorktreeFromCommit':
        case 'copyRevisionNumber':
        case 'createPatch':
        case 'explainDiff':
        case 'showRepositoryAtRevision':
        case 'compareWithLocal':
        case 'compareSelected':
        case 'compareCommitWithWorktree':
            return undefined;
    }
}

function diffExplanationScopeFor(repository: RepositoryLocator | undefined): { readonly label: string; readonly value: string } | undefined {
    if (repository?.kind !== 'submodule') { return undefined; }
    return { label: 'Submodule', value: repository.path };
}

async function createWorktreeDiffUris(
    msg: OpenWorktreeDiffRequest,
    runtimeTargets: RuntimeCommandTargets,
): Promise<{ readonly left: vscode.Uri; readonly right: vscode.Uri }> {
    const fileUri = vscode.Uri.file(path.join(msg.worktreePath, msg.filePath));
    const origPath = msg.origPath ?? msg.filePath;
    const status = msg.status.charAt(0);

    if (status === '?' || status === 'A') {
        return {
            left: emptyDiffUri('worktree', msg.filePath, 'head'),
            right: fileUri,
        };
    }

    if (status === 'D') {
        return {
            left: await worktreeHeadBlobUri(origPath, runtimeTargets),
            right: emptyDiffUri('worktree', msg.filePath, 'working-tree'),
        };
    }

    return {
        left: await worktreeHeadBlobUri(origPath, runtimeTargets),
        right: fileUri,
    };
}

async function worktreeHeadBlobUri(
    filePath: string,
    runtimeTargets: RuntimeCommandTargets,
): Promise<vscode.Uri> {
    const content = await requireRuntimeWorktree(runtimeTargets).getFileAtRevision(filePath, 'HEAD');
    return gitBlobUri('worktree-head', path.join(requireRuntimeWorktree(runtimeTargets).path, filePath), 'head', content);
}

function emptyGraphData(): GraphData {
    return {
        branches: [],
        tags: [],
        commits: [],
        currentBranch: '',
        currentUser: '',
        hasMore: false,
        loadedCount: 0,
        totalCount: 0,
        hasRemotes: false,
        worktrees: [],
        worktreeWips: [],
        submodules: [],
    };
}
