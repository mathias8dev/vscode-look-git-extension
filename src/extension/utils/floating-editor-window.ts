import * as vscode from 'vscode';

const MOVE_EDITOR_TO_FLOATING_WINDOW_COMMAND = 'workbench.action.moveEditorToNewWindow';
const FOCUS_WINDOW_COMMAND = 'workbench.action.focusWindow';
const CLOSE_WINDOW_COMMAND = 'workbench.action.closeWindow';

export async function movePanelToFloatingWindow(panel: vscode.WebviewPanel, failureMessage: string): Promise<boolean> {
    let disposed = false;
    const subscription = panel.onDidDispose(() => { disposed = true; });
    let floating = true;
    try {
        try {
            await vscode.commands.executeCommand(MOVE_EDITOR_TO_FLOATING_WINDOW_COMMAND);
        } catch {
            floating = false;
            if (disposed) { return false; }
            void vscode.window.showWarningMessage(failureMessage);
        }
        if (disposed) { return floating; }
        try {
            panel.reveal(floating ? undefined : vscode.ViewColumn.Active, false);
            await vscode.commands.executeCommand(FOCUS_WINDOW_COMMAND);
        } catch (error) {
            if (!disposed) {
                const details = error instanceof Error ? error.message : String(error);
                void vscode.window.showWarningMessage(`Could not focus ${panel.title}: ${details}`);
            }
        }
        return floating;
    } finally {
        subscription.dispose();
    }
}

export async function closePanelAndFloatingWindow(
    panel: vscode.WebviewPanel,
    movedToFloatingWindow: Thenable<boolean>,
): Promise<void> {
    const floating = await movedToFloatingWindow;
    if (!floating) {
        panel.dispose();
        return;
    }
    try {
        await vscode.commands.executeCommand(CLOSE_WINDOW_COMMAND);
    } finally {
        panel.dispose();
    }
}
