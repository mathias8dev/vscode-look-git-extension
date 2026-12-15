import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { isAbortError } from '@core/shared/type-guards';
import { withCancellationSignal } from '@extension/utils/vscode-cancellation';
import { CommitMessageEditorMode } from '@extension/utils/commit-message-editor-mode';
import type { CommitMessageWebviewToExtensionMessage } from '@protocol/commit-message/messages';
import { getWebviewHtml } from '@extension/views/webview-html';
import { movePanelToFloatingWindow } from '@extension/utils/floating-editor-window';

const CONFIG_SECTION = 'lookGit';
const CONFIG_KEY = 'commitMessageEditor';
const DEFAULT_MODE = CommitMessageEditorMode.Window;

export interface CommitMessageEditorOptions {
    readonly generateMessage?: (signal: AbortSignal) => Promise<string>;
    readonly autoGenerate?: boolean;
}

export interface SquashMergeMessages {
    readonly squashMessage: string;
    readonly message: string;
}

interface CommitMessageDraft {
    readonly message: string;
    readonly mergeMessage?: string;
}

export function promptForCommitMessage(
    currentMessage: string,
    title: string,
    extensionUri?: vscode.Uri,
    options: CommitMessageEditorOptions = {},
): Promise<string | undefined> {
    const mode = vscode.workspace
        .getConfiguration(CONFIG_SECTION)
        .get<CommitMessageEditorMode>(CONFIG_KEY, DEFAULT_MODE);
    if (mode === CommitMessageEditorMode.Input) {
        if (options.autoGenerate && options.generateMessage) {
            return promptForGeneratedInput(currentMessage, options.generateMessage);
        }
        return Promise.resolve(vscode.window.showInputBox({ prompt: 'New commit message:', value: currentMessage }));
    }
    if (!extensionUri) {
        throw new Error('Commit message editor requires the extension URI.');
    }
    return openCommitMessagePanel(currentMessage, title, extensionUri, mode === CommitMessageEditorMode.Window, options)
        .then(draft => draft?.message);
}

export async function promptForSquashMergeMessages(
    squashMessage: string,
    mergeMessage: string,
    extensionUri?: vscode.Uri,
    options: CommitMessageEditorOptions = {},
): Promise<SquashMergeMessages | undefined> {
    const mode = vscode.workspace.getConfiguration(CONFIG_SECTION).get<CommitMessageEditorMode>(CONFIG_KEY, DEFAULT_MODE);
    if (mode === CommitMessageEditorMode.Input) {
        const squash = await promptForCommitMessage(squashMessage, 'Squash commit message', extensionUri, options);
        if (!squash?.trim()) { return undefined; }
        const merge = await promptForCommitMessage(mergeMessage, 'Merge commit message', extensionUri);
        return merge?.trim() ? { squashMessage: squash.trim(), message: merge.trim() } : undefined;
    }
    if (!extensionUri) { throw new Error('Commit message editor requires the extension URI.'); }
    const draft = await openCommitMessagePanel(squashMessage, 'Squash + no-ff', extensionUri, mode === CommitMessageEditorMode.Window, options, mergeMessage);
    return draft?.mergeMessage ? { squashMessage: draft.message, message: draft.mergeMessage } : undefined;
}

async function promptForGeneratedInput(currentMessage: string, generate: (signal: AbortSignal) => Promise<string>): Promise<string | undefined> {
    let message = currentMessage;
    try {
        message = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Generating commit message', cancellable: true },
            (_progress, token) => withCancellationSignal(token, generate));
    } catch (error) {
        if (isAbortError(error)) { return undefined; }
        const details = error instanceof Error ? error.message : String(error);
        void vscode.window.showWarningMessage(`Could not generate a commit message: ${details} You can edit the draft manually.`);
    }
    return vscode.window.showInputBox({ prompt: 'New commit message:', value: message });
}

async function openCommitMessagePanel(
    currentMessage: string,
    title: string,
    extensionUri: vscode.Uri,
    floating: boolean,
    options: CommitMessageEditorOptions,
    mergeMessage?: string,
): Promise<CommitMessageDraft | undefined> {
    const panel = vscode.window.createWebviewPanel(
        'lookGit.commitMessageEditor',
        title,
        vscode.ViewColumn.Active,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
        },
    );
    panel.webview.html = getWebviewHtml(panel.webview, extensionUri, 'commitMessage');

    return new Promise<CommitMessageDraft | undefined>((resolve) => {
        let settled = false;
        let generateController: AbortController | undefined;
        let autoGenerationStarted = false;
        const startGeneration = (requestId: string): void => {
            if (!options.generateMessage) { return; }
            generateController?.abort();
            generateController = new AbortController();
            void generateMessage(panel, requestId, options.generateMessage, generateController.signal);
        };
        const finish = (draft: CommitMessageDraft | undefined): void => {
            if (settled) { return; }
            settled = true;
            generateController?.abort();
            messageSubscription.dispose();
            disposeSubscription.dispose();
            panel.dispose();
            resolve(draft?.message.trim() && (mergeMessage === undefined || draft.mergeMessage?.trim())
                ? { message: draft.message.trim(), ...(mergeMessage === undefined ? {} : { mergeMessage: draft.mergeMessage?.trim() }) }
                : undefined);
        };
        const messageSubscription = panel.webview.onDidReceiveMessage((message: CommitMessageWebviewToExtensionMessage) => {
            switch (message.type) {
                case 'commitMessage/ready':
                    void panel.webview.postMessage({
                        type: 'commitMessage/init',
                        title,
                        message: currentMessage,
                        canGenerate: options.generateMessage !== undefined,
                        ...(mergeMessage === undefined ? {} : { mergeMessage }),
                    });
                    if (options.autoGenerate && !autoGenerationStarted) {
                        autoGenerationStarted = true;
                        startGeneration(randomUUID());
                    }
                    return;
                case 'commitMessage/generate':
                    startGeneration(message.requestId);
                    return;
                case 'commitMessage/apply':
                    finish(message);
                    return;
                case 'commitMessage/cancel':
                    finish(undefined);
                    return;
            }
        });
        const disposeSubscription = panel.onDidDispose(() => { finish(undefined); });
        if (floating) {
            void movePanelToFloatingWindow(panel, 'Could not open commit message editor in a separate window. Continuing in an editor tab.');
        }
    });
}

async function generateMessage(
    panel: vscode.WebviewPanel,
    requestId: string,
    generate: (signal: AbortSignal) => Promise<string>,
    signal: AbortSignal,
): Promise<void> {
    await panel.webview.postMessage({ type: 'commitMessage/generating', requestId });
    try {
        const message = await generate(signal);
        if (signal.aborted) { return; }
        await panel.webview.postMessage({ type: 'commitMessage/generated', requestId, message });
    } catch (error) {
        if (signal.aborted) { return; }
        const message = error instanceof Error ? error.message : String(error);
        await panel.webview.postMessage({ type: 'commitMessage/generationError', requestId, message });
    }
}
