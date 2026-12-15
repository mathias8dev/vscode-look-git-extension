import * as vscode from 'vscode';
import type { RepositoryContextAccessor } from '@extension/repositories/repository-selection-store';
import type { ChangesExtensionToWebviewMessage, ChangesOperationStatusPush, ChangesSortPreference, ChangesToolbarCommand, ChangesViewPreference, ChangesWebviewToExtensionMessage, RepoContextChangedPush, RepoNavigationStartedPush } from '@protocol/changes/messages';
import { CommitMode, type ChangesContextTarget, type StatusData } from '@protocol/changes/types';
import type { RepositoriesChangedPush, RepositoryNavigationMessage } from '@protocol/shared/repo';
import type { RepoContext } from '@core/git/domain/repo-context';
import { ChangesMessageRouter, buildStatusData, emptyStatusData } from '@extension/messaging/changes-message-router';
import type { GitStatus } from '@core/git/domain/git-status';
import type { RepositoryRegistry } from '@extension/repositories/repository-registry';
import { OperationStatus } from '@protocol/shared/operation';
import { createErrorPayload, isAbortError } from '@extension/messaging/error-serialization';
import { getWebviewHtml } from '@extension/views/webview-html';
import { GetRuntimeChangesStatusUseCase, type RuntimeChangesStatusResult } from '@application/usecases/changes/get-runtime-changes-status';
import { GenerateCommitMessageUseCase } from '@application/usecases/changes/generate-commit-message';
import { CreateChangesPatchResultKind, type CreateChangesPatchResult, type CreateChangesPatchUseCase } from '@application/usecases/changes/create-changes-patch';
import { ApplyPatchMode, ApplyPatchResultKind, ApplyPatchUseCase } from '@application/usecases/changes/apply-patch';
import type { Worktree } from '@application/ports/git-topology';
import { ExplainSelectedChangesUseCase, type ExplainSelectedChangesInput } from '@application/usecases/changes/explain-selected-changes';
import { VscodeLanguageModelCommitMessageGenerator } from '@extension/adapters/vscode/vscode-language-model-commit-message-generator';
import { VscodeLanguageModelDiffExplainer } from '@extension/adapters/vscode/vscode-language-model-diff-explainer';
import { defaultCreateChangesPatch } from '@extension/adapters/vscode/default-create-changes-patch';
import { toSerializedRepoContext } from '@extension/mapping/to-protocol';
import { requireRuntimeLocator } from '@extension/repositories/runtime-repository-locator';
import { openDiffExplanationDocument, showDiffExplanationError } from '@extension/utils/diff-explanation-document';
import { notifyRuntimeConflictsDetected } from '@extension/utils/runtime-merge-editor';
import { operationActionsForStatus } from '@extension/utils/operation-feedback';
import { withCancellationSignal } from '@extension/utils/vscode-cancellation';
import { webviewFontSizeMessage } from '@extension/views/webview-font';
import { statusDataEqual } from '@protocol/shared/protocol-data-equality';
import { excludeNestedRepositoryChanges, nestedRepositoryPaths } from '@extension/repositories/nested-repository-boundaries';
import { DISTINCT_MESSAGE_LAST_VALUE_ONLY, DistinctMessagePoster } from '@extension/messaging/distinct-message-poster';

const APPLY_PATCH_FROM_CLIPBOARD = 'From Clipboard';
const APPLY_PATCH_FROM_FILE = 'From File...';
const APPLY_PATCH_TO_WORKING_TREE = 'Apply to Working Tree';
const APPLY_PATCH_AND_STAGE = 'Apply and Stage';
const ACTIVE_STATUS_DATA_KEY = 'active';

enum ChangesCommandScope {
    ActiveRepository,
    Submodule,
}

enum ChangesCommandKind {
    Toolbar,
    StageAll,
    UnstageAll,
    DiscardAll,
    FocusCommit,
    StageAllThenFocusCommit,
}

interface ChangesCommandDescriptor {
    readonly id: string;
    readonly scope: ChangesCommandScope;
    readonly kind: ChangesCommandKind;
    readonly toolbarCommand: ChangesToolbarCommand | undefined;
}

interface ChangesCommitComposerCommandDescriptor {
    readonly id: string;
    readonly mode: CommitMode;
}

enum ChangesSelectionCommandKind {
    Stage,
    Unstage,
    Stash,
    ExplainDiff,
    CreatePatch,
    Discard,
}

interface ChangesSelectionCommandDescriptor {
    readonly id: string;
    readonly kind: ChangesSelectionCommandKind;
}

const SHARED_TOOLBAR_COMMANDS: readonly ChangesToolbarCommand[] = [
    'pull',
    'push',
    'checkout',
    'fetch',
    'sync',
    'pullRebase',
    'pullFrom',
    'pushForce',
    'pushTo',
    'pushToForce',
    'fetchPrune',
    'fetchAll',
    'undoLastCommit',
    'abortRebase',
    'mergeBranch',
    'rebaseBranch',
    'createBranch',
    'createBranchFrom',
    'renameBranch',
    'deleteBranch',
    'deleteRemoteBranch',
    'publishBranch',
    'addRemote',
    'removeRemote',
    'stash',
    'stashIncludeUntracked',
    'stashStaged',
    'applyLatestStash',
    'applyStash',
    'popLatestStash',
    'popStash',
    'dropStash',
    'dropAllStashes',
    'viewStash',
    'createTag',
    'deleteTag',
    'deleteRemoteTag',
    'pushTags',
    'showGitOutput',
];

