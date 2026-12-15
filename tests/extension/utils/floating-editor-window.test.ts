import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { closePanelAndFloatingWindow, movePanelToFloatingWindow } from '@extension/utils/floating-editor-window';
import { commands, resetMockVscode, window } from '@tests/mocks/vscode';

describe('floating editor focus', () => {
    afterEach(() => { vi.restoreAllMocks(); resetMockVscode(); });

    it('requests focus for every successive floating editor', async () => {
        for (const title of ['Reword first commit', 'Visual Rebase', 'Reword next commit']) {
            const panel = vscode.window.createWebviewPanel('lookGit.testEditor', title, vscode.ViewColumn.Active, {});
            const reveal = vi.spyOn(panel, 'reveal');
            expect(await movePanelToFloatingWindow(panel, 'Could not open window')).toBe(true);
            expect(reveal).toHaveBeenCalledWith(undefined, false);
            panel.dispose();
        }
        expect(commands.calls.map(call => call.command)).toEqual([
            'workbench.action.moveEditorToNewWindow', 'workbench.action.focusWindow',
            'workbench.action.moveEditorToNewWindow', 'workbench.action.focusWindow',
            'workbench.action.moveEditorToNewWindow', 'workbench.action.focusWindow',
        ]);
    });

    it('does not request late focus from a closed editor after another window opens', async () => {
        let finishFirstMove: (() => void) | undefined;
        let moveCount = 0;
        commands.registerCommand('workbench.action.moveEditorToNewWindow', () => {
            moveCount += 1;
            return moveCount === 1 ? new Promise<void>(resolve => { finishFirstMove = resolve; }) : undefined;
        });
        const first = vscode.window.createWebviewPanel('lookGit.testEditor', 'First', vscode.ViewColumn.Active, {});
        const firstReveal = vi.spyOn(first, 'reveal');
        const firstMove = movePanelToFloatingWindow(first, 'Could not open first');
        first.dispose();
        const next = vscode.window.createWebviewPanel('lookGit.testEditor', 'Next', vscode.ViewColumn.Active, {});
        await movePanelToFloatingWindow(next, 'Could not open next');
        finishFirstMove?.();
        await firstMove;
        expect(firstReveal).not.toHaveBeenCalled();
        expect(commands.calls.filter(call => call.command === 'workbench.action.focusWindow')).toHaveLength(1);
        next.dispose();
    });

    it('still closes the floating window if its focus request fails', async () => {
        commands.failCommand('workbench.action.focusWindow', new Error('Focus denied'));
        const panel = vscode.window.createWebviewPanel('lookGit.testEditor', 'Visual Rebase', vscode.ViewColumn.Active, {});
        const moved = movePanelToFloatingWindow(panel, 'Could not open window');
        expect(await moved).toBe(true);
        expect(window.warningMessages).toContainEqual(expect.objectContaining({ message: expect.stringContaining('Focus denied') }));
        await closePanelAndFloatingWindow(panel, moved);
        expect(commands.calls).toContainEqual({ command: 'workbench.action.closeWindow', args: [] });
    });
});
