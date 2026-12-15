// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitMessageExtensionToWebviewMessage, CommitMessageWebviewToExtensionMessage } from '@protocol/commit-message/messages';
import { CommitMessageWebview } from '@webview/commit-message/commit-message-webview';

const bridge = vi.hoisted(() => ({ postMessage: vi.fn<(message: CommitMessageWebviewToExtensionMessage) => void>() }));
vi.mock('@webview/platform/vscode-host', () => ({ vscodeApi: bridge }));

describe('Squash merge message editor', () => {
    beforeEach(() => { bridge.postMessage.mockClear(); });
    afterEach(cleanup);

    it('resets the second message and split when initialized for a single-message edit', () => {
        render(<CommitMessageWebview />);
        receive({ type: 'commitMessage/init', title: 'Squash + no-ff', message: 'Squash draft', mergeMessage: 'Merge draft', canGenerate: true });
        expect(screen.getByRole('separator')).toBeInTheDocument();
        fireEvent.change(screen.getByRole('textbox', { name: 'Merge commit message' }), { target: { value: 'Previous merge draft' } });
        receive({ type: 'commitMessage/init', title: 'Reword next commit', message: 'Next draft', canGenerate: false });
        expect(screen.queryByRole('separator')).not.toBeInTheDocument();
        expect(screen.getAllByRole('textbox')).toHaveLength(1);
        fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
        expect(bridge.postMessage).toHaveBeenLastCalledWith({ type: 'commitMessage/apply', message: 'Next draft' });
    });

    it('edits both messages and keeps merge input focused when squash generation finishes', async () => {
        render(<CommitMessageWebview />);
        receive({ type: 'commitMessage/init', title: 'Squash + no-ff', message: 'Squash draft', mergeMessage: 'Merge draft', canGenerate: true });
        const squash = screen.getByRole('textbox', { name: 'Squash commit message' });
        const merge = screen.getByRole('textbox', { name: 'Merge commit message' });
        await waitFor(() => expect(squash).toHaveFocus());

        receive({ type: 'commitMessage/generating', requestId: 'auto' });
        expect(squash).toBeDisabled();
        expect(merge).not.toBeDisabled();
        expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled();
        act(() => { merge.focus(); });
        fireEvent.change(merge, { target: { value: 'Merge edited' } });
        receive({ type: 'commitMessage/generated', requestId: 'auto', message: 'Squash generated' });
        await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
        expect(squash).toHaveValue('Squash generated');
        expect(merge).toHaveValue('Merge edited');
        expect(merge).toHaveFocus();

        fireEvent.change(squash, { target: { value: 'Squash edited' } });
        fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
        expect(bridge.postMessage).toHaveBeenLastCalledWith({ type: 'commitMessage/apply', message: 'Squash edited', mergeMessage: 'Merge edited' });
    });

    it('requires both messages and lets generation failures be corrected manually', () => {
        render(<CommitMessageWebview />);
        receive({ type: 'commitMessage/init', title: 'Squash + no-ff', message: 'Squash draft', mergeMessage: ' ', canGenerate: true });
        const apply = screen.getByRole('button', { name: 'Merge' });
        expect(apply).toBeDisabled();
        fireEvent.change(screen.getByRole('textbox', { name: 'Merge commit message' }), { target: { value: 'Merge edited' } });
        expect(apply).not.toBeDisabled();

        fireEvent.click(screen.getByRole('button', { name: 'Generate squash commit message' }));
        expect(bridge.postMessage).toHaveBeenLastCalledWith({ type: 'commitMessage/generate', requestId: '1' });
        receive({ type: 'commitMessage/generationError', requestId: '1', message: 'Generation unavailable' });
        expect(screen.getByRole('alert')).toHaveTextContent('Generation unavailable');
        expect(apply).not.toBeDisabled();
        fireEvent.change(screen.getByRole('textbox', { name: 'Squash commit message' }), { target: { value: ' ' } });
        expect(apply).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(bridge.postMessage).toHaveBeenLastCalledWith({ type: 'commitMessage/cancel' });
    });

    it('keeps keyboard focus on the split handle when squash generation finishes', async () => {
        render(<CommitMessageWebview />);
        receive({ type: 'commitMessage/init', title: 'Squash + no-ff', message: 'Squash draft', mergeMessage: 'Merge draft', canGenerate: true });
        receive({ type: 'commitMessage/generating', requestId: 'auto' });
        const handle = screen.getByRole('separator', { name: 'Resize squash and merge messages' });
        act(() => { handle.focus(); });
        receive({ type: 'commitMessage/generated', requestId: 'auto', message: 'Squash generated' });
        await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
        expect(handle).toHaveFocus();
        expect(screen.getByRole('button', { name: 'Merge' })).not.toBeDisabled();
    });
});

function receive(message: CommitMessageExtensionToWebviewMessage): void {
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: message })); });
}
