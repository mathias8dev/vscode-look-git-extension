import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ResizablePanel } from '@webview/shared/resizable-panel';
import { ResizeAxis } from '@webview/shared/resize-axis';
import { ResizeHandleSide } from '@webview/shared/resize-handle-side';
import {
    getMessageSplitLayout,
    MESSAGE_SPLIT_DEFAULT_RATIO,
    MESSAGE_SPLIT_HANDLE_SIZE,
    MESSAGE_SPLIT_MIN_SIZE,
} from '@webview/commit-message/commit-message-split-model';

interface CommitMessageSplitProps {
    readonly squash: ReactNode;
    readonly merge: ReactNode;
}

export function CommitMessageSplit({ squash, merge }: CommitMessageSplitProps) {
    const container = useRef<HTMLDivElement>(null);
    const [height, setHeight] = useState(0);
    const [ratio, setRatio] = useState(MESSAGE_SPLIT_DEFAULT_RATIO);
    const layout = getMessageSplitLayout(height, ratio);

    useLayoutEffect(() => {
        const element = container.current;
        if (!element) { return; }
        const measure = () => { setHeight(element.getBoundingClientRect().height); };
        measure();
        if (typeof ResizeObserver === 'undefined') {
            window.addEventListener('resize', measure);
            return () => { window.removeEventListener('resize', measure); };
        }
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => { observer.disconnect(); };
    }, []);

    return (
        <div
            ref={container}
            className="commit-message-split"
            style={{ minHeight: MESSAGE_SPLIT_MIN_SIZE * 2 + MESSAGE_SPLIT_HANDLE_SIZE }}
        >
            <ResizablePanel
                size={layout.size}
                defaultSize={layout.size}
                minSize={layout.minSize}
                maxSize={layout.maxSize}
                axis={ResizeAxis.Vertical}
                handleSide={ResizeHandleSide.End}
                ariaLabel="Resize squash and merge messages"
                title="Drag or use arrow keys to resize the message fields"
                onSizeChange={size => { setRatio(size / layout.availableSize); }}
            >
                {style => <div className="commit-message-split-squash" style={style}>{squash}</div>}
            </ResizablePanel>
            <div className="commit-message-split-merge" style={{ minHeight: MESSAGE_SPLIT_MIN_SIZE }}>{merge}</div>
        </div>
    );
}
