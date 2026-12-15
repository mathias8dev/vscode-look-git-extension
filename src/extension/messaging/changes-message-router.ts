import { GenerateSquashCommitMessageUseCase } from '@application/usecases/commits/generate-squash-commit-message';
import { mergeWithProgress } from '@extension/utils/merge-with-progress';
import { deleteTag } from '@extension/commands/delete-tag';
import { TagDeletionScope } from '@extension/git/tag-deletion-scope';
import { CommitResultStatus } from '@protocol/changes/commit-result-status';
import { pushOperationStatus } from '@extension/utils/push-operation-status';
import { pushWithRecovery } from '@extension/git/branch-remote-actions';
import { PullStrategy } from '@application/ports/pull-strategy';
import { ResetMode } from '@application/ports/reset-mode';
import { pickMergeOptions, pickPullOptions, pickRebaseOptions, pickStashOptions } from '@extension/git/git-option-pickers';
import * as vscode from 'vscode';
import * as path from 'path';
import type { GitStash, GitStatus, GitStatusEntry } from '@core/git/domain/git-status';
import type { RepoContext } from '@core/git/domain/repo-context';
import { appendErrorToOutput } from '@extension/messaging/error-output-channel';
import type { GitSubmodule } from '@core/git/domain/git-worktree';
import type { ChangesOperationStatusPush, ChangesSortPreference, ChangesToolbarCommand, ChangesViewPreference, ChangesWebviewToExtensionMessage, ChangesExtensionToWebviewMessage } from '@protocol/changes/messages';
import { CommitMode, ConflictState, RepositoryState } from '@protocol/changes/types';
import type { StatusData, StatusEntry } from '@protocol/changes/types';
import type { ErrorCode, RequestId } from '@protocol/shared/base';
import { OperationStatus } from '@protocol/shared/operation';
import { SubmoduleStatus } from '@protocol/shared/repo';
import type { RepositoryContextAccessor } from '@extension/repositories/repository-selection-store';
import type { RepositoryRegistry } from '@extension/repositories/repository-registry';
import type { GitRepository as RuntimeGitRepository, Worktree } from '@application/ports/git-topology';
import { GitPushOutcome } from '@application/ports/git-capabilities';
import { confirmTypedPhrase, showModalWarningMessage } from '@extension/utils/confirmation';
import { openReadonlyDiffDocument } from '@extension/utils/readonly-diff-documents';
import { gitBlobUri } from '@extension/utils/git-blob-file-system';
import { emptyDiffUri } from '@extension/utils/diff-uris';
import { toProtocolSubmoduleStatus } from '@extension/mapping/to-protocol';
import { GenerateCommitMessageUseCase } from '@application/usecases/changes/generate-commit-message';
import { CheckoutBranchUseCase } from '@application/usecases/branches/checkout-branch';
import { VscodeLanguageModelCommitMessageGenerator } from '@extension/adapters/vscode/vscode-language-model-commit-message-generator';
import { createErrorPayload, isAbortError } from '@extension/messaging/error-serialization';
import { notifyRuntimeConflictsDetected, openAllRuntimeThreeWayMergeEditors, openRuntimeThreeWayMergeEditor } from '@extension/utils/runtime-merge-editor';
import { operationActionsForStatus } from '@extension/utils/operation-feedback';
import { requireRuntimeLocator } from '@extension/repositories/runtime-repository-locator';
import { currentLocalBranchName } from '@extension/git/current-branch';
import { requireRemoteBranchName } from '@extension/git/remote-branch';
import { inputBranchName, inputText, pickBranch, pickLocalBranch, pickRef, pickRemote, pickRemoteBranch, pickStash, pickTag } from '@extension/git/reference-pickers';
import { excludeNestedRepositoryChanges, nestedRepositoryPaths } from '@extension/repositories/nested-repository-boundaries';

type PostMessage = (msg: ChangesExtensionToWebviewMessage) => void;
type RefreshCallback = () => Promise<void>;
type RepositoryUpdatedCallback = () => Promise<void>;
interface ToolbarRuntimeTargets {
    readonly repository?: RuntimeGitRepository;
    readonly worktree?: Worktree;
}

interface DiffRuntimeTargets {
    readonly repository?: RuntimeGitRepository;
    readonly worktree?: Worktree;
}

export class ChangesMessageRouter {
    private knownSubmodulePaths: ReadonlySet<string> | undefined;
    private commitMessageGenerationAbortController: AbortController | undefined;
    private readonly submoduleCommitMessageGenerationAbortControllers = new Map<string, AbortController>();
    private readonly submoduleSquashMessagePresetByWorktreeId = new Map<string, string>();
    private operationSequence = 0;
    private submoduleCommitMessagePresetSequence = 0;

    constructor(
        private readonly repositories: RepositoryContextAccessor,
        private readonly postMessage: PostMessage,
        private readonly refresh: RefreshCallback,
        private readonly onRepositoryUpdated: RepositoryUpdatedCallback = async () => {},
        private readonly generateCommitMessage = new GenerateCommitMessageUseCase(new VscodeLanguageModelCommitMessageGenerator()),
        private readonly runtimeRepositories?: RepositoryRegistry,
        private readonly extensionUri?: vscode.Uri,
        private readonly generateSquashMessage = new GenerateSquashCommitMessageUseCase(new VscodeLanguageModelCommitMessageGenerator()),
    ) {}

    setKnownSubmodulePaths(paths: readonly string[]): void {
        this.knownSubmodulePaths = new Set(paths);
    }

    async handle(msg: ChangesWebviewToExtensionMessage): Promise<void> {
        const context = this.repositories.currentContext;
        try {
            await this.dispatch(msg, context);
        } catch (error) {
            this.postChangesError(error, {
                requestId: requestIdOf(msg),
                operation: msg.type,
                code: errorCodeFor(msg),
            }, context ?? null);
            if (msg.type === 'changes/getSubmoduleStatus' || msg.type === 'changes/getStashFiles' || msg.type === 'changes/getSubmoduleStashFiles') { return; }
            try {
                await this.refresh();
            } catch (refreshError) {
                this.postChangesError(refreshError, {
                    operation: 'changes/refreshAfterError',
                    code: 'refreshFailed',
                });
            }
        }
    }

