import { useEffect, useRef } from 'react';
import { Codicon } from '@webview/shared/codicon';
import { CommitMessageSplit } from '@webview/commit-message/commit-message-split';

interface CommitMessageEditorProps {
    readonly title: string;
    readonly message: string;
    readonly mergeMessage?: string;
    readonly canGenerate: boolean;
    readonly generating: boolean;
    readonly generationError: string | undefined;
    readonly focusToken: number;
    readonly onMessageChange: (message: string) => void;
    readonly onMergeMessageChange?: (message: string) => void;
    readonly onGenerate: () => void;
    readonly onApply: () => void;
    readonly onCancel: () => void;
}

export function CommitMessageEditor({
    title,
    message,
    mergeMessage,
    canGenerate,
    generating,
    generationError,
    focusToken,
    onMessageChange,
    onMergeMessageChange,
    onGenerate,
    onApply,
    onCancel,
}: CommitMessageEditorProps) {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const mergeTextareaRef = useRef<HTMLTextAreaElement>(null);
    const messageLengthRef = useRef(message.length);

    useEffect(() => {
        messageLengthRef.current = message.length;
    }, [message.length]);

    useEffect(() => {
        const frame = requestAnimationFrame(() => {
            if (mergeTextareaRef.current === document.activeElement || document.activeElement?.getAttribute('role') === 'separator') { return; }
            textareaRef.current?.focus();
            textareaRef.current?.setSelectionRange(messageLengthRef.current, messageLengthRef.current);
        });
        return () => cancelAnimationFrame(frame);
    }, [focusToken]);

    const paired = mergeMessage !== undefined;
    const canCommit = !generating && message.trim().length > 0 && (!paired || mergeMessage.trim().length > 0);
    const generateLabel = paired ? 'Generate squash commit message' : 'Generate commit message';
    const messageField = (
        <label className="commit-message-editor-field">
            <span>{paired ? 'Squash commit message' : 'Commit message'}</span>
            <textarea
                ref={textareaRef}
                className="commit-message-editor-textarea"
                value={message}
                disabled={generating}
                spellCheck="false"
                onChange={(event) => { onMessageChange(event.target.value); }}
            />
        </label>
    );

    return (
        <main className="commit-message-editor">
            <header className="commit-message-editor-header">
                <h1>{title}</h1>
                <button
                    className="commit-message-editor-icon-button"
                    type="button"
                    title="Cancel"
                    aria-label="Cancel"
                    onClick={onCancel}
                >
                    <Codicon name="close" />
                </button>
            </header>
            <div className="commit-message-editor-fields">
                {paired ? (
                    <CommitMessageSplit
                        squash={messageField}
                        merge={
                            <label className="commit-message-editor-field">
                                <span>Merge commit message</span>
                                <textarea
                                    ref={mergeTextareaRef}
                                    className="commit-message-editor-textarea"
                                    value={mergeMessage}
                                    spellCheck="false"
                                    onChange={(event) => { onMergeMessageChange?.(event.target.value); }}
                                />
                            </label>
                        }
                    />
                ) : messageField}
            </div>
            <div className="commit-message-editor-bottom">
                <footer className="commit-message-editor-actions">
                    <div className="commit-message-editor-secondary-actions">
                        {canGenerate ? (
                            <button
                                className="commit-message-editor-generate"
                                type="button"
                                disabled={generating}
                                title={generating ? 'Generating commit message' : generateLabel}
                                aria-label={generating ? 'Generating commit message' : generateLabel}
                                onClick={onGenerate}
                            >
                                <Codicon name={generating ? 'loading' : 'sparkle'} spin={generating} />
                                <span>Generate</span>
                            </button>
                        ) : null}
                    </div>
                    <button
                        className="commit-message-editor-commit"
                        type="button"
                        disabled={!canCommit}
                        onClick={onApply}
                    >
                        <Codicon name="check" />
                        <span>{paired ? 'Merge' : 'Commit'}</span>
                    </button>
                </footer>
                {generationError ? (
                    <div className="commit-message-editor-error" role="alert">{generationError}</div>
                ) : null}
            </div>
        </main>
    );
}
