export const MESSAGE_SPLIT_MIN_SIZE = 96;
export const MESSAGE_SPLIT_HANDLE_SIZE = 5;
export const MESSAGE_SPLIT_DEFAULT_RATIO = 0.7;

export function getMessageSplitLayout(height: number, ratio: number) {
    const availableSize = Math.max(MESSAGE_SPLIT_MIN_SIZE * 2, height - MESSAGE_SPLIT_HANDLE_SIZE);
    const minSize = MESSAGE_SPLIT_MIN_SIZE;
    const maxSize = availableSize - minSize;
    const size = Math.min(maxSize, Math.max(minSize, availableSize * ratio));
    return { availableSize, minSize, maxSize, size };
}