const REPOSITORY_TOOLBAR_COMMANDS: readonly ChangesToolbarCommand[] = ['openGraph', 'applyPatch', ...SHARED_TOOLBAR_COMMANDS];
const SUBMODULE_TOOLBAR_COMMANDS = SHARED_TOOLBAR_COMMANDS;

const CHANGES_VIEW_COMMANDS: readonly { readonly ids: readonly string[]; readonly viewMode: ChangesViewPreference }[] = [
    { ids: ['lookGit.changes.viewAsList', 'lookGit.changes.viewAsListChecked'], viewMode: 'list' },
    { ids: ['lookGit.changes.viewAsTree', 'lookGit.changes.viewAsTreeChecked'], viewMode: 'tree' },
];

const CHANGES_SORT_COMMANDS: readonly { readonly ids: readonly string[]; readonly sortMode: ChangesSortPreference }[] = [
    { ids: ['lookGit.changes.sortByPath', 'lookGit.changes.sortByPathChecked'], sortMode: 'path' },
    { ids: ['lookGit.changes.sortByName', 'lookGit.changes.sortByNameChecked'], sortMode: 'name' },
    { ids: ['lookGit.changes.sortByStatus', 'lookGit.changes.sortByStatusChecked'], sortMode: 'status' },
    { ids: ['lookGit.changes.sortByExtension', 'lookGit.changes.sortByExtensionChecked'], sortMode: 'extension' },
];

const CHANGES_NATIVE_COMMANDS: readonly ChangesCommandDescriptor[] = [
    ...REPOSITORY_TOOLBAR_COMMANDS.map((command) => toolbarDescriptor(ChangesCommandScope.ActiveRepository, command)),
    descriptor(ChangesCommandScope.ActiveRepository, 'stageAllChanges', ChangesCommandKind.StageAll),
    descriptor(ChangesCommandScope.ActiveRepository, 'unstageAllChanges', ChangesCommandKind.UnstageAll),
    descriptor(ChangesCommandScope.ActiveRepository, 'discardAllChanges', ChangesCommandKind.DiscardAll),
    descriptor(ChangesCommandScope.ActiveRepository, 'commit', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.ActiveRepository, 'commitStaged', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.ActiveRepository, 'commitAll', ChangesCommandKind.StageAllThenFocusCommit),
    descriptor(ChangesCommandScope.ActiveRepository, 'commitAmend', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.ActiveRepository, 'commitStagedAmend', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.ActiveRepository, 'commitAllAmend', ChangesCommandKind.StageAllThenFocusCommit),
    ...SUBMODULE_TOOLBAR_COMMANDS.map((command) => toolbarDescriptor(ChangesCommandScope.Submodule, command)),
    descriptor(ChangesCommandScope.Submodule, 'commit', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.Submodule, 'commitStaged', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.Submodule, 'commitAll', ChangesCommandKind.StageAllThenFocusCommit),
    descriptor(ChangesCommandScope.Submodule, 'commitAmend', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.Submodule, 'commitStagedAmend', ChangesCommandKind.FocusCommit),
    descriptor(ChangesCommandScope.Submodule, 'commitAllAmend', ChangesCommandKind.StageAllThenFocusCommit),
    descriptor(ChangesCommandScope.Submodule, 'stageAllChanges', ChangesCommandKind.StageAll),
    descriptor(ChangesCommandScope.Submodule, 'unstageAllChanges', ChangesCommandKind.UnstageAll),
    descriptor(ChangesCommandScope.Submodule, 'discardAllChanges', ChangesCommandKind.DiscardAll),
];

const CHANGES_COMMIT_COMPOSER_NATIVE_COMMANDS: readonly ChangesCommitComposerCommandDescriptor[] = [
    { id: 'lookGit.changes.commitComposer.amend', mode: CommitMode.Amend },
    { id: 'lookGit.changes.commitComposer.commitPush', mode: CommitMode.CommitPush },
    { id: 'lookGit.changes.commitComposer.commitSync', mode: CommitMode.CommitSync },
];

const CHANGES_SELECTION_NATIVE_COMMANDS: readonly ChangesSelectionCommandDescriptor[] = [
    { id: 'lookGit.changes.selection.stage', kind: ChangesSelectionCommandKind.Stage },
    { id: 'lookGit.changes.selection.unstage', kind: ChangesSelectionCommandKind.Unstage },
    { id: 'lookGit.changes.selection.stash', kind: ChangesSelectionCommandKind.Stash },
    { id: 'lookGit.changes.selection.explainDiff', kind: ChangesSelectionCommandKind.ExplainDiff },
    { id: 'lookGit.changes.selection.createPatch', kind: ChangesSelectionCommandKind.CreatePatch },
    { id: 'lookGit.changes.selection.discard', kind: ChangesSelectionCommandKind.Discard },
];

function toolbarDescriptor(scope: ChangesCommandScope, toolbarCommand: ChangesToolbarCommand): ChangesCommandDescriptor {
    return {
        id: commandId(scope, toolbarCommand),
        scope,
        kind: ChangesCommandKind.Toolbar,
        toolbarCommand,
    };
}

function descriptor(scope: ChangesCommandScope, actionId: string, kind: ChangesCommandKind): ChangesCommandDescriptor {
    return {
        id: commandId(scope, actionId),
        scope,
        kind,
        toolbarCommand: undefined,
    };
}

