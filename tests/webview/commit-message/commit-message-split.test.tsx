// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommitMessageSplit } from '@webview/commit-message/commit-message-split';

describe('CommitMessageSplit', () => {
    let containerHeight = 505;
    let resize: (() => void) | undefined;
    const disconnect = vi.fn();

    beforeEach(() => {
        containerHeight = 505;
        resize = undefined;
        disconnect.mockClear();
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 500, containerHeight));
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: () => void) { resize = callback; }
            observe() {}
            disconnect() { disconnect(); }
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('starts at 70/30 and resizes with the pointer without remounting message fields', () => {
        renderSplit();
        const handle = screen.getByRole('separator', { name: 'Resize squash and merge messages' });
        const squash = screen.getByRole('textbox', { name: 'Squash message' });
        expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
        expect(handle).toHaveAttribute('aria-valuenow', '350');
        fireEvent.change(squash, { target: { value: 'Edited draft' } });

        fireEvent.pointerDown(handle, { pointerId: 1, clientY: 350 });
        fireEvent.pointerMove(handle, { pointerId: 1, clientY: 400 });
        fireEvent.pointerUp(handle, { pointerId: 1, clientY: 400 });

        expect(handle).toHaveAttribute('aria-valuenow', '400');
        expect(squash.closest('.commit-message-split-squash')).toHaveStyle({ height: '400px' });
        expect(screen.getByRole('textbox', { name: 'Squash message' })).toBe(squash);
        expect(squash).toHaveValue('Edited draft');
        expect(document.body.style.cursor).toBe('');
    });

    it('supports keyboard resizing and prevents either message pane from collapsing', () => {
        renderSplit();
        const handle = screen.getByRole('separator', { name: 'Resize squash and merge messages' });
        fireEvent.keyDown(handle, { key: 'Home' });
        expect(handle).toHaveAttribute('aria-valuenow', '96');
        fireEvent.keyDown(handle, { key: 'ArrowUp' });
        expect(handle).toHaveAttribute('aria-valuenow', '96');

        fireEvent.keyDown(handle, { key: 'End' });
        expect(handle).toHaveAttribute('aria-valuenow', '404');
        fireEvent.keyDown(handle, { key: 'ArrowDown' });
        expect(handle).toHaveAttribute('aria-valuenow', '404');
        fireEvent.keyDown(handle, { key: 'ArrowUp' });
        expect(handle).toHaveAttribute('aria-valuenow', '388');
    });

    it('keeps the chosen ratio across window sizes while respecting both minimum sizes', () => {
        const { unmount } = renderSplit();
        const handle = screen.getByRole('separator', { name: 'Resize squash and merge messages' });
        fireEvent.pointerDown(handle, { pointerId: 1, clientY: 350 });
        fireEvent.pointerUp(handle, { pointerId: 1, clientY: 400 });

        containerHeight = 1005;
        act(() => { resize?.(); });
        expect(handle).toHaveAttribute('aria-valuenow', '800');

        containerHeight = 205;
        act(() => { resize?.(); });
        expect(handle).toHaveAttribute('aria-valuenow', '104');
        containerHeight = 1005;
        act(() => { resize?.(); });
        expect(handle).toHaveAttribute('aria-valuenow', '800');
        unmount();
        expect(disconnect).toHaveBeenCalledOnce();
    });
});

function renderSplit() {
    return render(<CommitMessageSplit
        squash={<textarea aria-label="Squash message" defaultValue="Squash draft" />}
        merge={<textarea aria-label="Merge message" defaultValue="Merge draft" />}
    />);
}
