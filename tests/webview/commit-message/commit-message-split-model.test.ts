import { describe, expect, it } from 'vitest';
import { getMessageSplitLayout } from '@webview/commit-message/commit-message-split-model';

describe('commit message split layout', () => {
    it.each([
        { height: 505, ratio: 0.7, size: 350, maxSize: 404 },
        { height: 1005, ratio: 0.8, size: 800, maxSize: 904 },
        { height: 205, ratio: 0.7, size: 104, maxSize: 104 },
        { height: 50, ratio: 0.7, size: 96, maxSize: 96 },
        { height: 505, ratio: 0, size: 96, maxSize: 404 },
        { height: 505, ratio: 1, size: 404, maxSize: 404 },
    ])('allocates $size pixels to squash within a $height pixel split at ratio $ratio', ({ height, ratio, size, maxSize }) => {
        expect(getMessageSplitLayout(height, ratio)).toMatchObject({ minSize: 96, maxSize, size });
    });
});