function commandId(scope: ChangesCommandScope, actionId: string): string {
    const prefix = scope === ChangesCommandScope.Submodule ? 'lookGit.changes.submodule' : 'lookGit.changes';
    return `${prefix}.${actionId}`;
}

export class ChangesViewProvider implements vscode.WebviewViewProvider {
    static readonly viewType = 'lookGit.changesView';

    private view?: vscode.WebviewView;
    private router?: ChangesMessageRouter;
    private pendingRefresh = false;
    private refreshPromise?: Promise<void>;
    private refreshAbortController?: AbortController;
    private refreshTimer?: ReturnType<typeof setTimeout>;
    private contextTarget?: ChangesContextTarget;
    private repositoriesChangedMessage?: RepositoriesChangedPush;
    private repositoryLifecycleMessage?: RepoNavigationStartedPush | RepoContextChangedPush;
    private viewAsTree = false;
    private readonly refreshDebounceMs = 50;
    private operationSequence = 0;
    private readonly statusDataPoster = new DistinctMessagePoster<ChangesExtensionToWebviewMessage, StatusData>(
        (message) => { this.view?.webview.postMessage(message); },
        statusDataEqual,
        DISTINCT_MESSAGE_LAST_VALUE_ONLY,
    );
    private readonly squashMessagePresetByWorktreeId = new Map<string, string>();
    private commitMessagePresetSequence = 0;
    private badgeStateSynchronized = false;

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly repositories: RepositoryContextAccessor,
        private readonly onRepositoryUpdated: () => Promise<void> = async () => {},
        private readonly generateCommitMessage = new GenerateCommitMessageUseCase(new VscodeLanguageModelCommitMessageGenerator()),
        private readonly createChangesPatch: CreateChangesPatchUseCase = defaultCreateChangesPatch,
        private readonly applyPatch = new ApplyPatchUseCase(),
        private readonly explainSelectedChanges = new ExplainSelectedChangesUseCase(new VscodeLanguageModelDiffExplainer()),
        private readonly runtimeRepositories?: RepositoryRegistry,
        private readonly getRuntimeChangesStatus = new GetRuntimeChangesStatusUseCase(),
        private readonly beforeRefresh: () => Promise<boolean> = async () => true,
        private readonly onRepositoryNavigation: (message: RepositoryNavigationMessage) => Promise<void> = async () => {},
    ) {}

    resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.view = webviewView;
        this.badgeStateSynchronized = false;
        this.statusDataPoster.clear();

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
        };
        this.renderWebviewHtml(webviewView);
        this.postRepositoriesChangedMessage();

        this.router = new ChangesMessageRouter(this.repositories, (msg) => {
            webviewView.webview.postMessage(msg);
        }, () => this.refresh(), this.onRepositoryUpdated, this.generateCommitMessage, this.runtimeRepositories, this.extensionUri);

        webviewView.webview.onDidReceiveMessage((msg: ChangesWebviewToExtensionMessage) => {
            if (isRepositoryNavigationMessage(msg)) {
                void this.onRepositoryNavigation(msg);
                return;
            }
            if (msg.type === 'changes/contextTarget') {
                this.contextTarget = msg.target;
                return;
            }
            if (msg.type === 'changes/explainSelection') {
                void this.explainSelectedDiff(msg.target);
                return;
            }
            if (msg.type === 'changes/createPatchFromSelection') {
                void this.createPatchFromSelectedChanges(msg.target);
                return;
            }
            if (msg.type === 'changes/explainRepositoryChanges') {
                void this.explainRepositoryChanges(msg.submodulePath);
                return;
            }
            if (msg.type === 'changes/ready') {
                this.statusDataPoster.clear();
                this.postRepositoriesChangedMessage();
                this.postRepositoryLifecycleMessage();
            }
            void this.router!.handle(msg);
        });

        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible && this.pendingRefresh) {
                this.scheduleRefresh();
            }
        });

        void this.commands.executeCommand('setContext', 'lookGit.viewAsTree', this.viewAsTree);
        void this.commands.executeCommand('setContext', 'lookGit.changesViewAsTree', this.viewAsTree);
        void this.commands.executeCommand('setContext', 'lookGit.changesViewMode', 'list');
        void this.commands.executeCommand('setContext', 'lookGit.changesSortMode', 'path');
        this.scheduleRefresh();
    }

    // Injected to allow mocking in tests
    private get commands() { return vscode.commands; }

    registerNativeContextCommands(): readonly vscode.Disposable[] {
        return [
            vscode.commands.registerCommand('lookGit.changes.refresh', () => this.refresh()),
            ...CHANGES_VIEW_COMMANDS.flatMap(({ ids, viewMode }) => ids.map((id) => vscode.commands.registerCommand(id, () => this.runNativeHandler(id, () => this.applyViewMode(viewMode))))),
            ...CHANGES_SORT_COMMANDS.flatMap(({ ids, sortMode }) => ids.map((id) => vscode.commands.registerCommand(id, () => this.runNativeHandler(id, () => this.applySortMode(sortMode))))),
            ...CHANGES_NATIVE_COMMANDS.map((command) => vscode.commands.registerCommand(command.id, () => this.runNativeHandler(command.id, () => this.runNativeCommand(command)))),
            ...CHANGES_COMMIT_COMPOSER_NATIVE_COMMANDS.map((command) => vscode.commands.registerCommand(command.id, () => this.runNativeHandler(command.id, () => this.runCommitComposerNativeCommand(command)))),
            ...CHANGES_SELECTION_NATIVE_COMMANDS.map((command) => vscode.commands.registerCommand(command.id, () => this.runNativeHandler(command.id, () => this.runSelectionNativeCommand(command)))),
        ];
    }

    private async runNativeHandler(commandId: string, handler: () => Promise<void>): Promise<void> {
        try {
            await handler();
        } catch (error) {
            await vscode.window.showErrorMessage(`Look Git command ${commandId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async runSelectionNativeCommand(command: ChangesSelectionCommandDescriptor): Promise<void> {
        const target = this.contextTarget;
        if (!target || target.kind !== 'selection') {
            await vscode.window.showWarningMessage('No changes are selected for this command.');
            return;
        }
        switch (command.kind) {
            case ChangesSelectionCommandKind.Stage:
                await this.runSelectionFileCommand(target.stageFilePaths, target.submodulePath
                    ? { type: 'changes/submoduleStageFiles', submodulePath: target.submodulePath, filePaths: target.stageFilePaths }
                    : { type: 'changes/stageFiles', filePaths: target.stageFilePaths });
                return;
            case ChangesSelectionCommandKind.Unstage:
                await this.runSelectionFileCommand(target.unstageFilePaths, target.submodulePath
                    ? { type: 'changes/submoduleUnstageFiles', submodulePath: target.submodulePath, filePaths: target.unstageFilePaths }
                    : { type: 'changes/unstageFiles', filePaths: target.unstageFilePaths });
                return;
            case ChangesSelectionCommandKind.Stash:
                await this.stashSelectedFiles(target.submodulePath, target.stashFilePaths, target.stashIncludeUntracked);
                return;
            case ChangesSelectionCommandKind.ExplainDiff:
                await this.explainSelectedDiff(target);
                return;
            case ChangesSelectionCommandKind.CreatePatch:
                await this.createPatchFromSelectedChanges(target);
                return;
            case ChangesSelectionCommandKind.Discard:
                await this.runSelectionFileCommand(target.discardFilePaths, target.submodulePath
                    ? { type: 'changes/submoduleDiscardFiles', submodulePath: target.submodulePath, filePaths: target.discardFilePaths }
                    : { type: 'changes/discardFiles', filePaths: target.discardFilePaths });
                return;
        }
    }

    private async explainSelectedDiff(target: Extract<ChangesContextTarget, { readonly kind: 'selection' }>): Promise<void> {
        try {
            const worktree = target.submodulePath
                ? this.requireRuntimeSubmoduleWorktree(await this.requireKnownSubmodulePath(target.submodulePath))
                : this.requireCurrentRuntimeWorktree();
            await this.explainChanges(worktree, {
                stagedFilePaths: target.patchStagedFilePaths,
                unstagedFilePaths: target.patchUnstagedFilePaths,
                untrackedFilePaths: target.patchUntrackedFilePaths,
            }, {
                progressTitle: 'Explaining selected diff...',
                documentTitle: 'Selected Diff Explanation',
                emptyWarning: 'No selected changes can be explained.',
                scope: target.submodulePath,
                scopeLabel: 'Submodule',
            });
        } catch (error) {
            if (isAbortError(error)) { return; }
            await showDiffExplanationError(error);
        }
    }

    private async explainRepositoryChanges(submodulePath: string | undefined): Promise<void> {
        try {
            const worktree = submodulePath
                ? this.requireRuntimeSubmoduleWorktree(await this.requireKnownSubmodulePath(submodulePath))
                : this.requireCurrentRuntimeWorktree();
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: submodulePath ? 'Reviewing submodule changes...' : 'Reviewing changes...',
                cancellable: true,
            }, async (_progress, token) => withCancellationSignal(token, async (signal) => {
                const input = explanationInputForStatus(await worktree.getStatus(signal));
                if (explanationInputCount(input) === 0) {
                    await vscode.window.showWarningMessage(submodulePath ? 'No submodule changes can be reviewed.' : 'No changes can be reviewed.');
                    return;
                }
                const result = await this.explainSelectedChanges.execute(worktree, input, signal);
                await openDiffExplanationDocument({
                    title: submodulePath ? 'Submodule Changes Review' : 'Changes Review',
                    scope: submodulePath,
                    scopeLabel: submodulePath ? 'Submodule' : undefined,
                    itemsTitle: 'Files',
                    items: result.selectedFiles,
                    explanation: result.explanation,
                    diffTruncated: result.diffTruncated,
                });
            }));
        } catch (error) {
            if (isAbortError(error)) { return; }
            await showDiffExplanationError(error);
        }
    }

    private async explainChanges(
        worktree: Worktree,
        input: ExplainSelectedChangesInput,
        options: {
            readonly progressTitle: string;
            readonly documentTitle: string;
            readonly emptyWarning: string;
            readonly scope?: string;
            readonly scopeLabel?: string;
        },
    ): Promise<void> {
        if (explanationInputCount(input) === 0) {
            await vscode.window.showWarningMessage(options.emptyWarning);
            return;
        }
        try {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: options.progressTitle,
                cancellable: true,
            }, async (_progress, token) => withCancellationSignal(token, async (signal) => {
                const result = await this.explainSelectedChanges.execute(worktree, input, signal);
                await openDiffExplanationDocument({
                    title: options.documentTitle,
                    scope: options.scope,
                    scopeLabel: options.scopeLabel,
                    itemsTitle: 'Files',
                    items: result.selectedFiles,
                    explanation: result.explanation,
                    diffTruncated: result.diffTruncated,
                });
            }));
        } catch (error) {
            if (isAbortError(error)) { return; }
            await showDiffExplanationError(error);
        }
    }

    private async createPatchFromSelectedChanges(target: Extract<ChangesContextTarget, { readonly kind: 'selection' }>): Promise<void> {
        const selectedCount = target.patchStagedFilePaths.length + target.patchUnstagedFilePaths.length + target.patchUntrackedFilePaths.length;
        if (selectedCount === 0) {
            await vscode.window.showWarningMessage('No selected changes can be exported as a patch.');
            return;
        }
        const worktree = target.submodulePath
            ? this.requireRuntimeSubmoduleWorktree(await this.requireKnownSubmodulePath(target.submodulePath))
            : this.requireCurrentRuntimeWorktree();
        await showChangesPatchNotification(await this.createChangesPatch.execute(worktree, {
            stagedFilePaths: target.patchStagedFilePaths,
            unstagedFilePaths: target.patchUnstagedFilePaths,
            untrackedFilePaths: target.patchUntrackedFilePaths,
        }));
    }

    private async runSelectionFileCommand(
        filePaths: readonly string[],
        message: ChangesWebviewToExtensionMessage,
    ): Promise<void> {
        if (filePaths.length === 0) {
            await vscode.window.showWarningMessage('No selected changes can use this command.');
            return;
        }
        await this.router?.handle(message);
    }

    private async stashSelectedFiles(
        submodulePath: string | undefined,
        filePaths: readonly string[],
        includeUntracked: boolean,
    ): Promise<void> {
        if (filePaths.length === 0) {
            await vscode.window.showWarningMessage('No selected changes can be stashed.');
            return;
        }
        const message = await vscode.window.showInputBox({
            prompt: 'Stash selected changes',
            placeHolder: 'Stash message (optional)',
        });
        if (message === undefined) { return; }
        const trimmedMessage = message.trim();
        if (submodulePath) {
            await this.router?.handle({
                type: 'changes/submoduleStashSelectedFiles',
                submodulePath,
                filePaths,
                includeUntracked,
                ...(trimmedMessage ? { message: trimmedMessage } : {}),
            });
            return;
        }
        await this.router?.handle({
            type: 'changes/stashSelectedFiles',
            filePaths,
            includeUntracked,
            ...(trimmedMessage ? { message: trimmedMessage } : {}),
        });
    }

    private async runCommitComposerNativeCommand(command: ChangesCommitComposerCommandDescriptor): Promise<void> {
        const target = this.contextTarget;
        if (!target || target.kind !== 'commitComposer') {
            await vscode.window.showWarningMessage('No commit message is selected for this command.');
            return;
        }
        if (target.submodulePath) {
            await this.router?.handle({
                type: 'changes/submoduleCommit',
                submodulePath: target.submodulePath,
                message: target.message,
                mode: command.mode,
            });
            return;
        }
        await this.router?.handle({
            type: 'changes/commit',
            message: target.message,
            mode: command.mode,
        });
    }

    private async runNativeCommand(command: ChangesCommandDescriptor): Promise<void> {
        const submodulePath = await this.submodulePathFor(command.scope);
        if (command.scope === ChangesCommandScope.Submodule && !submodulePath) { return; }

        switch (command.kind) {
            case ChangesCommandKind.Toolbar:
                if (!command.toolbarCommand) { return; }
                await this.runToolbarCommand(command.scope, command.toolbarCommand, submodulePath);
                return;
            case ChangesCommandKind.StageAll:
                await this.stageAll(command.scope, submodulePath);
                return;
            case ChangesCommandKind.UnstageAll:
                await this.unstageAll(command.scope, submodulePath);
                return;
            case ChangesCommandKind.DiscardAll:
                await this.discardAll(command.scope, submodulePath);
                return;
            case ChangesCommandKind.FocusCommit:
                this.focusCommit(command.scope, submodulePath);
                return;
            case ChangesCommandKind.StageAllThenFocusCommit:
                await this.stageAll(command.scope, submodulePath);
                this.focusCommit(command.scope, submodulePath);
                return;
        }
    }

    private async submodulePathFor(scope: ChangesCommandScope): Promise<string | undefined> {
        if (scope === ChangesCommandScope.ActiveRepository) { return undefined; }
        const target = this.contextTarget;
        if (!target || target.kind !== 'submoduleToolbar') {
            await vscode.window.showWarningMessage('No submodule is selected for this command.');
            return undefined;
        }
        return target.submodulePath;
    }

    private async runToolbarCommand(
        scope: ChangesCommandScope,
        command: ChangesToolbarCommand,
        submodulePath: string | undefined,
    ): Promise<void> {
        if (scope === ChangesCommandScope.ActiveRepository) {
            if (command === 'applyPatch') {
                await this.applyPatchToRepository(this.requireCurrentRuntimeWorktree());
                return;
            }
            await this.router?.handleToolbarCommand(command);
            return;
        }
        if (!submodulePath) { return; }
        await this.router?.handle({ type: 'changes/submoduleToolbarCommand', submodulePath, command });
    }

    private async applyPatchToRepository(worktree: Worktree): Promise<void> {
        const patchContent = await pickPatchContent();
        if (patchContent === undefined) { return; }
        if (!patchContent.trim()) {
            await vscode.window.showWarningMessage('Patch content is empty.');
            return;
        }
        const mode = await pickApplyPatchMode();
        if (mode === undefined) { return; }
        const operationId = this.nextOperationId();
        this.postChangesOperation({ operationId, status: OperationStatus.Running, command: 'applyPatch' });
        try {
            try {
                await this.applyPatch.preflight(worktree, patchContent, mode);
            } catch (error) {
                this.postChangesOperation({ operationId, status: OperationStatus.Failed, command: 'applyPatch' });
                await showApplyPatchPreflightError(error);
                return;
            }
            const result = await this.applyPatch.execute(worktree, patchContent, mode);
            await this.onRepositoryUpdated();
            if (result.kind === ApplyPatchResultKind.AppliedWithConflicts) {
                this.postChangesOperation({ operationId, status: OperationStatus.Conflict, command: 'applyPatch' });
                const status = await worktree.getStatus();
                await notifyRuntimeConflictsDetected(
                    worktree,
                    'Patch applied with conflicts.',
                    status.conflicts.map((entry) => entry.filePath),
                    status.conflicts.filter((entry) => !entry.isSubmodule).map((entry) => entry.filePath),
                );
                return;
            }
            this.postChangesOperation({ operationId, status: OperationStatus.Success, command: 'applyPatch' });
            await vscode.window.showInformationMessage(mode === ApplyPatchMode.Index ? 'Patch applied and staged.' : 'Patch applied.');
        } catch (error) {
            this.postChangesOperation({ operationId, status: OperationStatus.Failed, command: 'applyPatch' });
            await vscode.window.showErrorMessage(`Could not apply patch: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async stageAll(scope: ChangesCommandScope, submodulePath: string | undefined): Promise<void> {
        if (scope === ChangesCommandScope.ActiveRepository) {
            await this.router?.handle({ type: 'changes/stageAll' });
            return;
        }
        if (!submodulePath) { return; }
        await this.router?.handle({ type: 'changes/submoduleStageAll', submodulePath });
    }

    private async unstageAll(scope: ChangesCommandScope, submodulePath: string | undefined): Promise<void> {
        if (scope === ChangesCommandScope.ActiveRepository) {
            await this.router?.handle({ type: 'changes/unstageAll' });
            return;
        }
        if (!submodulePath) { return; }
        await this.router?.handle({ type: 'changes/submoduleUnstageAll', submodulePath });
    }

    private async discardAll(scope: ChangesCommandScope, submodulePath: string | undefined): Promise<void> {
        if (scope === ChangesCommandScope.ActiveRepository) {
            await this.router?.handle({ type: 'changes/discardAll' });
            return;
        }
        if (!submodulePath) { return; }
        await this.router?.handle({ type: 'changes/submoduleDiscardAll', submodulePath });
    }

    private focusCommit(scope: ChangesCommandScope, submodulePath: string | undefined): void {
        if (scope === ChangesCommandScope.ActiveRepository) {
            this.focusCommitComposer();
            return;
        }
        if (!submodulePath) { return; }
        this.focusSubmoduleCommitComposer(submodulePath);
    }

    private async applyViewMode(viewMode: ChangesViewPreference): Promise<void> {
        this.viewAsTree = viewMode === 'tree';
        await this.commands.executeCommand('setContext', 'lookGit.viewAsTree', this.viewAsTree);
        await this.commands.executeCommand('setContext', 'lookGit.changesViewAsTree', this.viewAsTree);
        await this.commands.executeCommand('setContext', 'lookGit.changesViewMode', viewMode);
        this.view?.webview.postMessage({ type: 'changes/applyViewMode', viewMode });
    }

    private async applySortMode(sortMode: ChangesSortPreference): Promise<void> {
        await this.commands.executeCommand('setContext', 'lookGit.changesSortMode', sortMode);
        this.view?.webview.postMessage({ type: 'changes/applySortMode', sortMode });
    }

    private focusCommitComposer(): void {
        this.view?.webview.postMessage({ type: 'changes/focusCommitComposer' });
    }

    private focusSubmoduleCommitComposer(path: string): void {
        this.view?.webview.postMessage({ type: 'changes/focusSubmoduleCommitComposer', path });
    }

    async refresh(): Promise<void> {
        if (!this.view) { return; }
        this.pendingRefresh = true;
        this.refreshAbortController?.abort();
        if (this.refreshPromise) { await this.refreshPromise; return; }

        this.refreshPromise = this.doRefresh();
        try { await this.refreshPromise; }
        finally { this.refreshPromise = undefined; }
    }

    private scheduleRefresh(): void {
        this.pendingRefresh = true;
        if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            void this.refresh();
        }, this.refreshDebounceMs);
    }

    private async doRefresh(): Promise<void> {
        while (this.view && this.pendingRefresh) {
            this.pendingRefresh = false;
            const controller = new AbortController();
            this.refreshAbortController = controller;
            try {
                const context = this.repositories.currentContext;
                if (!context) {
                    this.router?.setKnownSubmodulePaths([]);
                    this.updateBadge(0);
                    this.postStatusDataIfChanged(emptyStatusData());
                    continue;
                }
                if (!await this.beforeRefresh()) { continue; }
                controller.signal.throwIfAborted();

                const { status, stashes, submodules, currentBranch, worktree } = await this.loadChangesStatus(controller.signal, status => {
                    controller.signal.throwIfAborted();
                    if (context.id !== this.repositories.currentContext?.id) { return; }
                    const visibleStatus = excludeNestedRepositoryChanges(status, nestedRepositoryPaths(context, this.repositories.contexts));
                    this.updateBadge(visibleStatus.staged.length + visibleStatus.unstaged.length + visibleStatus.conflicts.length);
                });
                controller.signal.throwIfAborted();
                const visibleStatus = excludeNestedRepositoryChanges(
                    status,
                    nestedRepositoryPaths(context, this.repositories.contexts),
                );
                this.router?.setKnownSubmodulePaths(submodules.map((submodule) => submodule.path));
                this.postStatusDataIfChanged(buildStatusData(visibleStatus, stashes, submodules, currentBranch));
                await this.postSquashMergeMessagePresetIfNeeded(worktree, controller.signal);
            } catch (error) {
                if (controller.signal.aborted || isAbortError(error)) { continue; }
                this.updateBadge(0);
                this.view.webview.postMessage({
                    type: 'changes/error',
                    ...createErrorPayload(error, {
                        code: 'refreshFailed',
                        operation: 'changes/refresh',
                        recoverable: true,
                    }),
                });
            } finally {
                if (this.refreshAbortController === controller) {
                    this.refreshAbortController = undefined;
                }
            }
        }
    }

    private updateBadge(count: number): void {
        if (!this.view) { return; }
        if (count > 0) {
            this.view.badge = { value: count, tooltip: `${count} change${count !== 1 ? 's' : ''}` };
            this.badgeStateSynchronized = true;
            return;
        }
        if (!this.badgeStateSynchronized && this.view.badge === undefined) {
            // Force VS Code to forward the clear when a recreated extension-host view has lost the workbench's stale badge state.
            this.view.badge = { value: 0, tooltip: 'No changes' };
        }
        this.view.badge = undefined;
        this.badgeStateSynchronized = true;
    }

    private postStatusDataIfChanged(message: ReturnType<typeof buildStatusData>): void {
        const posted = this.statusDataPoster.postIfChanged(ACTIVE_STATUS_DATA_KEY, message.data, message);
        // A submodule's files and rebase state can change while its parent status stays identical.
        if (!posted && message.data.submodules.length > 0) {
            this.postMessage({ type: 'changes/submoduleStatusesInvalidated' });
        }
    }

    private async loadChangesStatus(signal?: AbortSignal, onStatus?: (status: GitStatus) => void): Promise<RuntimeChangesStatusResult & { readonly worktree: Worktree }> {
        const locator = requireRuntimeLocator(this.runtimeRepositories, this.repositories.currentContext);
        const worktree = locator.worktree();
        const result = await this.getRuntimeChangesStatus.execute(
            locator.repository(),
            worktree,
            signal,
            onStatus,
        );
        return { ...result, worktree };
    }

    private requireCurrentRuntimeWorktree(): Worktree {
        return requireRuntimeLocator(this.runtimeRepositories, this.repositories.currentContext).worktree();
    }

    private requireRuntimeSubmoduleWorktree(submodulePath: string): Worktree {
        return requireRuntimeLocator(this.runtimeRepositories, this.repositories.currentContext).submoduleWorktree(submodulePath);
    }

    private async requireKnownSubmodulePath(submodulePath: string): Promise<string> {
        const paths = new Set((await requireRuntimeLocator(this.runtimeRepositories, this.repositories.currentContext).repository().listSubmodules()).map((submodule) => submodule.path));
        if (!paths.has(submodulePath)) { throw new Error(`Unknown submodule: ${submodulePath}`); }
        return submodulePath;
    }

    notifyRepoNavigationStarted(context: RepoContext | undefined): void {
        this.contextTarget = undefined;
        this.pendingRefresh = false;
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        this.refreshAbortController?.abort();
        this.updateBadge(0);
        this.statusDataPoster.clear();
        this.router?.setKnownSubmodulePaths([]);
        this.repositoryLifecycleMessage = {
            type: 'repo/navigationStarted',
            ...(context ? { context: toSerializedRepoContext(context) } : {}),
        };
        this.postRepositoryLifecycleMessage();
    }

    notifyRepoNavigationFailed(error: unknown): void {
        this.updateBadge(0);
        this.postMessage({
            type: 'changes/error',
            ...createErrorPayload(error, {
                code: 'refreshFailed',
                operation: 'repo/navigation',
                recoverable: true,
            }),
        });
    }

    /** Called by RepoRegistry when the active repo changes. */
    async notifyRepoChanged(context: RepoContext | undefined): Promise<void> {
        this.refreshAbortController?.abort();
        this.updateBadge(0);
        this.contextTarget = undefined;
        this.statusDataPoster.clear();
        this.router?.setKnownSubmodulePaths([]);
        this.repositoryLifecycleMessage = {
            type: 'repo/contextChanged',
            ...(context ? { context: toSerializedRepoContext(context) } : {}),
        };
        this.postRepositoryLifecycleMessage();
        this.scheduleRefresh();
    }

    notifyRepositoriesChanged(message: RepositoriesChangedPush): void {
        this.repositoriesChangedMessage = message;
        this.postRepositoriesChangedMessage();
    }

    notifyFontSizeChanged(): void {
        void this.view?.webview.postMessage(webviewFontSizeMessage());
    }

    private async postSquashMergeMessagePresetIfNeeded(worktree: Worktree, signal?: AbortSignal): Promise<void> {
        const message = await worktree.getSquashMergeMessage(signal);
        signal?.throwIfAborted();
        if (!message) {
            this.squashMessagePresetByWorktreeId.delete(worktree.worktreeId);
            return;
        }
        if (this.squashMessagePresetByWorktreeId.get(worktree.worktreeId) === message) { return; }
        this.squashMessagePresetByWorktreeId.set(worktree.worktreeId, message);
        this.view?.webview.postMessage({
            type: 'changes/commitMessagePreset',
            presetId: `squash-merge-${++this.commitMessagePresetSequence}`,
            message,
        });
    }

    private postChangesOperation(operation: Omit<ChangesOperationStatusPush, 'type'>): void {
        this.postMessage({
            type: 'changes/operationStatus',
            ...operation,
            actions: operation.actions ?? operationActionsForStatus(operation.status),
        });
    }

    private postMessage(message: ChangesExtensionToWebviewMessage): void {
        void this.view?.webview.postMessage(message);
    }

    private postRepositoriesChangedMessage(): void {
        if (this.repositoriesChangedMessage) {
            void this.view?.webview.postMessage(this.repositoriesChangedMessage);
        }
    }

    private postRepositoryLifecycleMessage(): void {
        if (this.repositoryLifecycleMessage) {
            void this.view?.webview.postMessage(this.repositoryLifecycleMessage);
        }
    }

    private nextOperationId(): string {
        this.operationSequence += 1;
        return `changes-provider-op-${this.operationSequence}`;
    }

    private renderWebviewHtml(webviewView: vscode.WebviewView): void {
        webviewView.webview.html = getWebviewHtml(webviewView.webview, this.extensionUri, 'changes');
    }
}