    private async dispatch(msg: ChangesWebviewToExtensionMessage, context: RepoContext | undefined): Promise<void> {
        const knownSubmodulePaths = this.knownSubmodulePaths;
        const knownSubmodulePath = (value: string) => this.requireKnownSubmodulePath(value, context, knownSubmodulePaths);
        const postMessage = (message: ChangesExtensionToWebviewMessage) => this.postForContext(message, context);
        const postError: typeof this.postChangesError = (error, options) => this.postChangesError(error, options, context ?? null);
        switch (msg.type) {
            case 'changes/ready':
                await this.refresh();
                return;

            case 'changes/viewModeChanged':
                await updateChangesViewContexts(msg.asTree ? 'tree' : 'list', undefined);
                return;

            case 'changes/preferencesChanged':
                await updateChangesViewContexts(msg.viewMode, msg.sortMode);
                return;

            case 'changes/toolbarCommand':
                await this.handleToolbarCommand(msg.command, context);
                return;
        }

        if (!context) { throw new Error('Runtime repository context is required for this operation.'); }
        const currentRuntimeWorktree = () => this.requireCurrentRuntimeWorktree(context);
        const repoRoot = () => this.requireCurrentRepoRoot(context);

        switch (msg.type) {

            case 'changes/stageFile':
                await currentRuntimeWorktree().stage([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/stageFiles':
                await currentRuntimeWorktree().stage(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/unstageFile':
                await currentRuntimeWorktree().unstage([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/unstageFiles':
                await currentRuntimeWorktree().unstage(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/stageAll':
                await this.stageAllVisibleChanges(currentRuntimeWorktree(), context);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/unstageAll':
                await currentRuntimeWorktree().unstageAll();
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/discardFile': {
                const choice = await showModalWarningMessage(
                    `Discard unstaged changes in "${msg.filePath}"? This cannot be undone.`, 'Discard',
                );
                if (choice === 'Discard') {
                    await discardRuntimeFile(currentRuntimeWorktree(), msg.filePath);
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/discardFiles': {
                const count = msg.filePaths.length;
                const choice = await showModalWarningMessage(
                    `Discard unstaged changes in ${count} file${count === 1 ? '' : 's'}? This cannot be undone.`, 'Discard',
                );
                if (choice === 'Discard') {
                    for (const filePath of msg.filePaths) {
                        await discardRuntimeFile(currentRuntimeWorktree(), filePath);
                    }
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/discardAll': {
                const confirmed = await confirmTypedPhrase('Discard all changes? This cannot be undone.', 'DISCARD ALL');
                if (confirmed) {
                    try {
                        await currentRuntimeWorktree().unstageAll();
                    } catch (error) {
                        postError(error, {
                            operation: 'changes/discardAll:unstage',
                            code: 'gitOperationFailed',
                        });
                    }
                    const status = this.visibleStatus(await currentRuntimeWorktree().getStatus(), context);
                    for (const entry of status.unstaged) {
                        await discardRuntimeFile(currentRuntimeWorktree(), entry.filePath);
                    }
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/markResolved':
                await currentRuntimeWorktree().markResolved([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/markResolvedFiles':
                await currentRuntimeWorktree().markResolved(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/acceptOurs':
                await currentRuntimeWorktree().acceptOurs([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/acceptOursFiles':
                await currentRuntimeWorktree().acceptOurs(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/acceptTheirs':
                await currentRuntimeWorktree().acceptTheirs([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/acceptTheirsFiles':
                await currentRuntimeWorktree().acceptTheirs(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/acceptAllTheirs': {
                const choice = await showModalWarningMessage(
                    'Accept incoming changes for all conflicts?', 'Accept All Theirs',
                );
                if (choice !== 'Accept All Theirs') { break; }
                const status = await currentRuntimeWorktree().getStatus();
                const conflictPaths = status.conflicts.map((entry) => entry.filePath);
                await currentRuntimeWorktree().acceptTheirs(conflictPaths);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/commit': {
                const message = msg.message.trim();
                if (!message) {
                    postMessage({
                        type: 'changes/commitResult',
                        status: CommitResultStatus.Failed,
                        ...createErrorPayload(new Error('Commit message cannot be empty.'), {
                            code: 'validationFailed',
                            operation: msg.type,
                            recoverable: true,
                        }),
                    });
                    return;
                }
                postMessage({ type: 'changes/commitResult', status: CommitResultStatus.Running });
                try {
                    switch (msg.mode) {
                        case CommitMode.Amend:
                            await currentRuntimeWorktree().amendCommit(message, {});
                            break;
                        case CommitMode.CommitPush:
                            await currentRuntimeWorktree().commit(message, {});
                            await pushWithRecovery(this.requireCurrentRuntimeRepository(context), currentRuntimeWorktree());
                            break;
                        case CommitMode.CommitSync: {
                            const options = await pickPullOptions('Commit and Sync: pull strategy');
                            if (!options) {
                                postMessage({ type: 'changes/commitResult', status: CommitResultStatus.Cancelled });
                                return;
                            }
                            await currentRuntimeWorktree().commit(message, {});
                            await currentRuntimeWorktree().pull(options);
                            await pushWithRecovery(this.requireCurrentRuntimeRepository(context), currentRuntimeWorktree());
                            break;
                        }
                        default:
                            await currentRuntimeWorktree().commit(message, {});
                            break;
                    }
                    postMessage({ type: 'changes/commitResult', status: CommitResultStatus.Success });
                    await vscode.window.showInformationMessage('Committed successfully.');
                } catch (error) {
                    postMessage({
                        type: 'changes/commitResult',
                        status: CommitResultStatus.Failed,
                        ...createErrorPayload(error, {
                            code: 'gitOperationFailed',
                            operation: msg.type,
                            recoverable: true,
                        }),
                    });
                }
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/generateCommitMessage': {
                this.commitMessageGenerationAbortController?.abort();
                const controller = new AbortController();
                this.commitMessageGenerationAbortController = controller;
                try {
                    const result = await this.generateCommitMessage.execute(
                        this.requireCurrentRuntimeRepository(context),
                        this.requireCurrentRuntimeWorktree(context),
                        controller.signal,
                    );
                    postMessage({
                        type: 'changes/generatedCommitMessage',
                        requestId: msg.requestId,
                        message: result.message,
                    });
                } catch (error) {
                    if (isAbortError(error)) { break; }
                    postError(error, {
                        requestId: msg.requestId,
                        operation: msg.type,
                        code: 'languageModelFailed',
                    });
                } finally {
                    if (this.commitMessageGenerationAbortController === controller) {
                        this.commitMessageGenerationAbortController = undefined;
                    }
                }
                break;
            }

            case 'changes/generateSubmoduleCommitMessage': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                this.submoduleCommitMessageGenerationAbortControllers.get(submodulePath)?.abort();
                const controller = new AbortController();
                this.submoduleCommitMessageGenerationAbortControllers.set(submodulePath, controller);
                try {
                    const result = await this.generateCommitMessage.execute(
                        this.requireRuntimeSubmoduleRepository(submodulePath, context),
                        this.requireRuntimeSubmoduleWorktree(submodulePath, context),
                        controller.signal,
                    );
                    postMessage({
                        type: 'changes/submoduleGeneratedCommitMessage',
                        requestId: msg.requestId,
                        path: submodulePath,
                        message: result.message,
                    });
                } catch (error) {
                    if (isAbortError(error)) { break; }
                    postError(error, {
                        requestId: msg.requestId,
                        operation: msg.type,
                        code: 'languageModelFailed',
                    });
                } finally {
                    if (this.submoduleCommitMessageGenerationAbortControllers.get(submodulePath) === controller) {
                        this.submoduleCommitMessageGenerationAbortControllers.delete(submodulePath);
                    }
                }
                break;
            }

            case 'changes/submoduleCommit': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const message = msg.message.trim();
                if (!message) {
                    postMessage({
                        type: 'changes/submoduleCommitResult',
                        path: submodulePath,
                        status: CommitResultStatus.Failed,
                        ...createErrorPayload(new Error('Commit message cannot be empty.'), {
                            code: 'validationFailed',
                            operation: msg.type,
                            recoverable: true,
                        }),
                    });
                    return;
                }
                const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                postMessage({ type: 'changes/submoduleCommitResult', path: submodulePath, status: CommitResultStatus.Running });
                try {
                    switch (msg.mode) {
                        case CommitMode.Amend:
                            await runtimeSubmoduleWorktree.amendCommit(message, {});
                            break;
                        case CommitMode.CommitPush:
                            await runtimeSubmoduleWorktree.commit(message, {});
                            await pushWithRecovery(this.requireRuntimeSubmoduleRepository(submodulePath, context), runtimeSubmoduleWorktree);
                            break;
                        case CommitMode.CommitSync: {
                            const options = await pickPullOptions('Commit and Sync: pull strategy');
                            if (!options) {
                                postMessage({ type: 'changes/submoduleCommitResult', path: submodulePath, status: CommitResultStatus.Cancelled });
                                return;
                            }
                            await runtimeSubmoduleWorktree.commit(message, {});
                            await runtimeSubmoduleWorktree.pull(options);
                            await pushWithRecovery(this.requireRuntimeSubmoduleRepository(submodulePath, context), runtimeSubmoduleWorktree);
                            break;
                        }
                        default:
                            await runtimeSubmoduleWorktree.commit(message, {});
                            break;
                    }
                    postMessage({ type: 'changes/submoduleCommitResult', path: submodulePath, status: CommitResultStatus.Success });
                    await vscode.window.showInformationMessage(`Committed ${submodulePath} successfully.`);
                } catch (error) {
                    postMessage({
                        type: 'changes/submoduleCommitResult',
                        path: submodulePath,
                        status: CommitResultStatus.Failed,
                        ...createErrorPayload(error, {
                            code: 'gitOperationFailed',
                            operation: msg.type,
                            recoverable: true,
                        }),
                    });
                }
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleToolbarCommand': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.handleToolbarCommandForRepo(
                    msg.command,
                    {
                        repository: this.runtimeSubmoduleRepository(submodulePath, context),
                        worktree: this.runtimeSubmoduleWorktree(submodulePath, context),
                    },
                    context,
                );
                break;
            }

            case 'changes/openFile': {
                const uri = vscode.Uri.file(path.join(repoRoot(), msg.filePath));
                await vscode.commands.executeCommand('vscode.open', uri);
                break;
            }

            case 'changes/openSubmodule': {
                const submodulePath = await knownSubmodulePath(msg.filePath);
                const uri = vscode.Uri.file(path.join(repoRoot(), submodulePath));
                const choice = await vscode.window.showQuickPick(
                    ['Open in New Window', 'Open in Current Window'],
                    { placeHolder: 'Open submodule' },
                );
                if (!choice) { break; }
                await vscode.commands.executeCommand('vscode.openFolder', uri, choice === 'Open in New Window');
                break;
            }

            case 'changes/openMergeEditor': {
                await openRuntimeThreeWayMergeEditor(this.requireCurrentRuntimeWorktree(context), msg.filePath);
                break;
            }

            case 'changes/openFirstMergeEditor': {
                await this.openFirstMergeEditor(this.requireCurrentRuntimeWorktree(context));
                break;
            }

            case 'changes/openAllMergeEditors': {
                await this.openAllMergeEditors(this.requireCurrentRuntimeWorktree(context));
                break;
            }

            case 'changes/openDiff': {
                if (msg.isSubmodule) {
                    await openSubmoduleGitlinkDiff(this.requireCurrentRuntimeWorktree(context), msg);
                } else {
                    await openStatusDiff(repoRoot(), msg, {
                        repository: this.currentRuntimeRepository(context),
                        worktree: this.currentRuntimeWorktree(context),
                    });
                }
                break;
            }

            case 'changes/openSubmoduleDiff': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await openStatusDiff(this.requireRuntimeSubmoduleWorktree(submodulePath, context).path, msg, {
                    repository: this.runtimeSubmoduleRepository(submodulePath, context),
                    worktree: this.runtimeSubmoduleWorktree(submodulePath, context),
                });
                break;
            }

            case 'changes/submoduleOpenFile': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(repoRoot(), submodulePath, msg.filePath)));
                break;
            }

            case 'changes/submoduleStageFile': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).stage([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleStageFiles': {
                if (msg.filePaths.length === 0) { break; }
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).stage(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleUnstageFile': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).unstage([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleUnstageFiles': {
                if (msg.filePaths.length === 0) { break; }
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).unstage(msg.filePaths);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleDiscardFile': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const choice = await showModalWarningMessage(
                    `Discard unstaged changes in "${submodulePath}/${msg.filePath}"? This cannot be undone.`, 'Discard',
                );
                if (choice === 'Discard') {
                    await discardRuntimeFile(this.requireRuntimeSubmoduleWorktree(submodulePath, context), msg.filePath);
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/submoduleDiscardFiles': {
                if (msg.filePaths.length === 0) { break; }
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const count = msg.filePaths.length;
                const choice = await showModalWarningMessage(
                    `Discard unstaged changes in ${count} file${count === 1 ? '' : 's'} inside "${submodulePath}"? This cannot be undone.`,
                    'Discard',
                );
                if (choice === 'Discard') {
                    const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                    for (const filePath of msg.filePaths) {
                        await discardRuntimeFile(runtimeSubmoduleWorktree, filePath);
                    }
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/submoduleOpenMergeEditor': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await openRuntimeThreeWayMergeEditor(this.requireRuntimeSubmoduleWorktree(submodulePath, context), msg.filePath);
                break;
            }

            case 'changes/submoduleOpenFirstMergeEditor': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.openFirstMergeEditor(this.requireRuntimeSubmoduleWorktree(submodulePath, context));
                break;
            }

            case 'changes/submoduleOpenAllMergeEditors': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.openAllMergeEditors(this.requireRuntimeSubmoduleWorktree(submodulePath, context));
                break;
            }

            case 'changes/submoduleMarkResolved': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).markResolved([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleAcceptOurs': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).acceptOurs([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleAcceptTheirs': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).acceptTheirs([msg.filePath]);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/stash': {
                const options = await pickStashOptions();
                if (!options) { return; }
                await currentRuntimeWorktree().stash(msg.message, options);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/stashStaged':
                await currentRuntimeWorktree().stash(msg.message, { staged: true });
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/stashSelectedFiles': {
                if (msg.filePaths.length === 0) { break; }
                const message = msg.message?.trim();
                await currentRuntimeWorktree().stash(message, { includeUntracked: msg.includeUntracked, paths: msg.filePaths });
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/stashPop':
                await currentRuntimeWorktree().popStash(stashRef(msg.index), {});
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/stashApply':
                await currentRuntimeWorktree().applyStash(stashRef(msg.index), {});
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/stashDrop': {
                const choice = await showModalWarningMessage('Drop this stash entry? This cannot be undone.', 'Drop');
                if (choice === 'Drop') {
                    await currentRuntimeWorktree().dropStash(stashRef(msg.index));
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/getStashFiles': {
                const files = await currentRuntimeWorktree().getStashFiles(stashRef(msg.index));
                postMessage({
                    type: 'changes/stashFiles',
                    requestId: msg.requestId,
                    index: msg.index,
                    files: files.map((f) => ({ status: f.status, filePath: f.filePath, origPath: f.origPath })),
                });
                break;
            }

            case 'changes/openStashDiff': {
                await openStashDiff(msg, { repository: this.currentRuntimeRepository(context) });
                break;
            }

            case 'changes/submoduleStash':
            case 'changes/submoduleStashSelectedFiles':
            case 'changes/submoduleStashPop':
            case 'changes/submoduleStashApply':
            case 'changes/submoduleStashDrop':
            case 'changes/getSubmoduleStashFiles':
            case 'changes/openSubmoduleStashDiff': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const runtimeSubmoduleWorktree = () => this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                switch (msg.type) {
                    case 'changes/submoduleStash': {
                        const options = await pickStashOptions();
                        if (!options) { return; }
                        await runtimeSubmoduleWorktree().stash(msg.message, options);
                        await this.refreshAfterRepositoryUpdate();
                        break;
                    }
                    case 'changes/submoduleStashSelectedFiles': {
                        if (msg.filePaths.length === 0) { break; }
                        const message = msg.message?.trim();
                        await runtimeSubmoduleWorktree().stash(message, { includeUntracked: msg.includeUntracked, paths: msg.filePaths });
                        await this.refreshAfterRepositoryUpdate();
                        break;
                    }
                    case 'changes/submoduleStashPop':
                        await runtimeSubmoduleWorktree().popStash(stashRef(msg.index), {});
                        await this.refreshAfterRepositoryUpdate();
                        break;
                    case 'changes/submoduleStashApply':
                        await runtimeSubmoduleWorktree().applyStash(stashRef(msg.index), {});
                        await this.refreshAfterRepositoryUpdate();
                        break;
                    case 'changes/submoduleStashDrop': {
                        const choice = await showModalWarningMessage('Drop this submodule stash entry? This cannot be undone.', 'Drop');
                        if (choice === 'Drop') {
                            await runtimeSubmoduleWorktree().dropStash(stashRef(msg.index));
                            await this.refreshAfterRepositoryUpdate();
                        }
                        break;
                    }
                    case 'changes/getSubmoduleStashFiles': {
                        const files = await runtimeSubmoduleWorktree().getStashFiles(stashRef(msg.index));
                        postMessage({
                            type: 'changes/submoduleStashFiles',
                            requestId: msg.requestId,
                            path: submodulePath,
                            index: msg.index,
                            files: files.map((f) => ({ status: f.status, filePath: f.filePath, origPath: f.origPath })),
                        });
                        break;
                    }
                    case 'changes/openSubmoduleStashDiff':
                        await openStashDiff(
                            msg,
                            { repository: this.runtimeSubmoduleRepository(submodulePath, context) },
                        );
                        break;
                }
                break;
            }

            case 'changes/submoduleUpdate': {
                const submodulePath = await knownSubmodulePath(msg.path);
                await this.requireCurrentRuntimeRepository(context).updateSubmodule(submodulePath, { init: true, recursive: true });
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleUpdateAll': {
                const choice = await showModalWarningMessage(
                    'Update all submodules? This may initialize nested repositories and change working tree files.',
                    'Update All',
                );
                if (choice === 'Update All') {
                    const runtimeRepository = this.requireCurrentRuntimeRepository(context);
                    for (const submodule of await runtimeRepository.listSubmodules()) {
                        await runtimeRepository.updateSubmodule(submodule.path, { init: true, recursive: true });
                    }
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/submoduleStageAll': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).stageAll();
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleUnstageAll': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                await this.requireRuntimeSubmoduleWorktree(submodulePath, context).unstageAll();
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleDiscardAll': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const confirmed = await confirmTypedPhrase(
                    `Discard all changes inside "${submodulePath}"? This cannot be undone.`,
                    'DISCARD ALL',
                );
                if (confirmed) {
                    const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                    const status = await runtimeSubmoduleWorktree.getStatus();
                    const stagedPaths = status.staged.map((entry) => entry.filePath);
                    if (stagedPaths.length > 0) { await runtimeSubmoduleWorktree.unstage(stagedPaths); }
                    for (const entry of status.unstaged) {
                        await discardRuntimeFile(runtimeSubmoduleWorktree, entry.filePath);
                    }
                    await this.refreshAfterRepositoryUpdate();
                }
                break;
            }

            case 'changes/submoduleAcceptAllTheirs': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const choice = await showModalWarningMessage(
                    `Accept incoming changes for all conflicts inside "${submodulePath}"?`, 'Accept All Theirs',
                );
                if (choice !== 'Accept All Theirs') { break; }
                const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                const status = await runtimeSubmoduleWorktree.getStatus();
                const conflictPaths = status.conflicts.map((entry) => entry.filePath);
                await runtimeSubmoduleWorktree.acceptTheirs(conflictPaths);
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/getSubmoduleStatus': {
                const submodulePath = await knownSubmodulePath(msg.path);
                const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                const [status, stashPage] = await Promise.all([
                    runtimeSubmoduleWorktree.getStatus(),
                    runtimeSubmoduleWorktree.listStashes({ limit: Number.MAX_SAFE_INTEGER }),
                ]);
                postMessage({
                    type: 'changes/submoduleStatusData',
                    requestId: msg.requestId,
                    path: msg.path,
                    data: {
                        ...(runtimeSubmoduleWorktree.branch ? { currentBranch: runtimeSubmoduleWorktree.branch } : {}),
                        staged: status.staged.map(toStatusEntry),
                        unstaged: status.unstaged.map(toStatusEntry),
                        conflicts: status.conflicts.map(toStatusEntry),
                        conflictState: toProtocolConflictState(status.conflictState),
                        stashes: stashPage.items,
                    },
                });
                await this.postSubmoduleSquashMergeMessagePresetIfNeeded(msg.path, runtimeSubmoduleWorktree, context);
                break;
            }

            case 'changes/continueOp':
                if (msg.conflictState === ConflictState.Merge) {
                    await currentRuntimeWorktree().continueMerge();
                } else {
                    await currentRuntimeWorktree().continueRebase();
                }
                await this.refreshAfterRepositoryUpdate();
                break;

            case 'changes/abortOp': {
                if (msg.conflictState === ConflictState.Merge) {
                    await currentRuntimeWorktree().abortMerge();
                } else {
                    await currentRuntimeWorktree().abortRebase();
                }
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleContinueOp': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                if (msg.conflictState === ConflictState.Merge) {
                    await runtimeSubmoduleWorktree.continueMerge();
                } else {
                    await runtimeSubmoduleWorktree.continueRebase();
                }
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            case 'changes/submoduleAbortOp': {
                const submodulePath = await knownSubmodulePath(msg.submodulePath);
                const runtimeSubmoduleWorktree = this.requireRuntimeSubmoduleWorktree(submodulePath, context);
                if (msg.conflictState === ConflictState.Merge) {
                    await runtimeSubmoduleWorktree.abortMerge();
                } else {
                    await runtimeSubmoduleWorktree.abortRebase();
                }
                await this.refreshAfterRepositoryUpdate();
                break;
            }

            default:
                break;
        }
    }

    private async stageAllVisibleChanges(worktree: Worktree, context = this.repositories.currentContext): Promise<void> {
        const repositoryPaths = this.currentNestedRepositoryPaths(context);
        if (repositoryPaths.size === 0) {
            await worktree.stageAll();
            return;
        }
        const status = excludeNestedRepositoryChanges(await worktree.getStatus(), repositoryPaths);
        const filePaths = [...new Set([...status.unstaged, ...status.conflicts].map((entry) => entry.filePath))];
        if (filePaths.length > 0) { await worktree.stage(filePaths); }
    }

    private visibleStatus(status: GitStatus, context = this.repositories.currentContext): GitStatus {
        return excludeNestedRepositoryChanges(status, this.currentNestedRepositoryPaths(context));
    }

    private currentNestedRepositoryPaths(context = this.repositories.currentContext): ReadonlySet<string> {
        return context ? nestedRepositoryPaths(context, this.repositories.contexts) : new Set();
    }

    private currentRuntimeWorktree(context = this.repositories.currentContext): Worktree | undefined {
        try {
            return requireRuntimeLocator(this.runtimeRepositories, context).worktree();
        } catch {
            return undefined;
        }
    }

    private requireCurrentRuntimeWorktree(context = this.repositories.currentContext): Worktree {
        return requireRuntimeLocator(this.runtimeRepositories, context).worktree();
    }

    private currentRuntimeRepository(context = this.repositories.currentContext): RuntimeGitRepository | undefined {
        try {
            return requireRuntimeLocator(this.runtimeRepositories, context).repository();
        } catch {
            return undefined;
        }
    }

    private requireCurrentRuntimeRepository(context = this.repositories.currentContext): RuntimeGitRepository {
        return requireRuntimeLocator(this.runtimeRepositories, context).repository();
    }

    private requireCurrentRepoRoot(context = this.repositories.currentContext): string {
        if (!context) { throw new Error('Runtime repository context is required for this operation.'); }
        return context.cwd;
    }

    private runtimeSubmoduleWorktree(submodulePath: string, context = this.repositories.currentContext): Worktree | undefined {
        try {
            return requireRuntimeLocator(this.runtimeRepositories, context).submoduleWorktree(submodulePath);
        } catch {
            return undefined;
        }
    }

    private requireRuntimeSubmoduleWorktree(submodulePath: string, context = this.repositories.currentContext): Worktree {
        const worktree = this.runtimeSubmoduleWorktree(submodulePath, context);
        if (!worktree) {
            throw new Error(`Runtime Worktree is required for submodule "${submodulePath}".`);
        }
        return worktree;
    }

    private runtimeSubmoduleRepository(submodulePath: string, context = this.repositories.currentContext): RuntimeGitRepository | undefined {
        try {
            return requireRuntimeLocator(this.runtimeRepositories, context).submoduleRepository(submodulePath);
        } catch {
            return undefined;
        }
    }

    private requireRuntimeSubmoduleRepository(submodulePath: string, context = this.repositories.currentContext): RuntimeGitRepository {
        const repository = this.runtimeSubmoduleRepository(submodulePath, context);
        if (!repository) {
            throw new Error(`Runtime GitRepository is required for submodule "${submodulePath}".`);
        }
        return repository;
    }

    async handleToolbarCommand(command: ChangesToolbarCommand, context = this.repositories.currentContext): Promise<void> {
        if (await this.handleGlobalToolbarCommand(command)) { return; }
        if (!context) { throw new Error('Runtime repository context is required for this operation.'); }
        await this.handleToolbarCommandForRepo(command, undefined, context);
    }

    async handleToolbarCommandForRepo(command: ChangesToolbarCommand, runtimeTargets?: ToolbarRuntimeTargets, context = this.repositories.currentContext): Promise<void> {
        if (await this.handleGlobalToolbarCommand(command)) { return; }
        const trackOperation = (name: ChangesToolbarCommand, operation: () => Promise<OperationStatus | undefined>) => this.runTrackedToolbarOperation(name, operation, context);
        const canUseCurrentRuntime = runtimeTargets === undefined;
        if (canUseCurrentRuntime && !context) { throw new Error('Runtime repository context is required for this operation.'); }
        const runtimeRepository = runtimeTargets?.repository ?? (canUseCurrentRuntime ? this.currentRuntimeRepository(context) : undefined);
        const runtimeWorktree = runtimeTargets?.worktree ?? (canUseCurrentRuntime ? this.currentRuntimeWorktree(context) : undefined);
        const requireRuntimeRepository = () => {
            if (!runtimeRepository) { throw new Error('Runtime GitRepository is required for this git operation.'); }
            return runtimeRepository;
        };
        const requireRuntimeWorktree = () => {
            if (!runtimeWorktree) { throw new Error('Runtime Worktree is required for this git operation.'); }
            return runtimeWorktree;
        };
        switch (command) {
            case 'pull':
            case 'sync': {
                const options = await pickPullOptions(command === 'sync' ? 'Sync: pull strategy' : 'Pull strategy');
                if (!options) { return; }
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), async () => {
                        await requireRuntimeWorktree().pull(options);
                        if (command === 'sync') { return pushWithRecovery(requireRuntimeRepository(), requireRuntimeWorktree()); }
                    }, command === 'sync' ? 'Sync stopped with conflicts.' : 'Pull stopped with conflicts.'));
                return;
            }
            case 'push':
                await trackOperation(command, async () => {
                    return this.completePush(await pushWithRecovery(requireRuntimeRepository(), requireRuntimeWorktree()));
                });
                return;
            case 'fetch':
                await trackOperation(command, async () => {
                    const remote = await pickRemote('Fetch remote', requireRuntimeRepository());
                    if (!remote) { return undefined; }
                    await requireRuntimeRepository().fetch(remote, {});
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'fetchAll':
                await trackOperation(command, async () => {
                    await requireRuntimeRepository().fetchAll({});
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'pullRebase':
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () => requireRuntimeWorktree().pull({ strategy: PullStrategy.Rebase }), 'Pull with rebase stopped with conflicts.'));
                return;
            case 'pullFrom': {
                const ref = await pickRemoteBranch('Pull from remote branch', requireRuntimeRepository());
                if (!ref) { return; }
                const parsed = requireRemoteBranchName(ref);
                const options = await pickPullOptions(`Pull from "${ref}"`);
                if (!options) { return; }
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () =>
                        requireRuntimeWorktree().pull({ ...options, remote: parsed.remote, branch: parsed.branchName }),
                    'Pull from remote stopped with conflicts.'));
                return;
            }
            case 'pushForce':
                await trackOperation(command, async () => {
                    await requireRuntimeWorktree().push(undefined, { forceWithLease: true });
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'pushTo':
                await trackOperation(command, async () => {
                    const branch = await currentLocalBranchName(requireRuntimeRepository());
                    if (!branch || branch === 'HEAD') { throw new Error('No local branch is checked out.'); }
                    const remote = await pickRemote('Push branch to remote', requireRuntimeRepository());
                    if (!remote) { return undefined; }
                    await requireRuntimeWorktree().pushBranch(remote, branch, {});
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'pushToForce':
                await trackOperation(command, async () => {
                    const branch = await currentLocalBranchName(requireRuntimeRepository());
                    if (!branch || branch === 'HEAD') { throw new Error('No local branch is checked out.'); }
                    const remote = await pickRemote('Force push branch to remote', requireRuntimeRepository());
                    if (!remote) { return undefined; }
                    await requireRuntimeWorktree().pushBranch(remote, branch, { forceWithLease: true });
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'fetchPrune':
                await trackOperation(command, async () => {
                    const remote = await pickRemote('Fetch and prune remote', requireRuntimeRepository());
                    if (!remote) { return undefined; }
                    await requireRuntimeRepository().pruneRemote(remote);
                    await requireRuntimeRepository().fetch(remote, { prune: true });
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'checkout': {
                const repository = requireRuntimeRepository();
                const branch = await pickBranch('Checkout branch', repository);
                if (!branch) { return; }
                const branchInfo = (await repository.listBranches()).find((candidate) => candidate.name === branch);
                await new CheckoutBranchUseCase().execute(repository, requireRuntimeWorktree(), { branch, isRemote: branchInfo?.isRemote ?? false });
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'undoLastCommit': {
                const choice = await showModalWarningMessage('Undo the last commit and keep its changes staged?', 'Undo Commit');
                if (choice !== 'Undo Commit') { return; }
                await requireRuntimeWorktree().undoLastCommit(ResetMode.Soft);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'abortRebase': {
                const choice = await showModalWarningMessage('Abort the current rebase?', 'Abort Rebase');
                if (choice !== 'Abort Rebase') { return; }
                await requireRuntimeWorktree().abortRebase();
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'mergeBranch': {
                const branch = await pickBranch('Merge branch', requireRuntimeRepository());
                if (!branch) { return; }
                const options = await pickMergeOptions(branch, this.extensionUri, signal => this.generateSquashMessage.execute(requireRuntimeRepository(), requireRuntimeWorktree(), branch, signal));
                if (!options) { return; }
                const worktree = requireRuntimeWorktree();
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(worktree, () => mergeWithProgress(worktree, branch, options), 'Merge stopped with conflicts.'));
                return;
            }
            case 'rebaseBranch': {
                const branch = await pickBranch('Rebase current branch onto', requireRuntimeRepository());
                if (!branch) { return; }
                const options = await pickRebaseOptions(branch);
                if (!options) { return; }
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () => requireRuntimeWorktree().rebase(branch, undefined, options), 'Rebase stopped with conflicts.'));
                return;
            }
            case 'createBranch': {
                const branch = await inputBranchName('Create branch');
                if (!branch) { return; }
                await requireRuntimeWorktree().checkoutNewBranch(branch, undefined);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'createBranchFrom': {
                const branch = await inputBranchName('Create branch');
                if (!branch) { return; }
                const startPoint = await pickRef('Create branch from', requireRuntimeRepository());
                if (!startPoint) { return; }
                await requireRuntimeWorktree().checkoutNewBranch(branch, startPoint);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'renameBranch': {
                const current = await currentLocalBranchName(requireRuntimeRepository());
                const oldName = await pickLocalBranch('Rename branch', requireRuntimeRepository(), current);
                if (!oldName) { return; }
                const newName = await inputText('New branch name', oldName);
                if (!newName || newName === oldName) { return; }
                await requireRuntimeRepository().renameBranch(oldName, newName);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'deleteBranch': {
                const branch = await pickLocalBranch('Delete branch', requireRuntimeRepository());
                if (!branch) { return; }
                const choice = await showModalWarningMessage(`Delete branch "${branch}"?`, 'Delete');
                if (choice !== 'Delete') { return; }
                await requireRuntimeRepository().deleteBranch(branch, false);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'deleteRemoteBranch': {
                await trackOperation(command, async () => {
                    const selected = await pickRemoteBranch('Delete remote branch', requireRuntimeRepository());
                    if (!selected) { return undefined; }
                    const parsed = requireRemoteBranchName(selected);
                    const choice = await showModalWarningMessage(`Delete remote branch "${selected}"?`, 'Delete');
                    if (choice !== 'Delete') { return undefined; }
                    await requireRuntimeRepository().deleteRemoteBranch(parsed.remote, parsed.branchName);
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            }
            case 'publishBranch': {
                await trackOperation(command, async () => {
                    return this.completePush(await pushWithRecovery(requireRuntimeRepository(), requireRuntimeWorktree()));
                });
                return;
            }
            case 'addRemote': {
                const name = await inputText('Remote name');
                if (!name) { return; }
                const url = await inputText('Remote URL');
                if (!url) { return; }
                await requireRuntimeRepository().addRemote(name, url);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'removeRemote': {
                const remote = await pickRemote('Remove remote', requireRuntimeRepository());
                if (!remote) { return; }
                const choice = await showModalWarningMessage(`Remove remote "${remote}"?`, 'Remove');
                if (choice !== 'Remove') { return; }
                await requireRuntimeRepository().removeRemote(remote);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'stash': {
                const options = await pickStashOptions();
                if (!options) { return; }
                await trackOperation(command, async () => {
                    await requireRuntimeWorktree().stash(undefined, options);
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            }
            case 'stashIncludeUntracked':
                await trackOperation(command, async () => {
                    await requireRuntimeWorktree().stash(undefined, { includeUntracked: true });
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'stashStaged':
                await trackOperation(command, async () => {
                    await requireRuntimeWorktree().stash(undefined, { staged: true });
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            case 'applyLatestStash':
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () => requireRuntimeWorktree().applyStash(stashRef(0), {}), 'Apply stash stopped with conflicts.'));
                return;
            case 'applyStash': {
                const index = await pickStash('Apply stash', requireRuntimeWorktree());
                if (index === undefined) { return; }
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () => requireRuntimeWorktree().applyStash(stashRef(index), {}), 'Apply stash stopped with conflicts.'));
                return;
            }
            case 'popLatestStash':
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () => popRuntimeStashWithLocalChangesHint(requireRuntimeWorktree(), stashRef(0)), 'Pop stash stopped with conflicts.'));
                return;
            case 'popStash': {
                const index = await pickStash('Pop stash', requireRuntimeWorktree());
                if (index === undefined) { return; }
                await trackOperation(command, () =>
                    this.runRepositoryMutationWithConflictNotice(requireRuntimeWorktree(), () => popRuntimeStashWithLocalChangesHint(requireRuntimeWorktree(), stashRef(index)), 'Pop stash stopped with conflicts.'));
                return;
            }
            case 'dropStash': {
                const index = await pickStash('Drop stash', requireRuntimeWorktree());
                if (index === undefined) { return; }
                const choice = await showModalWarningMessage(`Drop stash@{${index}}? This cannot be undone.`, 'Drop');
                if (choice !== 'Drop') { return; }
                await requireRuntimeWorktree().dropStash(stashRef(index));
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'dropAllStashes': {
                const confirmed = await confirmTypedPhrase('Drop all stashes? This cannot be undone.', 'DROP ALL STASHES');
                if (!confirmed) { return; }
                await requireRuntimeWorktree().clearStashes();
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'viewStash': {
                const index = await pickStash('View stash', requireRuntimeWorktree());
                if (index === undefined) { return; }
                const stash = stashRef(index);
                const content = await requireRuntimeWorktree().getStashSummary(stash);
                const document = await vscode.workspace.openTextDocument({
                    content: content || stash,
                    language: 'plaintext',
                });
                await vscode.window.showTextDocument(document);
                return;
            }
            case 'createTag': {
                const tag = await inputText('Create tag');
                if (!tag) { return; }
                await requireRuntimeRepository().createTag(tag, 'HEAD', undefined);
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'deleteTag': {
                const tag = await pickTag('Delete tag', requireRuntimeRepository());
                if (!tag) { return; }
                if (!await deleteTag(requireRuntimeRepository(), requireRuntimeWorktree(), tag, TagDeletionScope.Local)) { return; }
                await this.refreshAfterRepositoryUpdate();
                return;
            }
            case 'deleteRemoteTag': {
                const tag = await pickTag('Delete remote tag', requireRuntimeRepository());
                if (!tag) { return; }
                await trackOperation(command, async () => {
                    const changed = await deleteTag(requireRuntimeRepository(), requireRuntimeWorktree(), tag, TagDeletionScope.Remote);
                    if (!changed) { return OperationStatus.Cancelled; }
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            }
            case 'pushTags': {
                await trackOperation(command, async () => {
                    const remote = await pickRemote('Push tags to remote', requireRuntimeRepository());
                    if (!remote) { return undefined; }
                    await requireRuntimeWorktree().pushTags(remote, {});
                    await this.refreshAfterRepositoryUpdate();
                    return undefined;
                });
                return;
            }
        }
    }

    private async handleGlobalToolbarCommand(command: ChangesToolbarCommand): Promise<boolean> {
        if (command === 'openGraph') {
            await vscode.commands.executeCommand('lookGit.graphView.focus');
            return true;
        }
        if (command === 'showGitOutput') {
            await vscode.commands.executeCommand('workbench.action.output.toggleOutput');
            return true;
        }
        return false;
    }

    private async openAllMergeEditors(worktree: Worktree): Promise<void> {
        const status = await worktree.getStatus();
        await openAllRuntimeThreeWayMergeEditors(worktree, status.conflicts.filter((entry) => !entry.isSubmodule).map((entry) => entry.filePath));
    }

    private async openFirstMergeEditor(worktree: Worktree): Promise<void> {
        const status = await worktree.getStatus();
        const conflict = status.conflicts.find((entry) => !entry.isSubmodule);
        if (!conflict) {
            await vscode.window.showInformationMessage('No conflicts to open.');
            return;
        }
        await openRuntimeThreeWayMergeEditor(worktree, conflict.filePath);
    }

    private async runTrackedToolbarOperation(
        command: ChangesToolbarCommand,
        operation: () => Promise<OperationStatus | undefined>,
        context = this.repositories.currentContext,
    ): Promise<void> {
        const operationId = this.nextOperationId();
        this.postChangesOperation({
            operationId,
            status: OperationStatus.Running,
            command,
        }, context);
        try {
            const status = await operation();
            this.postChangesOperation({
                operationId,
                status: status ?? OperationStatus.Success,
                command,
            }, context);
        } catch (error) {
            this.postChangesOperation({
                operationId,
                status: isAbortError(error) ? OperationStatus.Cancelled : OperationStatus.Failed,
                command,
            }, context);
            if (isAbortError(error)) { return; }
            throw error;
        }
    }

    private async postSubmoduleSquashMergeMessagePresetIfNeeded(path: string, worktree: Worktree, context = this.repositories.currentContext): Promise<void> {
        const message = await worktree.getSquashMergeMessage();
        if (context?.id !== this.repositories.currentContext?.id) { return; }
        if (!message) {
            this.submoduleSquashMessagePresetByWorktreeId.delete(worktree.worktreeId);
            return;
        }
        if (this.submoduleSquashMessagePresetByWorktreeId.get(worktree.worktreeId) === message) { return; }
        this.submoduleSquashMessagePresetByWorktreeId.set(worktree.worktreeId, message);
        this.postMessage({
            type: 'changes/submoduleCommitMessagePreset',
            path,
            presetId: `submodule-squash-merge-${++this.submoduleCommitMessagePresetSequence}`,
            message,
        });
    }

    private async runRepositoryMutationWithConflictNotice(
        worktree: Worktree,
        mutation: () => Promise<void | GitPushOutcome>,
        conflictMessage: string,
    ): Promise<OperationStatus | undefined> {
        const existingConflicts = await conflictFileSet(worktree);
        try {
            const outcome = await mutation();
            await this.refreshAfterRepositoryUpdate();
            if (await this.notifyNewConflicts(worktree, existingConflicts, conflictMessage)) {
                return OperationStatus.Conflict;
            }
            return outcome === undefined ? undefined : pushOperationStatus(outcome);
        } catch (error) {
            if (await this.refreshAndNotifyNewConflicts(worktree, existingConflicts, conflictMessage)) { return OperationStatus.Conflict; }
            throw error;
        }
    }

    private async refreshAndNotifyNewConflicts(
        worktree: Worktree,
        existingConflicts: ReadonlySet<string>,
        message: string,
    ): Promise<boolean> {
        await this.refresh();
        const didNotify = await this.notifyNewConflicts(worktree, existingConflicts, message);
        if (didNotify) {
            await this.onRepositoryUpdated();
        }
        return didNotify;
    }

    private async notifyNewConflicts(
        worktree: Worktree,
        existingConflicts: ReadonlySet<string>,
        message: string,
    ): Promise<boolean> {
        const status = await worktree.getStatus();
        const conflictPaths = status.conflicts.map((entry) => entry.filePath);
        if (!hasNewConflicts(conflictPaths, existingConflicts)) { return false; }
        await notifyRuntimeConflictsDetected(
            worktree,
            message,
            conflictPaths,
            status.conflicts.filter((entry) => !entry.isSubmodule).map((entry) => entry.filePath),
        );
        return true;
    }

    private async refreshAfterRepositoryUpdate(): Promise<void> {
        await this.refresh();
        void this.onRepositoryUpdated().catch((error: unknown) => {
            this.postChangesError(error, {
                operation: 'changes/repositoryRefresh',
                code: 'refreshFailed',
            });
        });
    }

    private async completePush(outcome: GitPushOutcome): Promise<OperationStatus | undefined> {
        if (outcome === GitPushOutcome.Delegated) { return OperationStatus.Delegated; }
        await this.refreshAfterRepositoryUpdate();
        return pushOperationStatus(outcome);
    }

    private postChangesError(
        error: unknown,
        options: { readonly requestId?: RequestId; readonly operation: string; readonly code: ErrorCode },
        context: RepoContext | null | undefined = this.repositories.currentContext,
    ): void {
        const payload = createErrorPayload(error, {
            code: options.code,
            operation: options.operation,
            recoverable: true,
        });
        appendErrorToOutput(payload.error, 'changes');
        this.postForContext({
            type: 'changes/error',
            requestId: options.requestId,
            ...payload,
        }, context);
    }

    private postForContext(message: ChangesExtensionToWebviewMessage, context: RepoContext | null | undefined): void {
        if (context?.id !== this.repositories.currentContext?.id) { return; }
        this.postMessage(message);
    }

    private postChangesOperation(operation: Omit<ChangesOperationStatusPush, 'type'>, context = this.repositories.currentContext): void {
        this.postForContext({
            type: 'changes/operationStatus',
            ...operation,
            actions: operation.actions ?? operationActionsForStatus(operation.status),
        }, context);
    }

    private nextOperationId(): string {
        this.operationSequence += 1;
        return `changes-op-${this.operationSequence}`;
    }

    private async requireKnownSubmodulePath(requestedPath: string, context = this.repositories.currentContext, knownSubmodulePaths = this.knownSubmodulePaths): Promise<string> {
        if (knownSubmodulePaths) {
            if (!knownSubmodulePaths.has(requestedPath)) {
                throw new Error(`Unknown submodule path: ${requestedPath}`);
            }
            return requestedPath;
        }
        const submodulePaths = new Set((await this.requireCurrentRuntimeRepository(context).listSubmodules()).map((submodule) => submodule.path));
        if (context?.id === this.repositories.currentContext?.id) { this.knownSubmodulePaths = submodulePaths; }
        if (!submodulePaths.has(requestedPath)) {
            throw new Error(`Unknown submodule path: ${requestedPath}`);
        }
        return requestedPath;
    }
}

async function updateChangesViewContexts(viewMode: ChangesViewPreference, sortMode: ChangesSortPreference | undefined): Promise<void> {
    const viewAsTree = viewMode === 'tree';
    await vscode.commands.executeCommand('setContext', 'lookGit.viewAsTree', viewAsTree);
    await vscode.commands.executeCommand('setContext', 'lookGit.changesViewAsTree', viewAsTree);
    await vscode.commands.executeCommand('setContext', 'lookGit.changesViewMode', viewMode);
    if (sortMode) {
        await vscode.commands.executeCommand('setContext', 'lookGit.changesSortMode', sortMode);
    }
}

function requestIdOf(msg: ChangesWebviewToExtensionMessage): RequestId | undefined {
    return 'requestId' in msg ? msg.requestId : undefined;
}

function errorCodeFor(msg: ChangesWebviewToExtensionMessage): ErrorCode {
    switch (msg.type) {
        case 'changes/openFile':
        case 'changes/openSubmodule':
        case 'changes/openMergeEditor':
        case 'changes/openFirstMergeEditor':
        case 'changes/openAllMergeEditors':
        case 'changes/openDiff':
        case 'changes/openSubmoduleDiff':
        case 'changes/submoduleOpenFile':
        case 'changes/submoduleOpenMergeEditor':
        case 'changes/submoduleOpenFirstMergeEditor':
        case 'changes/submoduleOpenAllMergeEditors':
        case 'changes/openSubmoduleStashDiff':
        case 'changes/openStashDiff':
            return 'vscodeCommandFailed';
        case 'changes/generateCommitMessage':
        case 'changes/generateSubmoduleCommitMessage':
            return 'languageModelFailed';
        case 'changes/commit':
        case 'changes/submoduleCommit':
            return 'gitOperationFailed';
        default:
            return 'gitOperationFailed';
    }
}

async function conflictFileSet(worktree: Worktree): Promise<ReadonlySet<string>> {
    try {
        const status = await worktree.getStatus();
        return new Set(status.conflicts.map((entry) => entry.filePath));
    } catch {
        return new Set();
    }
}

function hasNewConflicts(conflictPaths: readonly string[], existingConflicts: ReadonlySet<string>): boolean {
    return conflictPaths.some((filePath) => !existingConflicts.has(filePath));
}

async function popRuntimeStashWithLocalChangesHint(worktree: Worktree, stash: string): Promise<void> {
    try {
        await worktree.popStash(stash, {});
    } catch (error) {
        if (!isLocalChangesWouldBeOverwrittenError(error)) { throw error; }
        throw Object.assign(new Error('Stash pop could not be applied because local changes would be overwritten. Commit, stash, or discard your local changes, then try again.'), {
            stderr: errorText(error),
        });
    }
}

function isLocalChangesWouldBeOverwrittenError(error: unknown): boolean {
    const text = errorText(error).toLowerCase();
    return text.includes('your local changes to the following files would be overwritten')
        || text.includes('please commit your changes or stash them before you merge')
        || text.includes('would be overwritten by merge');
}

function errorText(error: unknown): string {
    return [
        error instanceof Error ? error.message : String(error),
        stringProperty(error, 'stdout'),
        stringProperty(error, 'stderr'),
    ].filter((part) => part.length > 0).join('\n');
}

function stringProperty(error: unknown, propertyName: 'stdout' | 'stderr'): string {
    if (typeof error !== 'object' || error === null) { return ''; }
    const value = (error as Record<string, unknown>)[propertyName];
    return typeof value === 'string' ? value : '';
}

interface StatusDiffInput {
    readonly filePath: string;
    readonly origPath?: string;
    readonly isStaged: boolean;
    readonly indexStatus: string;
    readonly workTreeStatus: string;
}

async function openStatusDiff(cwd: string, msg: StatusDiffInput, runtimeTargets?: DiffRuntimeTargets): Promise<void> {
    const filePath = path.join(cwd, msg.filePath);
    const fileUri = vscode.Uri.file(filePath);
    const baseName = path.basename(msg.filePath);
    const status = msg.isStaged ? msg.indexStatus : msg.workTreeStatus;
    const basePath = isRenameLikeStatus(status) ? msg.origPath ?? msg.filePath : msg.filePath;
    const baseRef = msg.isStaged ? 'HEAD' : ':';
    const emptyUri = emptyDiffUri('working-tree', filePath, 'empty');

    let left: vscode.Uri;
    let right: vscode.Uri;
    let title: string;

    if (isAddedStatus(status)) {
        left = emptyUri;
        right = msg.isStaged
            ? await gitContentUri(msg.filePath, ':', `${baseName} index`, runtimeTargets)
            : fileUri;
        title = `${baseName} (Added)`;
    } else if (isDeletedStatus(status)) {
        left = await gitContentUri(basePath, baseRef, `${baseName} base`, runtimeTargets);
        right = emptyUri;
        title = `${baseName} (Deleted)`;
    } else {
        left = await gitContentUri(basePath, baseRef, `${baseName} base`, runtimeTargets);
        right = msg.isStaged
            ? await gitContentUri(msg.filePath, ':', `${baseName} index`, runtimeTargets)
            : fileUri;
        title = `${baseName} (${msg.isStaged ? 'Staged' : 'Working Tree'})`;
    }
    await vscode.commands.executeCommand('vscode.diff', left, right, title);
}

async function openSubmoduleGitlinkDiff(worktree: Worktree, msg: StatusDiffInput): Promise<void> {
    const diff = msg.isStaged
        ? await worktree.getIndexDiff([msg.filePath])
        : await worktree.getWorkingTreeDiff([msg.filePath]);
    await openReadonlyDiffDocument(`${path.basename(msg.filePath)} submodule gitlink`, diff.trimEnd() || `No submodule gitlink changes for ${msg.filePath}.\n`);
}

interface StashDiffInput {
    readonly filePath: string;
    readonly origPath?: string;
    readonly index: number;
    readonly status: string;
}

async function openStashDiff(msg: StashDiffInput, runtimeTargets?: DiffRuntimeTargets): Promise<void> {
    const emptyUri = emptyDiffUri('stash', msg.filePath, 'empty');
    const stashRef = `stash@{${msg.index}}`;
    const basePath = isRenameLikeStatus(msg.status) ? msg.origPath ?? msg.filePath : msg.filePath;
    const left = isAddedStatus(msg.status)
        ? emptyUri
        : await gitContentUri(basePath, `${stashRef}^`, `${path.basename(basePath)} stash parent`, runtimeTargets);
    const right = isDeletedStatus(msg.status)
        ? emptyUri
        : await gitContentUriFromRefs(
            msg.filePath,
            isAddedStatus(msg.status) ? [stashRef, `${stashRef}^3`] : [stashRef],
            `${path.basename(msg.filePath)} stash`,
            runtimeTargets,
        );
    await vscode.commands.executeCommand(
        'vscode.diff',
        left,
        right,
        `${path.basename(msg.filePath)} (Stash ${msg.index})`,
    );
}

async function gitContentUri(
    filePath: string,
    ref: string,
    title: string,
    runtimeTargets?: DiffRuntimeTargets,
): Promise<vscode.Uri> {
    const content = await gitContent(filePath, ref, runtimeTargets);
    const cwd = runtimeTargets?.worktree?.path ?? runtimeTargets?.repository?.cwd;
    if (!cwd) { throw new Error('Runtime repository context is required to read Git file contents.'); }
    return gitBlobUri(ref, path.join(cwd, filePath), title, content);
}

async function gitContent(
    filePath: string,
    ref: string,
    runtimeTargets?: DiffRuntimeTargets,
): Promise<Uint8Array> {
    if (ref === ':' && runtimeTargets?.worktree) {
        return runtimeTargets.worktree.getFileFromIndex(filePath);
    }
    if (ref !== ':' && runtimeTargets?.repository) {
        return runtimeTargets.repository.getFileAtRevision(filePath, ref);
    }
    throw new Error(`Runtime ${ref === ':' ? 'Worktree' : 'GitRepository'} is required to read "${filePath}".`);
}

async function gitContentUriFromRefs(
    filePath: string,
    refs: readonly string[],
    title: string,
    runtimeTargets?: DiffRuntimeTargets,
): Promise<vscode.Uri> {
    let lastError: unknown;
    for (const ref of refs) {
        try {
            return await gitContentUri(filePath, ref, title, runtimeTargets);
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError instanceof Error ? lastError : new Error(`Could not read ${filePath}.`);
}

async function discardRuntimeFile(worktree: Worktree, filePath: string): Promise<void> {
    try {
        await worktree.discard([filePath]);
    } catch {
        await worktree.cleanUntracked([filePath], { force: true });
    }
}

function toStatusEntry(entry: GitStatusEntry): StatusEntry {
    return {
        indexStatus: entry.indexStatus,
        workTreeStatus: entry.workTreeStatus,
        filePath: entry.filePath,
        origPath: entry.origPath,
        isSubmodule: entry.isSubmodule,
    };
}

function isAddedStatus(status: string): boolean {
    return status === 'A' || status === '?';
}

function isDeletedStatus(status: string): boolean {
    return status === 'D';
}

function isRenameLikeStatus(status: string): boolean {
    return status === 'R' || status === 'C';
}

function stashRef(index: number): string {
    return `stash@{${index}}`;
}

export function buildStatusData(
    status: GitStatus,
    stashes: readonly GitStash[],
    submodules: readonly GitSubmodule[] = [],
    currentBranch?: string,
): { type: 'changes/statusData'; data: StatusData } {
    const dirtySubmodulePaths = new Set(
        [...status.staged, ...status.unstaged, ...status.conflicts]
            .filter((entry) => entry.isSubmodule)
            .map((entry) => entry.filePath),
    );
    const submoduleStatusByPath = new Map(submodules.map((submodule) => {
        const protocolStatus = toProtocolSubmoduleStatus(submodule.status);
        return [
            submodule.path,
            protocolStatus === SubmoduleStatus.Clean && dirtySubmodulePaths.has(submodule.path) ? SubmoduleStatus.Dirty : protocolStatus,
        ];
    }));
    const toEntry = (e: typeof status.staged[number]): StatusEntry => ({
        indexStatus: e.indexStatus,
        workTreeStatus: e.workTreeStatus,
        filePath: e.filePath,
        origPath: e.origPath,
        isSubmodule: e.isSubmodule,
        submoduleStatus: e.isSubmodule ? submoduleStatusByPath.get(e.filePath) : undefined,
    });

    return {
        type: 'changes/statusData',
        data: {
            repositoryState: RepositoryState.Available,
            ...(currentBranch ? { currentBranch } : {}),
            staged: status.staged.map(toEntry),
            unstaged: status.unstaged.map(toEntry),
            conflicts: status.conflicts.map(toEntry),
            conflictState: toProtocolConflictState(status.conflictState),
            stashes: stashes.map((s) => ({ index: s.index, message: s.message })),
            submodules: submodules.map((s) => ({
                path: s.path,
                name: s.path.split('/').pop() ?? s.path,
                status: submoduleStatusByPath.get(s.path) ?? toProtocolSubmoduleStatus(s.status),
            })),
        },
    };
}

export function emptyStatusData(): { type: 'changes/statusData'; data: StatusData } {
    return {
        type: 'changes/statusData',
        data: {
            repositoryState: RepositoryState.Missing,
            staged: [],
            unstaged: [],
            conflicts: [],
            conflictState: ConflictState.None,
            stashes: [],
            submodules: [],
        },
    };
}

function toProtocolConflictState(state: 'none' | 'merge' | 'rebase'): ConflictState {
    switch (state) {
        case 'merge': return ConflictState.Merge;
        case 'rebase': return ConflictState.Rebase;
        default: return ConflictState.None;
    }
}
