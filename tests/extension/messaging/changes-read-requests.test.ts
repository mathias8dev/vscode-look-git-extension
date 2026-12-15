import { describe, expect, it, vi } from 'vitest';
import type { ChangesExtensionToWebviewMessage, ChangesWebviewToExtensionMessage } from '@protocol/changes/messages';
import { ChangesMessageRouter } from '@extension/messaging/changes-message-router';

describe('ChangesMessageRouter read failures', () => {
    it.each([
        { type: 'changes/getSubmoduleStatus', path: 'modules/lib', requestId: 'status' },
        { type: 'changes/getStashFiles', index: 0, requestId: 'stash' },
        { type: 'changes/getSubmoduleStashFiles', submodulePath: 'modules/lib', index: 0, requestId: 'submodule-stash' },
    ] satisfies readonly ChangesWebviewToExtensionMessage[])('reports $type errors without a refresh that would immediately retry the failed read', async (request) => {
        const messages: ChangesExtensionToWebviewMessage[] = [];
        const refresh = vi.fn(async () => {});
        const router = new ChangesMessageRouter(
            { currentContext: undefined, contexts: [] }, (message) => { messages.push(message); }, refresh,
        );
        router.setKnownSubmodulePaths([]);

        await router.handle(request);

        expect(messages).toContainEqual(expect.objectContaining({ type: 'changes/error', requestId: request.requestId }));
        expect(refresh).not.toHaveBeenCalled();
    });
});