function isRepositoryNavigationMessage(message: ChangesWebviewToExtensionMessage): message is RepositoryNavigationMessage {
    return message.type === 'repo/navigateRepository'
        || message.type === 'repo/openRepositoryInNewWindow';
}

async function showChangesPatchNotification(result: CreateChangesPatchResult): Promise<void> {
    switch (result.kind) {
        case CreateChangesPatchResultKind.Cancelled:
            return;
        case CreateChangesPatchResultKind.CopiedToClipboard:
            await vscode.window.showInformationMessage('Patch copied to clipboard.');
            return;
        case CreateChangesPatchResultKind.SavedToFile:
            await vscode.window.showInformationMessage(`Patch saved to ${result.filePath ?? 'file'}.`);
            return;
    }
}

async function pickPatchContent(): Promise<string | undefined> {
    const source = await vscode.window.showQuickPick([APPLY_PATCH_FROM_CLIPBOARD, APPLY_PATCH_FROM_FILE], {
        placeHolder: 'Apply patch',
    });
    switch (source) {
        case APPLY_PATCH_FROM_CLIPBOARD:
            return vscode.env.clipboard.readText();
        case APPLY_PATCH_FROM_FILE:
            return readPatchFile();
        case undefined:
            return undefined;
    }
}

async function readPatchFile(): Promise<string | undefined> {
    const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { Patches: ['patch', 'diff'] },
        openLabel: 'Apply Patch',
    });
    const uri = uris?.[0];
    if (!uri) { return undefined; }
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
}

