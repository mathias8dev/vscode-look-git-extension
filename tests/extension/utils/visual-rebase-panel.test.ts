import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { openVisualRebasePanel } from '@extension/utils/visual-rebase-panel';
import { CliGitRuntime } from '@extension/git/cli-git-runtime';
import { GitCliBackend } from '@extension/git/git-cli-backend';
import { RuntimeGitRepository } from '@extension/git/runtime-git-repository';
import { RuntimeWorktree } from '@extension/git/runtime-worktree';
import { createTempGitRepo, type TempGitRepo } from '@tests/helpers/git-repo';
import { resetVscodeMock } from '@tests/helpers/provider-runtime';
import { commands, window } from '@tests/mocks/vscode';

const GIT_OPERATION_POLL = { timeout: 30_000, interval: 50 };

describe('openVisualRebasePanel', () => {
    const repos: TempGitRepo[] = [];
    const storageDirs: string[] = [];

    afterEach(() => {
        while (repos.length) { repos.pop()!.cleanup(); }
        while (storageDirs.length) { fs.rmSync(storageDirs.pop()!, { recursive: true, force: true }); }
        resetVscodeMock();
    });

    it('closes the floating editor window when the panel is cancelled', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/cancel']);
        fixture.write('feature.txt', 'feature\n');
        fixture.commit('feature');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/cancel',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/cancel' });

        await expect.poll(() => panel?.disposed).toBe(true);
        expect(commands.calls).toContainEqual({ command: 'workbench.action.closeWindow', args: [] });
    });

    it('only closes the editor tab when opening the floating window failed', async () => {
        commands.failCommand('workbench.action.moveEditorToNewWindow', new Error('unsupported'));
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/cancel-fallback']);
        fixture.write('feature.txt', 'feature\n');
        fixture.commit('feature');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/cancel-fallback',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/cancel' });

        await expect.poll(() => panel?.disposed).toBe(true);
        expect(commands.calls.some(({ command }) => command === 'workbench.action.closeWindow')).toBe(false);
    });

    it('loads files for a selected commit and opens its diff in a pinned editor tab', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/inspect']);
        fixture.write('src/feature.ts', 'export const feature = true;\n');
        const featureHash = fixture.commit('feat: inspect commit');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/inspect',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({
            type: 'visualRebase/commitDetailsRequest',
            requestId: 'details-1',
            hash: featureHash,
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual({
            type: 'visualRebase/commitDetailsResponse',
            requestId: 'details-1',
            hash: featureHash,
            files: [expect.objectContaining({ status: 'A', filePath: 'src/feature.ts' })],
        });

        panel?.webview.messageHandler?.({
            type: 'visualRebase/openCommitDiff',
            commitHash: featureHash,
            status: 'A',
            filePath: 'src/feature.ts',
        });

        await expect.poll(() => commands.calls.find((call) => call.command === 'vscode.diff'), GIT_OPERATION_POLL).toBeDefined();
        const diffCall = commands.calls.find((call) => call.command === 'vscode.diff');
        expect(diffCall?.args[2]).toBe(`feature.ts (${featureHash.substring(0, 7)})`);
        expect(diffCall?.args[3]).toEqual({ preview: false });
    });

    it('does not post details for a superseded commit request', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/inspect-cancel']);
        fixture.write('feature.txt', 'feature\n');
        fixture.commit('feature');
        const runtime = await runtimeFor(fixture);
        vi.spyOn(runtime.repository, 'getCommitFiles').mockImplementation((hash, signal) => {
            if (hash !== 'slow-hash') {
                return Promise.resolve([{ status: 'M', filePath: 'src/current.ts' }]);
            }
            return new Promise((_, reject) => {
                signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
        });

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/inspect-cancel',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/commitDetailsRequest', requestId: 'details-slow', hash: 'slow-hash' });
        panel?.webview.messageHandler?.({ type: 'visualRebase/commitDetailsRequest', requestId: 'details-current', hash: 'current-hash' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual({
            type: 'visualRebase/commitDetailsResponse',
            requestId: 'details-current',
            hash: 'current-hash',
            files: [{ status: 'M', filePath: 'src/current.ts' }],
        });
        expect(panel?.webview.messages).not.toContainEqual(expect.objectContaining({ requestId: 'details-slow' }));
    });

    it('runs a visual rebase plan against a real repository', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/payments']);
        fixture.write('keep.txt', 'keep\n');
        const keepHash = fixture.commit('feat: keep');
        fixture.write('drop.txt', 'drop\n');
        const dropHash = fixture.commit('fix: drop me');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: keepHash, action: 'pick', message: 'feat: keep' },
                { hash: dropHash, action: 'drop', message: 'fix: drop me' },
            ],
        });

        await expect.poll(() => fixture.gitTrim(['log', '--format=%s', 'main..feature/payments']), GIT_OPERATION_POLL).toBe('feat: keep');
        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
    });

    it('handles successive reword and squash message edits in one visual rebase window', async () => {
        const fixture = track(createTempGitRepo());
        fixture.commitFile('base.txt', 'base\n', 'base');
        fixture.git(['checkout', '-q', '-b', 'feature/messages']);
        const first = fixture.commitFile('first.txt', 'first\n', 'first original');
        const second = fixture.commitFile('second.txt', 'second\n', 'second original');
        const third = fixture.commitFile('third.txt', 'third\n', 'third original');
        const runtime = await runtimeFor(fixture);
        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main', onto: 'main', branch: 'feature/messages',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({ type: 'visualRebase/start', plan: [
            { hash: first, action: 'reword', message: 'first edited' },
            { hash: second, action: 'reword', message: 'second edited' },
            { hash: third, action: 'squash', message: 'third original' },
        ] });
        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['log', '--reverse', '--format=%s', 'main..HEAD'])).toBe('first edited\nsecond edited');
        expect(fixture.gitTrim(['status', '--porcelain'])).toBe('');
        expect(window.webviewPanels).toHaveLength(1);
        expect(commands.calls.filter(call => call.command === 'workbench.action.focusWindow')).toHaveLength(1);
    });

    it('runs visual rebase with dirty working-tree changes through git autostash', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/autostash']);
        fixture.write('keep.txt', 'keep\n');
        const keepHash = fixture.commit('feat: keep');
        fixture.write('keep.txt', 'local edit\n');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/autostash',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: keepHash, action: 'pick', message: 'feat: keep' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.git(['status', '--short'])).toBe(' M keep.txt\n');
        expect(fs.readFileSync(path.join(fixture.cwd, 'keep.txt'), 'utf8')).toBe('local edit\n');
    });

    it('replays the plan onto the selected replay target', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'new-base']);
        fixture.write('new-base.txt', 'new base\n');
        fixture.commit('new base');
        const newBaseHash = fixture.gitTrim(['rev-parse', 'HEAD']);
        fixture.git(['checkout', '-q', 'main']);
        fixture.git(['checkout', '-q', '-b', 'feature/payments']);
        fixture.write('feature.txt', 'feature\n');
        const featureHash = fixture.commit('feat: feature');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'new-base',
            branch: 'feature/payments',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            rewriteAfter: 'main',
            replayOnto: 'new-base',
            plan: [
                { hash: featureHash, action: 'pick', message: 'feat: feature' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['merge-base', 'HEAD', 'new-base'])).toBe(newBaseHash);
        expect(fixture.gitTrim(['log', '--format=%s', 'new-base..feature/payments'])).toBe('feat: feature');
    });

    it('pauses a real repository for edit actions and can abort the rebase', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/payments']);
        fixture.write('edit.txt', 'edit\n');
        const editHash = fixture.commit('feat: edit me');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: editHash, action: 'edit', message: 'feat: edit me' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            reason: 'stopped',
        }));
        expect(rebaseDirectoryExists(fixture.cwd)).toBe(true);

        panel?.webview.messageHandler?.({ type: 'visualRebase/abort' });

        await expect.poll(() => rebaseDirectoryExists(fixture.cwd), GIT_OPERATION_POLL).toBe(false);
        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual({ type: 'visualRebase/aborted' });
    });

    it('previews a changed visual rebase setup', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/payments']);
        fixture.write('first.txt', 'first\n');
        fixture.commit('feat: first');
        fixture.write('second.txt', 'second\n');
        fixture.commit('feat: second');
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/previewRequest',
            requestId: 'preview-1',
            rewriteAfter: 'main',
            replayOnto: 'main',
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/previewResponse',
            requestId: 'preview-1',
            rewriteAfter: 'main',
            replayOnto: 'main',
            commits: expect.arrayContaining([
                expect.objectContaining({ message: 'feat: first' }),
                expect.objectContaining({ message: 'feat: second' }),
            ]),
        }));
    });

    it('marks a resolved rebase conflict as staged before continuing', async () => {
        const fixture = track(createTempGitRepo());
        const panel = await openSingleConflictPanel(fixture);

        fixture.write('conflict.txt', 'resolved\n');
        panel?.webview.messageHandler?.({ type: 'visualRebase/markResolved', filePath: 'conflict.txt' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            message: 'All conflicts marked resolved. Continue the rebase.',
            reason: 'stopped',
        }));
        expect(fixture.gitTrim(['status', '--short'])).toBe('M  conflict.txt');

        panel?.webview.messageHandler?.({ type: 'visualRebase/continue' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['status', '--short'])).toBe('');
        expect(fixture.gitTrim(['show', 'HEAD:conflict.txt'])).toBe('resolved');
    });

    it('accepts incoming conflict content and stages it before continuing', async () => {
        const fixture = track(createTempGitRepo());
        const panel = await openSingleConflictPanel(fixture);

        panel?.webview.messageHandler?.({ type: 'visualRebase/acceptIncoming', filePath: 'conflict.txt' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            message: 'Accepted conflict side. Continue the rebase.',
            reason: 'stopped',
        }));
        expect(fixture.gitTrim(['status', '--short'])).toBe('M  conflict.txt');

        panel?.webview.messageHandler?.({ type: 'visualRebase/continue' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['status', '--short'])).toBe('');
        expect(fixture.gitTrim(['show', 'HEAD:conflict.txt'])).toBe('feature');
    });

    it('accepts yours conflict content and stages it before continuing', async () => {
        const fixture = track(createTempGitRepo());
        const panel = await openSingleConflictPanel(fixture);

        panel?.webview.messageHandler?.({ type: 'visualRebase/acceptYours', filePath: 'conflict.txt' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            message: 'Accepted conflict side. No changes remain; skip this commit to continue the rebase.',
            reason: 'stopped',
        }));
        expect(fixture.gitTrim(['status', '--short'])).toBe('');

        panel?.webview.messageHandler?.({ type: 'visualRebase/skip' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['status', '--short'])).toBe('');
        expect(fixture.gitTrim(['show', 'HEAD:conflict.txt'])).toBe('main');
    });

    it('runs a merge-aware visual rebase plan against a real repository', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/merge-aware']);
        fixture.write('feature-a.txt', 'feature a\n');
        const firstHash = fixture.commit('feat: first');
        fixture.git(['checkout', '-q', '-b', 'topic/merge-aware']);
        fixture.write('topic.txt', 'topic\n');
        const topicHash = fixture.commit('feat: topic');
        fixture.git(['checkout', '-q', 'feature/merge-aware']);
        fixture.write('feature-b.txt', 'feature b\n');
        const secondHash = fixture.commit('feat: second');
        fixture.git(['merge', '--no-ff', '-m', 'merge topic', 'topic/merge-aware']);
        const mergeHash = fixture.gitTrim(['rev-parse', 'HEAD']);
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/merge-aware',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/init',
            commits: expect.arrayContaining([
                expect.objectContaining({ hash: mergeHash, action: 'merge', isMerge: true }),
            ]),
        }));

        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: firstHash, action: 'pick', message: 'feat: first' },
                { hash: topicHash, action: 'pick', message: 'feat: topic' },
                { hash: secondHash, action: 'pick', message: 'feat: second' },
                { hash: mergeHash, action: 'merge', message: 'merge topic' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
    });

    it('reports files conflicted while recreating a merge commit', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('conflict.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'new-base']);
        fixture.write('new-base.txt', 'new base\n');
        fixture.commit('new base');
        fixture.git(['checkout', '-q', 'main']);
        fixture.git(['checkout', '-q', '-b', 'feature/merge-conflict']);
        fixture.write('conflict.txt', 'feature\n');
        const featureHash = fixture.commit('feat: feature side');
        fixture.git(['checkout', '-q', 'main']);
        fixture.git(['checkout', '-q', '-b', 'topic/merge-conflict']);
        fixture.write('conflict.txt', 'topic\n');
        const topicHash = fixture.commit('feat: topic side');
        fixture.git(['checkout', '-q', 'feature/merge-conflict']);
        expect(() => fixture.git(['merge', '--no-ff', '-m', 'merge conflicting topic', 'topic/merge-conflict'])).toThrow();
        fixture.write('conflict.txt', 'resolved merge\n');
        fixture.git(['add', 'conflict.txt']);
        fixture.git(['commit', '-q', '-m', 'merge conflicting topic']);
        const mergeHash = fixture.gitTrim(['rev-parse', 'HEAD']);
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'new-base',
            branch: 'feature/merge-conflict',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            rewriteAfter: 'main',
            replayOnto: 'new-base',
            plan: [
                { hash: featureHash, action: 'pick', message: 'feat: feature side' },
                { hash: topicHash, action: 'pick', message: 'feat: topic side' },
                { hash: mergeHash, action: 'merge', message: 'merge conflicting topic' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            reason: 'conflicts',
            message: 'Rebase paused with conflicts.',
            details: expect.stringContaining('git rebase'),
            conflictFiles: expect.arrayContaining([
                expect.objectContaining({
                    filePath: 'conflict.txt',
                    state: 'unmerged',
                }),
            ]),
        }));
        expect(fixture.gitTrim(['status', '--short'])).toContain('UU conflict.txt');
    });

    it('rewords a merge commit in a merge-aware visual rebase plan', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/merge-reword']);
        fixture.write('feature-a.txt', 'feature a\n');
        const firstHash = fixture.commit('feat: first');
        fixture.git(['checkout', '-q', '-b', 'topic/merge-reword']);
        fixture.write('topic.txt', 'topic\n');
        const topicHash = fixture.commit('feat: topic');
        fixture.git(['checkout', '-q', 'feature/merge-reword']);
        fixture.write('feature-b.txt', 'feature b\n');
        const secondHash = fixture.commit('feat: second');
        fixture.git(['merge', '--no-ff', '-m', 'merge topic', 'topic/merge-reword']);
        const mergeHash = fixture.gitTrim(['rev-parse', 'HEAD']);
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/merge-reword',
        });
        const panel = window.webviewPanels[0];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: firstHash, action: 'pick', message: 'feat: first' },
                { hash: topicHash, action: 'pick', message: 'feat: topic' },
                { hash: secondHash, action: 'pick', message: 'feat: second' },
                { hash: mergeHash, action: 'reword', message: 'merge: topic rewritten' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['log', '-1', '--format=%s'])).toBe('merge: topic rewritten');
        expect(fixture.gitTrim(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
    });

    it('detects an in-progress rebase when the panel is reopened', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/payments']);
        fixture.write('edit.txt', 'edit\n');
        const editHash = fixture.commit('feat: edit me');
        const runtime = await runtimeFor(fixture);

        const storage = storageUri();
        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storage, {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const firstPanel = window.webviewPanels[0];
        firstPanel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        firstPanel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: editHash, action: 'edit', message: 'feat: edit me' },
            ],
        });
        await expect.poll(() => firstPanel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            reason: 'stopped',
        }));
        expect(fs.existsSync(path.join(fixture.cwd, '.git', 'look-git'))).toBe(false);

        firstPanel?.dispose();
        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storage, {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const reopenedPanel = window.webviewPanels[1];
        reopenedPanel?.webview.messageHandler?.({ type: 'visualRebase/ready' });

        await expect.poll(() => reopenedPanel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            message: 'Interactive rebase already in progress.',
            reason: 'stopped',
        }));
        expect(reopenedPanel?.webview.messages).toContainEqual(expect.objectContaining({
            type: 'visualRebase/init',
            commits: [],
        }));

        reopenedPanel?.webview.messageHandler?.({ type: 'visualRebase/abort' });

        await expect.poll(() => rebaseDirectoryExists(fixture.cwd), GIT_OPERATION_POLL).toBe(false);
    });

    it('restores the persisted editor runtime when continuing from a reopened panel', async () => {
        const fixture = track(createTempGitRepo());
        fixture.write('base.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/payments']);
        fixture.write('edit.txt', 'edit\n');
        const editHash = fixture.commit('feat: edit me');
        fixture.write('reword.txt', 'reword\n');
        const rewordHash = fixture.commit('feat: reword me');
        const runtime = await runtimeFor(fixture);
        const storage = storageUri();

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storage, {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const firstPanel = window.webviewPanels[0];
        firstPanel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        firstPanel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: editHash, action: 'edit', message: 'feat: edit me' },
                { hash: rewordHash, action: 'reword', message: 'feat: reworded after reopen' },
            ],
        });
        await expect.poll(() => firstPanel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            reason: 'stopped',
        }));

        firstPanel?.dispose();
        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storage, {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/payments',
        });
        const reopenedPanel = window.webviewPanels[1];
        reopenedPanel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        reopenedPanel?.webview.messageHandler?.({ type: 'visualRebase/continue' });

        await expect.poll(() => reopenedPanel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({ type: 'visualRebase/completed' }));
        expect(fixture.gitTrim(['log', '--format=%s', 'main..feature/payments'])).toBe('feat: reworded after reopen\nfeat: edit me');
    });

    function track(repo: TempGitRepo): TempGitRepo {
        repos.push(repo);
        return repo;
    }

    async function openSingleConflictPanel(fixture: TempGitRepo) {
        fixture.write('conflict.txt', 'base\n');
        fixture.commit('base');
        fixture.git(['checkout', '-q', '-b', 'feature/conflict']);
        fixture.write('conflict.txt', 'feature\n');
        const featureHash = fixture.commit('feat: conflict');
        fixture.git(['checkout', '-q', 'main']);
        fixture.write('conflict.txt', 'main\n');
        fixture.commit('main conflict');
        fixture.git(['checkout', '-q', 'feature/conflict']);
        const runtime = await runtimeFor(fixture);

        await openVisualRebasePanel(runtime.repository, runtime.worktree, vscode.Uri.file('/ext'), storageUri(), {
            upstream: 'main',
            onto: 'main',
            branch: 'feature/conflict',
        });
        const panel = window.webviewPanels[window.webviewPanels.length - 1];
        panel?.webview.messageHandler?.({ type: 'visualRebase/ready' });
        panel?.webview.messageHandler?.({
            type: 'visualRebase/start',
            plan: [
                { hash: featureHash, action: 'pick', message: 'feat: conflict' },
            ],
        });

        await expect.poll(() => panel?.webview.messages, GIT_OPERATION_POLL).toContainEqual(expect.objectContaining({
            type: 'visualRebase/paused',
            reason: 'conflicts',
            conflictFiles: expect.arrayContaining([
                expect.objectContaining({
                    filePath: 'conflict.txt',
                    indexStatus: 'U',
                    workTreeStatus: 'U',
                    state: 'unmerged',
                }),
            ]),
        }));
        expect(fixture.gitTrim(['status', '--short'])).toContain('UU conflict.txt');
        return panel;
    }

    async function runtimeFor(fixture: TempGitRepo): Promise<{ readonly repository: RuntimeGitRepository; readonly worktree: RuntimeWorktree }> {
        const runtime = new CliGitRuntime((args, context, options) => new GitCliBackend(context.cwd).run(args, options));
        const backend = new GitCliBackend(fixture.cwd);
        const gitDir = (await backend.run(['rev-parse', '--absolute-git-dir'])).trim();
        const head = (await backend.run(['rev-parse', 'HEAD'])).trim();
        const branch = fixture.gitTrim(['branch', '--show-current']) || undefined;
        return {
            repository: new RuntimeGitRepository({
                repoId: 'visual-rebase-test',
                cwd: fixture.cwd,
                gitDir,
                kind: 'main',
                label: 'visual-rebase-test',
            }, runtime),
            worktree: new RuntimeWorktree({
                repoId: 'visual-rebase-test',
                worktreeId: 'visual-rebase-test-main',
                path: fixture.cwd,
                gitDir,
                repositoryKind: 'main',
                isMain: true,
                head,
                branch,
                dirty: false,
            }, runtime),
        };
    }

    function storageUri(): vscode.Uri {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-git-storage-'));
        storageDirs.push(dir);
        return vscode.Uri.file(dir);
    }

    function rebaseDirectoryExists(cwd: string): boolean {
        return fs.existsSync(path.join(cwd, '.git', 'rebase-merge')) || fs.existsSync(path.join(cwd, '.git', 'rebase-apply'));
    }
});
