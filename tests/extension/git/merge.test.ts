import { MergeStrategy } from '@application/ports/merge-strategy';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitExecutionContext } from '@application/ports/git-runtime';
import { CliGitRuntime } from '@extension/git/cli-git-runtime';
import { GitCliBackend } from '@extension/git/git-cli-backend';
import { createTempGitRepo, type TempGitRepo } from '@tests/helpers/git-repo';

describe('noninteractive merge', () => {
    const repos: TempGitRepo[] = [];

    afterEach(() => {
        while (repos.length) { repos.pop()!.cleanup(); }
    });

    it.each([
        [false, false], [true, false], [false, true], [true, true],
    ] as const)('finishes with no-ff configured without opening an editor (squash: %s, fast-forward available: %s)', async (squash, fastForwardAvailable) => {
        const repo = createTempGitRepo();
        repos.push(repo);
        repo.commitFile('base.txt', 'base\n', 'base');
        repo.git(['checkout', '-b', 'feature']);
        repo.commitFile('feature.txt', 'feature\n', 'feature');
        repo.git(['checkout', 'main']);
        if (!fastForwardAvailable) { repo.commitFile('main.txt', 'main\n', 'main'); }
        repo.git(['config', 'merge.ff', 'false']);
        const previousHead = repo.gitTrim(['rev-parse', 'HEAD']);
        const context = {
            cwd: repo.cwd, gitDir: `${repo.cwd}/.git`, repositoryId: 'repo', worktreeId: 'repo', kind: 'main',
        } satisfies GitExecutionContext;
        const runtime = new CliGitRuntime((args, runtimeContext, options) => new GitCliBackend(runtimeContext.cwd).run(args, {
            ...options, env: { ...options?.env, GIT_EDITOR: 'false', GIT_MERGE_AUTOEDIT: 'yes' },
        }));

        await runtime.execute('merge', context, { ref: 'feature', options: { strategy: squash ? MergeStrategy.Squash : MergeStrategy.NoFastForward } });

        if (squash) {
            expect(repo.gitTrim(['rev-parse', 'HEAD'])).toBe(previousHead);
            expect(repo.git(['status', '--porcelain'])).toContain('A  feature.txt');
        } else {
            expect(repo.gitTrim(['show', '-s', '--format=%P', 'HEAD']).split(' ')).toHaveLength(2);
            expect(repo.gitTrim(['status', '--porcelain'])).toBe('');
        }
    });
});