async function pickApplyPatchMode(): Promise<ApplyPatchMode | undefined> {
    const mode = await vscode.window.showQuickPick([APPLY_PATCH_TO_WORKING_TREE, APPLY_PATCH_AND_STAGE], {
        placeHolder: 'Apply patch mode',
    });
    switch (mode) {
        case APPLY_PATCH_TO_WORKING_TREE:
            return ApplyPatchMode.WorkingTree;
        case APPLY_PATCH_AND_STAGE:
            return ApplyPatchMode.Index;
        case undefined:
            return undefined;
    }
}

async function showApplyPatchPreflightError(error: unknown): Promise<void> {
    const output = vscode.window.createOutputChannel('Look Git');
    output.clear();
    output.appendLine('Patch preflight failed.');
    output.appendLine('');
    output.appendLine(errorDetails(error));
    const action = await vscode.window.showErrorMessage('Patch could not be applied.', 'Show Output');
    if (action === 'Show Output') { output.show(); }
}

function errorDetails(error: unknown): string {
    const parts = [
        error instanceof Error ? error.message : String(error),
        stringProperty(error, 'stdout'),
        stringProperty(error, 'stderr'),
    ].filter((part): part is string => Boolean(part));
    return Array.from(new Set(parts)).join('\n\n');
}

function stringProperty(value: unknown, key: 'stdout' | 'stderr'): string | undefined {
    if (typeof value !== 'object' || value === null) { return undefined; }
    const property = Object.getOwnPropertyDescriptor(value, key)?.value;
    return typeof property === 'string' ? property : undefined;
}

function explanationInputForStatus(status: GitStatus): ExplainSelectedChangesInput {
    const untracked = status.unstaged.filter(isUntrackedStatusEntry);
    const trackedUnstaged = status.unstaged.filter((entry) => !isUntrackedStatusEntry(entry));
    return {
        stagedFilePaths: uniqueStatusPaths(status.staged),
        unstagedFilePaths: uniqueStatusPaths(trackedUnstaged),
        untrackedFilePaths: uniqueStatusPaths(untracked),
    };
}

function explanationInputCount(input: ExplainSelectedChangesInput): number {
    return input.stagedFilePaths.length + input.unstagedFilePaths.length + input.untrackedFilePaths.length;
}

function uniqueStatusPaths(entries: readonly GitStatus['staged'][number][]): readonly string[] {
    return Array.from(new Set(entries.map((entry) => entry.filePath)));
}

function isUntrackedStatusEntry(entry: GitStatus['unstaged'][number]): boolean {
    return entry.indexStatus === '?' || entry.workTreeStatus === '?';
}
