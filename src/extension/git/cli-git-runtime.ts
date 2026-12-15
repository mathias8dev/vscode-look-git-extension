import { MergeStrategy } from '@application/ports/merge-strategy';
import { PullStrategy } from '@application/ports/pull-strategy';
import { mergeSquashNoFastForward } from '@extension/git/merge-squash-no-ff';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Page } from '@core/git/domain/page';
import { ChangedFilesPage } from '@core/git/domain/git-comparison';
import { GitOutputFormat } from '@application/ports/git-output-format';
import type { GitRunOptions } from '@application/ports/git-backend';
import { parseNumstat } from '@core/parsing/parse-numstat';
import { parseRemoteTagRefs } from '@core/parsing/parse-remote-tag-refs';
import { parseDiffRawZ } from '@core/parsing/parse-diff-raw';
import type { GitExec } from '@extension/git/git-exec';
import { queryAllBranches, queryAllTags, queryCommitFiles, queryCommitLineRangeLog, queryCommitLog, queryCommitMessage, queryCurrentBranch, queryGraphLog } from '@extension/git/queries/query-graph';
import { queryStatus, queryStashList } from '@extension/git/queries/query-status';
import { parseNameStatusZ } from '@core/parsing/parse-name-status';
import { querySubmoduleStatus, updateSubmodule } from '@extension/git/queries/query-submodules';
import { addWorktree, queryWorktrees, removeWorktree } from '@extension/git/queries/query-worktrees';
import { UnsupportedGitOperationError, type GitExecutionContext, type GitRuntime } from '@application/ports/git-runtime';
import type { SemanticGitOperation } from '@application/ports/git-operation';
import { GitPushOutcome, type CommitGraphQuery, type ConflictStageContents, type RebaseOptions } from '@application/ports/git-capabilities';
import { normalizePathForComparison, samePath } from '@extension/utils/path-compare';
import { pushBranchRefspec } from '@core/git/push-branch-refspec';
import { parsePushUpstream, type PushUpstream } from '@core/parsing/parse-push-upstream';

interface CliInvocation {
    readonly args: readonly string[];
    readonly outputFormat?: GitOutputFormat;
}

export type CliGitRuntimeProcess = (
    args: readonly string[],
    context: GitExecutionContext,
    options: GitRunOptions,
) => Promise<string | Uint8Array>;

export class CliGitRuntime implements GitRuntime {
    private readonly runProcess: CliGitRuntimeProcess;

    constructor(runProcess: CliGitRuntimeProcess) {
        // A removed .git marker must never redirect a runtime action to an ancestor repository.
        this.runProcess = (args, context, options) => runProcess(args, context, {
            ...options,
            env: { ...options.env, GIT_CEILING_DIRECTORIES: path.dirname(normalizePathForComparison(context.cwd)) },
        });
    }

    supports(operation: SemanticGitOperation): boolean {
        return operation in CLI_INVOCATIONS || operation in CLI_HANDLERS;
    }

    async execute<TInput = unknown, TResult = unknown>(
        operation: SemanticGitOperation,
        context: GitExecutionContext,
        input: TInput,
        signal?: AbortSignal,
    ): Promise<TResult> {
        const handler = CLI_HANDLERS[operation];
        if (handler) {
            return await handler(input, this.runProcess, context, signal) as TResult;
        }

        const buildInvocation = CLI_INVOCATIONS[operation];
        if (!buildInvocation) {
            throw new UnsupportedGitOperationError(operation, context);
        }

        const invocation = buildInvocation(input);
        const output = await this.runProcess(invocation.args, context, { signal, outputFormat: invocation.outputFormat });
        const result = invocation.outputFormat === GitOutputFormat.Bytes ? byteOutput(output) : resultFor(operation, textOutput(output).trim());
        return result as TResult; // The semantic operation contract determines TResult at the caller.
    }
}

type CliInvocationBuilder = (input: unknown) => CliInvocation;
type CliSemanticHandler = (
    input: unknown,
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
) => Promise<unknown>;

const CLI_INVOCATIONS: Partial<Record<SemanticGitOperation, CliInvocationBuilder>> = {
    listRemotes: () => ({ args: ['remote'] }),
    resolveRef: (input) => ({ args: ['rev-parse', requiredString(input, 'ref')] }),
    updateRef: (input) => ({ args: ['update-ref', requiredStringField(input, 'ref'), requiredStringField(input, 'newValue')] }),
    fetch: (input) => ({ args: fetchArgs(input, false) }),
    fetchAll: (input) => ({ args: fetchArgs(input, true) }),
    pruneRemote: (input) => ({ args: ['remote', 'prune', requiredString(input, 'remote')] }),
    getRemoteUrl: (input) => ({ args: ['remote', 'get-url', requiredString(input, 'remote')] }),
    setRemoteUrl: (input) => ({ args: ['remote', 'set-url', requiredStringField(input, 'remote'), requiredStringField(input, 'url')] }),
    addRemote: (input) => ({ args: ['remote', 'add', requiredStringField(input, 'name'), requiredStringField(input, 'url')] }),
    removeRemote: (input) => ({ args: ['remote', 'remove', requiredString(input, 'remote')] }),
    getFileAtRevision: (input) => ({ args: ['show', '--textconv', `${requiredStringField(input, 'revision')}:${requiredStringField(input, 'path')}`], outputFormat: GitOutputFormat.Bytes }),
    getFileFromIndex: (input) => ({ args: ['show', '--textconv', `:${requiredStringField(input, 'path')}`], outputFormat: GitOutputFormat.Bytes }),
    createBranch: (input) => ({ args: createBranchArgs(input) }),
    renameBranch: (input) => ({ args: ['branch', '-m', requiredStringField(input, 'oldName'), requiredStringField(input, 'newName')] }),
    deleteBranch: (input) => ({ args: deleteBranchArgs(input) }),
    setUpstream: (input) => ({ args: ['branch', '--set-upstream-to', requiredStringField(input, 'upstream'), requiredStringField(input, 'branch')] }),
    createTag: (input) => ({ args: createTagArgs(input) }),
    deleteTag: (input) => ({ args: ['tag', '-d', requiredStringField(input, 'name')] }),
    stage: (input) => ({ args: ['add', '--', ...requiredStringArrayField(input, 'paths')] }),
    stageAll: () => ({ args: ['add', '-A'] }),
    unstage: (input) => ({ args: ['reset', 'HEAD', '--', ...requiredStringArrayField(input, 'paths')] }),
    unstageAll: () => ({ args: ['reset', 'HEAD'] }),
    discard: (input) => ({ args: ['checkout', '--', ...requiredStringArrayField(input, 'paths')] }),
    markResolved: (input) => ({ args: ['add', '--', ...requiredStringArrayField(input, 'paths')] }),
    commit: (input) => ({ args: commitArgs(input, false) }),
    amendCommit: (input) => ({ args: commitArgs(input, true) }),
    applyStash: (input) => ({ args: ['stash', 'apply', requiredStringField(input, 'stash')] }),
    popStash: (input) => ({ args: ['stash', 'pop', requiredStringField(input, 'stash')] }),
    dropStash: (input) => ({ args: ['stash', 'drop', requiredString(input, 'stash')] }),
    clearStashes: () => ({ args: ['stash', 'clear'] }),
    getStashSummary: (input) => ({ args: ['stash', 'show', '--include-untracked', '--stat', requiredStringField(input, 'stash')] }),
    checkout: (input) => ({ args: checkoutArgs(input) }),
    checkoutNewBranch: (input) => ({ args: checkoutNewBranchArgs(input) }),
    restorePaths: (input) => ({ args: restorePathsArgs(input) }),
    restoreStaged: (input) => ({ args: ['restore', '--staged', '--', ...requiredStringArrayField(input, 'paths')] }),
    restoreWorkingTree: (input) => ({ args: ['restore', '--', ...requiredStringArrayField(input, 'paths')] }),
    continueMerge: () => ({ args: ['-c', 'core.editor=true', 'merge', '--continue'] }),
    abortMerge: () => ({ args: ['merge', '--abort'] }),
    quitMerge: () => ({ args: ['merge', '--quit'] }),
    abortRebase: () => ({ args: ['rebase', '--abort'] }),
    quitRebase: () => ({ args: ['rebase', '--quit'] }),
    cherryPick: (input) => ({ args: cherryPickArgs(input) }),
    continueCherryPick: () => ({ args: ['cherry-pick', '--continue'] }),
    abortCherryPick: () => ({ args: ['cherry-pick', '--abort'] }),
    skipCherryPick: () => ({ args: ['cherry-pick', '--skip'] }),
    revertCommit: (input) => ({ args: revertCommitArgs(input) }),
    continueRevert: () => ({ args: ['revert', '--continue'] }),
    abortRevert: () => ({ args: ['revert', '--abort'] }),
    skipRevert: () => ({ args: ['revert', '--skip'] }),
    resetSoft: (input) => ({ args: ['reset', '--soft', requiredString(input, 'ref')] }),
    resetMixed: (input) => ({ args: ['reset', '--mixed', requiredString(input, 'ref')] }),
    resetHard: (input) => ({ args: ['reset', '--hard', requiredString(input, 'ref')] }),
    resetKeep: (input) => ({ args: ['reset', '--keep', requiredString(input, 'ref')] }),
    resetPaths: (input) => ({ args: resetPathsArgs(input) }),
    undoLastCommit: (input) => ({ args: ['reset', `--${requiredStringField(input, 'mode')}`, 'HEAD~1'] }),
    cleanUntracked: (input) => ({ args: cleanArgs('cleanUntracked', input) }),
    cleanIgnored: (input) => ({ args: cleanArgs('cleanIgnored', input) }),
    pull: (input) => ({ args: pullArgs(input) }),
    pushRef: (input) => ({ args: ['push', requiredStringField(input, 'remote'), `${stringField(input, 'sourceRef')}:${requiredStringField(input, 'destinationRef')}`] }),
    pushTags: (input) => ({ args: ['push', requiredStringField(input, 'remote'), '--tags'] }),
    forcePushWithLease: (input) => ({ args: ['push', '--force-with-lease', requiredStringField(input, 'remote'), requiredStringField(input, 'branch')] }),
    getMergeBase: (input) => ({ args: ['merge-base', requiredStringField(input, 'leftRef'), requiredStringField(input, 'rightRef')] }),
    getUserName: () => ({ args: ['config', 'user.name'] }),
    addDetachedWorktree: (input) => ({ args: ['worktree', 'add', '--detach', requiredStringField(input, 'path'), requiredStringField(input, 'ref')] }),
    lockWorktree: (input) => ({ args: ['worktree', 'lock', requiredStringField(input, 'worktree')] }),
    unlockWorktree: (input) => ({ args: ['worktree', 'unlock', requiredStringField(input, 'worktree')] }),
    deleteRemoteBranch: (input) => ({ args: ['push', requiredStringField(input, 'remote'), '--delete', requiredStringField(input, 'branch')] }),
};

const CLI_HANDLERS: Partial<Record<SemanticGitOperation, CliSemanticHandler>> = {
    rebase: async (input, runProcess, context, signal) => {
        const options = rebaseOptions(input);
        await runTrimmed(runProcess, context, rebaseArgs(requiredStringField(input, 'upstream'), optionalStringField(input, 'branch'), options), signal, options.editorEnv);
    },
    merge: async (input, runProcess, context, signal) => {
        const options = objectField(input, 'options');
        if (optionalStringField(options, 'strategy') === MergeStrategy.SquashNoFastForward) {
            await mergeSquashNoFastForward(trimmedExec(runProcess, context), requiredStringField(input, 'ref'), {
                squashMessage: optionalStringField(options, 'squashMessage'),
                message: optionalStringField(options, 'message'),
                noCommit: optionalBooleanField(options, 'noCommit'),
            }, signal);
            return;
        }
        await runTrimmed(runProcess, context, mergeArgs(input), signal);
    },
    stash: async (input, runProcess, context, signal) => {
        await createStash(input, runProcess, context, signal);
    },
    getStatus: async (_input, runProcess, context, signal) => {
        return await queryStatus(readonlyRawExec(runProcess, context), signal);
    },
    getConflictStages: async (input, runProcess, context, signal) => {
        return await readConflictStages(runProcess, context, requiredStringField(input, 'path'), signal);
    },
    listBranches: async (_input, runProcess, context, signal) => {
        const roRaw = readonlyRawExec(runProcess, context);
        return await queryAllBranches(roRaw, (s) => queryCurrentBranch(readonlyTrimmedExec(runProcess, context), s), signal);
    },
    listRemoteBranches: async (_input, runProcess, context, signal) => {
        const roRaw = readonlyRawExec(runProcess, context);
        return (await queryAllBranches(roRaw, (s) => queryCurrentBranch(readonlyTrimmedExec(runProcess, context), s), signal))
            .filter((branch) => branch.isRemote);
    },
    listTags: async (_input, runProcess, context, signal) => {
        return await queryAllTags(readonlyRawExec(runProcess, context), signal);
    },
    listRemoteTags: async (input, runProcess, context, signal) => {
        const names = requiredStringArrayField(input, 'names');
        if (names.length === 0) { return []; }
        if (names.length > 50) { throw new Error('Check at most 50 remote tags per request.'); }
        const output = await runProcess(['ls-remote', '--refs', '--tags', '--', requiredStringField(input, 'remote'),
            ...names.map(name => `refs/tags/${name}`)], context, { signal, env: { GIT_TERMINAL_PROMPT: '0' } });
        return parseRemoteTagRefs(textOutput(output));
    },
    listWorktrees: async (_input, runProcess, context, signal) => {
        return await queryWorktrees(readonlyRawExec(runProcess, context), { resolveMainWorktreePath: context.kind === 'submodule' }, signal);
    },
    addWorktree: async (input, runProcess, context, signal) => {
        await addWorktree(
            trimmedExec(runProcess, context),
            requiredStringField(input, 'path'),
            requiredStringField(input, 'branch'),
            optionalBooleanField(input, 'createNew') ?? false,
            optionalStringField(input, 'startPoint'),
            signal,
        );
    },
    removeWorktree: async (input, runProcess, context, signal) => {
        await removeWorktree(trimmedExec(runProcess, context), requiredStringField(input, 'worktree'), optionalBooleanField(input, 'force') ?? false, signal);
    },
    listSubmodules: async (_input, runProcess, context, signal) => {
        return await querySubmoduleStatus(readonlyRawExec(runProcess, context), signal);
    },
    getSubmoduleStatus: async (input, runProcess, context, signal) => {
        const path = requiredStringField(input, 'path');
        const submodules = await querySubmoduleStatus(readonlyRawExec(runProcess, context), signal);
        const submodule = submodules.find((candidate) => candidate.path === path);
        if (!submodule) {
            throw new Error(`Submodule "${path}" was not found.`);
        }
        return submodule;
    },
    updateSubmodule: async (input, runProcess, context, signal) => {
        const options = objectField(input, 'options');
        await updateSubmodule(trimmedExec(runProcess, context), requiredStringField(input, 'path'), {
            init: booleanOption(options, 'init'),
            recursive: booleanOption(options, 'recursive'),
            remote: booleanOption(options, 'remote'),
        }, signal);
    },
    initSubmodule: async (input, runProcess, context, signal) => {
        await updateSubmodule(trimmedExec(runProcess, context), requiredStringField(input, 'path'), { init: true }, signal);
    },
    acceptOurs: async (input, runProcess, context, signal) => {
        await acceptConflictSide(trimmedExec(runProcess, context), 'ours', requiredStringArrayField(input, 'paths'), signal);
    },
    acceptTheirs: async (input, runProcess, context, signal) => {
        await acceptConflictSide(trimmedExec(runProcess, context), 'theirs', requiredStringArrayField(input, 'paths'), signal);
    },
    listStashes: async (input, runProcess, context, signal) => {
        const pageRequest = pageRequestFromInput(input);
        const items = await queryStashList(readonlyTrimmedExec(runProcess, context), signal);
        return pageFromOffset(items, pageRequest.limit, decodeOffset(pageRequest.encodedCursor));
    },
    getStashFiles: async (input, runProcess, context, signal) => {
        const output = await readonlyRawExec(runProcess, context)(
            ['stash', 'show', '--include-untracked', '--name-status', '-M', '-z', requiredStringField(input, 'stash')],
            signal,
        );
        return output ? parseNameStatusZ(output) : [];
    },
    getWorkingTreeDiff: async (input, runProcess, context, signal) => {
        return readonlyRawExec(runProcess, context)(['diff', '--binary', '--', ...requiredStringArrayField(input, 'paths')], signal);
    },
    getIndexDiff: async (input, runProcess, context, signal) => {
        return readonlyRawExec(runProcess, context)(['diff', '--cached', '--binary', '--', ...requiredStringArrayField(input, 'paths')], signal);
    },
    getCombinedDiff: async (input, runProcess, context, signal) => {
        return readonlyRawExec(runProcess, context)(['diff', 'HEAD', '--binary', '--', ...requiredStringArrayField(input, 'paths')], signal);
    },
    getPatch: async (input, runProcess, context, signal) => {
        return getPatch(input, runProcess, context, signal);
    },
    getSquashMergeMessage: async (_input, runProcess, context, signal) => {
        return readSquashMergeMessage(runProcess, context, signal);
    },
    push: async (input, runProcess, context, signal) => {
        await push(input, runProcess, context, signal);
        return GitPushOutcome.Completed;
    },
    pushBranch: async (input, runProcess, context, signal) => {
        await pushBranch(input, runProcess, context, signal);
        return GitPushOutcome.Completed;
    },
    checkPatch: async (input, runProcess, context, signal) => {
        try {
            await applyPatchContent(runProcess, context, requiredStringField(input, 'patch'), patchApplyArgs(input, true), signal);
            return true;
        } catch (error) {
            if (isAbortError(error)) { throw error; }
            return false;
        }
    },
    applyPatch: async (input, runProcess, context, signal) => {
        await applyPatchContent(runProcess, context, requiredStringField(input, 'patch'), patchApplyArgs(input, false), signal);
    },
    applyPatchToIndex: async (input, runProcess, context, signal) => {
        await applyPatchContent(runProcess, context, requiredStringField(input, 'patch'), patchApplyArgs(input, false, true), signal);
    },
    reverseApplyPatch: async (input, runProcess, context, signal) => {
        await applyPatchContent(runProcess, context, requiredStringField(input, 'patch'), [...patchApplyArgs(input, false), '--reverse'], signal);
    },
    previewClean: async (input, runProcess, context, signal) => {
        const output = await runProcess(['clean', '-n', ...cleanPathArgs(input)], context, {
            signal,
            env: { LC_ALL: 'C', LANG: 'C' },
        });
        return resultFor('previewClean', textOutput(output).trim());
    },
    getCommitGraph: handleCommitGraph,
    getCommitDetails: async (input, runProcess, context, signal) => {
        const commit = requiredStringField(input, 'commit');
        const commits = await queryCommitLog(readonlyRawExec(runProcess, context), 1, 0, commit, undefined, signal);
        const first = commits[0];
        if (!first) {
            throw new Error(`Commit "${commit}" was not found.`);
        }
        return first;
    },
    getCommitFiles: async (input, runProcess, context, signal) => {
        return await queryCommitFiles(readonlyRawExec(runProcess, context), requiredStringField(input, 'commit'), signal);
    },
    getCommitMessage: async (input, runProcess, context, signal) => {
        return await queryCommitMessage(readonlyTrimmedExec(runProcess, context), requiredStringField(input, 'commit'), signal);
    },
    getCommitPatch: async (input, runProcess, context, signal) => {
        return await readonlyRawExec(runProcess, context)(['show', '--format=', '--patch', requiredStringField(input, 'commit')], signal);
    },
    getCommitFileDiff: async (input, runProcess, context, signal) => {
        return await readonlyRawExec(runProcess, context)(['show', '--format=', '--patch', requiredStringField(input, 'commit'), '--', requiredStringField(input, 'path')], signal);
    },
    getFileHistory: async (input, runProcess, context, signal) => {
        const pageRequest = pageRequestFromInput(input);
        const query = queryFromInput(input);
        const path = requiredStringField(input, 'path');
        const offset = decodeOffset(pageRequest.encodedCursor);
        const ref = query.branches?.[0];
        const commits = await queryCommitLog(
            readonlyRawExec(runProcess, context),
            pageRequest.limit + 1,
            offset,
            ref,
            path,
            signal,
            ['--follow'],
        );
        return pageFromOffset(commits, pageRequest.limit, offset);
    },
    getFileSelectionHistory: async (input, runProcess, context, signal) => {
        const pageRequest = pageRequestFromInput(input);
        const path = requiredStringField(input, 'path');
        const selection = objectField(input, 'selection');
        if (typeof selection !== 'object' || selection === null) {
            throw new Error('selection is required.');
        }
        const startLine = objectField(selection, 'startLine');
        const endLine = objectField(selection, 'endLine');
        if (typeof startLine !== 'number' || typeof endLine !== 'number') {
            throw new Error('selection requires startLine and endLine numbers.');
        }
        const offset = decodeOffset(pageRequest.encodedCursor);
        const commits = await queryCommitLineRangeLog(
            readonlyRawExec(runProcess, context),
            pageRequest.limit + 1,
            offset,
            path,
            startLine,
            endLine,
            signal,
        );
        return pageFromOffset(commits, pageRequest.limit, offset);
    },
    getAheadBehind: async (input, runProcess, context, signal) => {
        const localRef = requiredStringField(input, 'localRef');
        const upstreamRef = requiredStringField(input, 'upstreamRef');
        const output = await readonlyTrimmedExec(runProcess, context)(
            ['rev-list', '--count', '--left-right', `${localRef}...${upstreamRef}`],
            signal,
        );
        const parts = output.split(/\s+/);
        return { ahead: parseInt(parts[0] ?? '0', 10), behind: parseInt(parts[1] ?? '0', 10) };
    },
    getCommitRange: async (input, runProcess, context, signal) => {
        const pageRequest = pageRequestFromInput(input);
        const fromRef = requiredStringField(input, 'fromRef');
        const toRef = requiredStringField(input, 'toRef');
        const offset = decodeOffset(pageRequest.encodedCursor);
        const commits = await queryCommitLog(
            readonlyRawExec(runProcess, context),
            pageRequest.limit + 1,
            offset,
            `${fromRef}..${toRef}`,
            undefined,
            signal,
        );
        return pageFromOffset(commits, pageRequest.limit, offset);
    },
    searchCommits: handleCommitGraph,
    getReachableCommitHashes: async (input, runProcess, context, signal) => {
        const hashes = requiredStringArrayField(input, 'hashes');
        const unique = Array.from(new Set(hashes));
        if (unique.length === 0) { return new Set<string>(); }
        const unreachableRaw = await readonlyRawExec(runProcess, context)(['rev-list', '--no-walk', ...unique, '--not', 'HEAD'], signal);
        const unreachable = new Set(unreachableRaw.split(/\r?\n/).filter(Boolean));
        return new Set(unique.filter((hash) => {
            for (const u of unreachable) {
                if (u === hash || u.startsWith(hash) || hash.startsWith(u)) { return false; }
            }
            return true;
        }));
    },
    orderCommits: async (input, runProcess, context, signal) => {
        const hashes = requiredStringArrayField(input, 'hashes');
        const direction = requiredStringField(input, 'direction');
        const unique = Array.from(new Set(hashes));
        if (unique.length <= 1) { return unique; }
        const selected = new Set(unique);
        const raw = await readonlyTrimmedExec(runProcess, context)(['rev-list', '--topo-order', ...unique], signal);
        const orderedNewestFirst = raw.split(/\s+/).filter((c: string) => selected.has(c));
        const orderedSet = new Set(orderedNewestFirst);
        const ordered = [...orderedNewestFirst, ...unique.filter((c) => !orderedSet.has(c))];
        return direction === 'newestFirst' ? ordered : ordered.slice().reverse();
    },
    getUpstreamBranch: async (input, runProcess, context, signal) => {
        const branch = requiredStringField(input, 'branch');
        try {
            const upstream = await readonlyTrimmedExec(runProcess, context)(
                ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`],
                signal,
            );
            return upstream || undefined;
        } catch {
            return undefined;
        }
    },
    compareRefs: async (input, runProcess, context, signal) => {
        return diffNameStatus(runProcess, context, requiredStringField(input, 'baseRef'), requiredStringField(input, 'headRef'), objectField(input, 'options'), signal);
    },
    compareBranches: async (input, runProcess, context, signal) => {
        return diffNameStatus(runProcess, context, requiredStringField(input, 'baseBranch'), requiredStringField(input, 'headBranch'), objectField(input, 'options'), signal);
    },
    compareWithWorkingTree: async (input, runProcess, context, signal) => {
        const baseRef = requiredStringField(input, 'baseRef');
        const worktreePath = requiredStringField(input, 'worktree');
        const worktrees = await queryWorktrees(readonlyRawExec(runProcess, context), { resolveMainWorktreePath: context.kind === 'submodule' }, signal);
        if (!worktrees.some(worktree => samePath(worktree.path, worktreePath))) { throw new Error(`Unknown worktree: ${worktreePath}`); }
        const worktreeContext = { ...context, cwd: worktreePath };
        const options = objectField(input, 'options');
        const args = ['diff', '--name-status', '-z'];
        if (booleanOption(options, 'includeRenames')) { args.push('-M'); }
        if (booleanOption(options, 'ignoreWhitespace')) { args.push('-w'); }
        args.push(baseRef, '--');
        const output = await readonlyRawExec(runProcess, worktreeContext)(args, signal);
        return output ? parseNameStatusZ(output) : [];
    },
    listChangedFiles: async (input, runProcess, context, signal) => {
        const baseRef = requiredStringField(input, 'baseRef');
        const headRef = requiredStringField(input, 'headRef');
        const pageRequest = pageRequestFromInput(input);
        const offset = decodeOffset(pageRequest.encodedCursor);
        const exec = readonlyRawExec(runProcess, context);
        const [raw, numstat] = await Promise.all([
            exec(['diff', '--raw', '--no-abbrev', '-z', '-M', baseRef, headRef, '--'], signal),
            exec(['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', baseRef, headRef, '--'], signal),
        ]);
        const stats = new Map(parseNumstat(numstat).map((entry) => [entry.filePath, entry]));
        const allChanges = parseDiffRawZ(raw).map((entry) => ({ ...entry, additions: stats.get(entry.filePath)?.additions ?? null, deletions: stats.get(entry.filePath)?.deletions ?? null }));
        const search = optionalStringField(objectField(input, 'pageRequest'), 'search')?.trim().toLowerCase();
        const matching = search ? allChanges.filter((entry) => entry.filePath.toLowerCase().includes(search) || entry.origPath?.toLowerCase().includes(search)) : allChanges;
        const page = pageFromOffset(matching.slice(offset), pageRequest.limit, offset);
        return new ChangedFilesPage(page.items, page.hasMore, page.encodedNextCursor, allChanges.length, matching.length,
            allChanges.reduce((sum, entry) => sum + (entry.isSubmodule ? 0 : entry.additions ?? 0), 0),
            allChanges.reduce((sum, entry) => sum + (entry.isSubmodule ? 0 : entry.deletions ?? 0), 0));
    },
    compareFiles: async (input, runProcess, context, signal) => {
        const filePath = requiredStringField(input, 'path');
        return readonlyRawExec(runProcess, context)(['diff', '--no-ext-diff', '--textconv', '--no-color', '-M',
            requiredStringField(input, 'baseRef'), requiredStringField(input, 'headRef'), '--',
            `:(literal)${filePath}`], signal);
    },
    getInteractiveRebasePlan: async (input, runProcess, context, signal) => {
        return interactiveRebasePlan(runProcess, context, requiredStringField(input, 'baseRef'), requiredStringField(input, 'headRef'), signal);
    },
    startInteractiveRebase: async (input, runProcess, context, signal) => {
        await startInteractiveRebase(runProcess, context, input, signal);
    },
    continueRebase: async (input, runProcess, context, signal) => {
        await continueRebase(runProcess, context, 'continue', input, signal);
    },
    skipRebase: async (input, runProcess, context, signal) => {
        await continueRebase(runProcess, context, 'skip', input, signal);
    },
    rewordCommit: async (input, runProcess, context, signal) => {
        await rewordCommit(runProcess, context, requiredStringField(input, 'commit'), requiredStringField(input, 'message'), signal);
    },
    squashCommits: async (input, runProcess, context, signal) => {
        await squashCommits(runProcess, context, requiredStringArrayField(input, 'commits'), requiredStringField(input, 'message'), signal);
    },
    fixupCommits: async (input, runProcess, context, signal) => {
        await fixupCommits(runProcess, context, requiredStringArrayField(input, 'commits'), signal);
    },
    dropCommit: async (input, runProcess, context, signal) => {
        await dropCommit(runProcess, context, requiredStringField(input, 'commit'), signal);
    },
};

async function rewordCommit(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commit: string,
    message: string,
    signal?: AbortSignal,
): Promise<void> {
    const parents = await parentHashes(runProcess, context, commit, signal);
    if (parents.length > 1) { throw new Error('Editing merge commit messages is not supported yet.'); }
    const currentBranchName = await readCurrentBranch(runProcess, context, signal);
    const branches = await localBranchesContaining(runProcess, context, commit, signal);
    const head = await runTrimmed(runProcess, context, ['rev-parse', 'HEAD'], signal);
    if (branches.length === 0 && head !== commit) {
        throw new Error('Edit Commit Message requires a local branch that contains the selected commit.');
    }

    const rewritten = await createCommitWithMessage(runProcess, context, commit, parents[0], commit, message, signal);
    if (branches.length === 0) {
        await runTrimmed(runProcess, context, ['reset', '--soft', rewritten], signal);
        return;
    }

    try {
        for (const branch of orderBranchesForRewrite(branches, currentBranchName)) {
            await replaceCommitOnBranch(runProcess, context, branch, commit, rewritten, parents[0], signal);
        }
    } finally {
        await restoreCurrentBranch(runProcess, context, currentBranchName, signal);
    }
}

async function squashCommits(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commits: readonly string[],
    message: string,
    signal?: AbortSignal,
): Promise<void> {
    if (commits.length < 2) { throw new Error('Select at least two commits to squash.'); }
    const range = await validateSquashCommitRange(runProcess, context, commits, signal);
    const rewritten = await createCommitWithMessage(runProcess, context, commits[0]!, range.parentHash, range.newestHash, message, signal);
    await replaceCommitRangeWithCommit(runProcess, context, range.newestHash, rewritten, signal);
}

async function fixupCommits(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commits: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    const target = commits[0];
    if (!target) { throw new Error('A target commit is required.'); }
    const stagedFiles = await runRaw(runProcess, context, ['diff', '--cached', '--name-only'], signal);
    if (!stagedFiles.trim()) { throw new Error('Stage changes before using Fixup.'); }
    const dirtyUnstaged = await runRaw(runProcess, context, ['diff', '--name-only'], signal);
    if (dirtyUnstaged.trim()) { throw new Error('Fixup requires a clean unstaged working tree.'); }
    const parents = await parentHashes(runProcess, context, target, signal);
    if (parents.length > 1) { throw new Error('Fixup is not supported for merge commits.'); }

    await runTrimmed(runProcess, context, ['commit', '--fixup', target, '--no-edit'], signal);

    const branch = await readCurrentBranch(runProcess, context, signal);
    const rebaseArgs = parents[0]
        ? ['rebase', '--autosquash', '--autostash', parents[0], branch]
        : ['rebase', '--autosquash', '--autostash', '--root', branch];
    await runTrimmed(runProcess, context, rebaseArgs, signal, { GIT_SEQUENCE_EDITOR: 'true', GIT_EDITOR: 'true' });
}

async function dropCommit(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commit: string,
    signal?: AbortSignal,
): Promise<void> {
    await runTrimmed(runProcess, context, ['rebase', '--autostash', '--onto', `${commit}^`, commit], signal);
}

async function createCommitWithMessage(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    authorCommit: string,
    parentHash: string | undefined,
    treeCommit: string,
    message: string,
    signal?: AbortSignal,
): Promise<string> {
    const [authorName, authorEmail, authorDate] = (await runRaw(runProcess, context, ['show', '-s', '--format=%an%x00%ae%x00%aI', authorCommit], signal)).split('\0');
    if (!authorName || !authorEmail || !authorDate) { throw new Error('Could not read commit author metadata.'); }
    const tree = await runTrimmed(runProcess, context, ['show', '-s', '--format=%T', treeCommit], signal);
    const parentArgs = parentHash ? ['-p', parentHash] : [];
    return runTrimmed(
        runProcess,
        context,
        ['commit-tree', tree, ...parentArgs, '-m', message],
        signal,
        {
            GIT_AUTHOR_NAME: authorName,
            GIT_AUTHOR_EMAIL: authorEmail,
            GIT_AUTHOR_DATE: authorDate.trim(),
        },
    );
}

async function parentHashes(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commit: string,
    signal?: AbortSignal,
): Promise<readonly string[]> {
    return (await runTrimmed(runProcess, context, ['show', '-s', '--format=%P', commit], signal)).split(/\s+/).filter(Boolean);
}

async function localBranchesContaining(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commit: string,
    signal?: AbortSignal,
): Promise<readonly string[]> {
    const output = await runRaw(runProcess, context, ['for-each-ref', '--format=%(refname:short)', '--contains', commit, 'refs/heads'], signal);
    return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function readCurrentBranch(runProcess: CliGitRuntimeProcess, context: GitExecutionContext, signal?: AbortSignal): Promise<string> {
    return runTrimmed(runProcess, context, ['rev-parse', '--abbrev-ref', 'HEAD'], signal);
}

function orderBranchesForRewrite(branches: readonly string[], currentBranchName: string): readonly string[] {
    if (currentBranchName === 'HEAD' || !branches.includes(currentBranchName)) { return branches; }
    return [...branches.filter((branch) => branch !== currentBranchName), currentBranchName];
}

async function replaceCommitOnBranch(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    branch: string,
    commit: string,
    rewritten: string,
    parentHash: string | undefined,
    signal?: AbortSignal,
): Promise<void> {
    const branchTip = await runTrimmed(runProcess, context, ['rev-parse', branch], signal);
    const branchNow = await readCurrentBranch(runProcess, context, signal);
    if (branchTip === commit) {
        if (branch === branchNow) {
            await runTrimmed(runProcess, context, ['reset', '--soft', rewritten], signal);
        } else {
            await runTrimmed(runProcess, context, ['update-ref', `refs/heads/${branch}`, rewritten, commit], signal);
        }
        return;
    }
    const args = parentHash
        ? ['rebase', '--autostash', '--onto', rewritten, commit, branch]
        : ['rebase', '--autostash', '--onto', rewritten, '--root', branch];
    await runTrimmed(runProcess, context, args, signal);
}

interface SquashCommitRange {
    readonly parentHash: string | undefined;
    readonly newestHash: string;
}

async function validateSquashCommitRange(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    commits: readonly string[],
    signal?: AbortSignal,
): Promise<SquashCommitRange> {
    let previousHash: string | undefined;
    let parentHash: string | undefined;
    for (const [index, commit] of commits.entries()) {
        const parents = await parentHashes(runProcess, context, commit, signal);
        if (parents.length > 1) { throw new Error('Squash Commits is not supported for merge commits.'); }
        if (index === 0) {
            parentHash = parents[0];
        } else if (parents[0] !== previousHash) {
            throw new Error('Squash Commits requires a contiguous linear commit selection.');
        }
        previousHash = commit;
    }
    const newestHash = commits.at(-1);
    if (!newestHash) { throw new Error('Select at least two commits to squash.'); }
    return { parentHash, newestHash };
}

async function replaceCommitRangeWithCommit(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    newestHash: string,
    rewritten: string,
    signal?: AbortSignal,
): Promise<void> {
    const currentBranchName = await readCurrentBranch(runProcess, context, signal);
    const branches = await localBranchesContaining(runProcess, context, newestHash, signal);
    const head = await runTrimmed(runProcess, context, ['rev-parse', 'HEAD'], signal);
    if (branches.length === 0 && head !== newestHash) {
        throw new Error('Squash Commits requires a local branch that contains the selected commits.');
    }
    if (branches.length === 0) {
        await runTrimmed(runProcess, context, ['reset', '--soft', rewritten], signal);
        return;
    }

    try {
        for (const branch of orderBranchesForRewrite(branches, currentBranchName)) {
            await replaceCommitRangeOnBranch(runProcess, context, branch, newestHash, rewritten, signal);
        }
    } finally {
        await restoreCurrentBranch(runProcess, context, currentBranchName, signal);
    }
}

async function replaceCommitRangeOnBranch(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    branch: string,
    newestHash: string,
    rewritten: string,
    signal?: AbortSignal,
): Promise<void> {
    const branchTip = await runTrimmed(runProcess, context, ['rev-parse', branch], signal);
    const branchNow = await readCurrentBranch(runProcess, context, signal);
    if (branchTip === newestHash) {
        if (branch === branchNow) {
            await runTrimmed(runProcess, context, ['reset', '--soft', rewritten], signal);
        } else {
            await runTrimmed(runProcess, context, ['update-ref', `refs/heads/${branch}`, rewritten, newestHash], signal);
        }
        return;
    }
    await runTrimmed(runProcess, context, ['rebase', '--autostash', '--onto', rewritten, newestHash, branch], signal);
}

async function interactiveRebasePlan(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    baseRef: string,
    headRef: string,
    signal?: AbortSignal,
): Promise<string> {
    const format = 'pick %H %s';
    return runRaw(runProcess, context, ['log', '--reverse', `--format=${format}`, `${baseRef}..${headRef}`], signal);
}

async function startInteractiveRebase(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    input: unknown,
    signal?: AbortSignal,
): Promise<void> {
    const baseRef = requiredStringField(input, 'baseRef');
    const options = rebaseOptions(input);
    const branch = optionalStringField(input, 'branch');
    const args = rebaseArgs(baseRef, branch, { ...options, interactive: true });

    let tempDir: string | undefined;
    let env = options.editorEnv;
    if (!env) {
        const fallback = await createFallbackInteractiveRebaseEnv(requiredStringField(input, 'plan'));
        tempDir = fallback.tempDir;
        env = fallback.env;
    }

    try {
        await runTrimmed(runProcess, context, args, signal, env);
    } finally {
        if (tempDir) { await fs.rm(tempDir, { recursive: true, force: true }); }
    }
}

async function continueRebase(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    mode: 'continue' | 'skip',
    input: unknown,
    signal?: AbortSignal,
): Promise<void> {
    const options = rebaseContinuationOptions(input);
    const args = mode === 'continue'
        ? ['-c', 'core.editor=true', 'rebase', '--continue']
        : ['rebase', '--skip'];
    await runTrimmed(runProcess, context, args, signal, options.editorEnv);
}

interface FallbackInteractiveRebaseEnv {
    readonly tempDir: string;
    readonly env: Readonly<Record<string, string>>;
}

async function createFallbackInteractiveRebaseEnv(plan: string): Promise<FallbackInteractiveRebaseEnv> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'look-git-rebase-'));
    const todoPath = path.join(tempDir, 'git-rebase-todo');
    const editorPath = path.join(tempDir, 'sequence-editor.cjs');
    await fs.writeFile(todoPath, plan, 'utf8');
    await fs.writeFile(editorPath, sequenceEditorScript(), 'utf8');
    return {
        tempDir,
        env: {
            LOOK_GIT_REBASE_TODO: todoPath,
            GIT_SEQUENCE_EDITOR: nodeEditorCommand(editorPath),
            GIT_EDITOR: 'true',
        },
    };
}

function sequenceEditorScript(): string {
    return [
        "const fs = require('fs');",
        'const target = process.argv[2];',
        'const source = process.env.LOOK_GIT_REBASE_TODO;',
        'if (!target || !source) { process.exit(1); }',
        'fs.copyFileSync(source, target);',
    ].join('\n') + '\n';
}

function nodeEditorCommand(scriptPath: string): string {
    return `${quoteArg(process.execPath)} ${quoteArg(scriptPath)}`;
}

function quoteArg(value: string): string {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function readSquashMergeMessage(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<string | undefined> {
    const messagePath = await runTrimmed(runProcess, context, ['rev-parse', '--path-format=absolute', '--git-path', 'SQUASH_MSG'], signal);
    try {
        const message = await fs.readFile(messagePath, 'utf8');
        const trimmed = message.trim();
        return trimmed || undefined;
    } catch (error) {
        if (isNotFoundError(error)) { return undefined; }
        throw error;
    }
}

function rebaseOptions(input: unknown): RebaseOptions {
    const options = objectField(input, 'options');
    if (options === undefined) { return {}; }
    if (!isRecord(options)) { throw new Error('options must be an object.'); }
    const editorEnv = stringRecordField(options, 'editorEnv');
    return {
        interactive: optionalBooleanField(options, 'interactive'),
        autosquash: optionalBooleanField(options, 'autosquash'),
        autostash: optionalBooleanField(options, 'autostash'),
        rebaseMerges: optionalBooleanField(options, 'rebaseMerges'),
        ...(optionalStringField(options, 'onto') ? { onto: optionalStringField(options, 'onto') } : {}),
        ...(editorEnv ? { editorEnv } : {}),
    };
}

function rebaseContinuationOptions(input: unknown): { readonly editorEnv?: Readonly<Record<string, string>> } {
    if (input === undefined) { return {}; }
    if (!isRecord(input)) { throw new Error('rebase continuation options must be an object.'); }
    const editorEnv = stringRecordField(input, 'editorEnv');
    return editorEnv ? { editorEnv } : {};
}

async function restoreCurrentBranch(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    originalBranch: string,
    signal?: AbortSignal,
): Promise<void> {
    if (originalBranch !== 'HEAD' && await readCurrentBranch(runProcess, context, signal).catch(() => 'HEAD') !== originalBranch) {
        await runTrimmed(runProcess, context, ['checkout', originalBranch], signal);
    }
}

async function acceptConflictSide(
    exec: GitExec,
    side: 'ours' | 'theirs',
    paths: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    if (paths.length === 0) { return; }
    await exec(['checkout', `--${side}`, '--', ...paths], signal);
    await exec(['add', '--', ...paths], signal);
}

enum ConflictStage {
    Base = 1,
    Ours = 2,
    Theirs = 3,
}

async function readConflictStages(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    filePath: string,
    signal?: AbortSignal,
): Promise<ConflictStageContents> {
    const hashes = await readConflictStageHashes(runProcess, context, filePath, signal);
    const [base, ours, theirs] = await Promise.all([
        readConflictStageContent(runProcess, context, hashes.get(ConflictStage.Base), filePath, signal),
        readConflictStageContent(runProcess, context, hashes.get(ConflictStage.Ours), filePath, signal),
        readConflictStageContent(runProcess, context, hashes.get(ConflictStage.Theirs), filePath, signal),
    ]);
    return { base, ours, theirs };
}

async function readConflictStageHashes(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    filePath: string,
    signal?: AbortSignal,
): Promise<ReadonlyMap<ConflictStage, string>> {
    const raw = await runRaw(runProcess, context, ['ls-files', '-u', '-z', '--', filePath], signal);
    const hashes = new Map<ConflictStage, string>();
    for (const entry of raw.split('\0')) {
        if (!entry) { continue; }
        const match = entry.match(/^\d+\s+([0-9a-fA-F]+)\s+([123])\t/);
        if (!match?.[1] || !match[2]) { continue; }
        hashes.set(Number(match[2]) as ConflictStage, match[1]);
    }
    return hashes;
}

async function readConflictStageContent(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    hash: string | undefined,
    filePath: string,
    signal?: AbortSignal,
): Promise<Uint8Array> {
    return hash ? byteOutput(await runProcess(['cat-file', '--textconv', `--path=${filePath}`, hash], context, { signal, outputFormat: GitOutputFormat.Bytes })) : new Uint8Array();
}

async function handleCommitGraph(
    input: unknown,
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<unknown> {
    const pageRequest = pageRequestFromInput(input);
    const query = queryFromInput(input);
    const offset = decodeOffset(pageRequest.encodedCursor);
    const commits = await queryGraphLog(
        readonlyRawExec(runProcess, context),
        pageRequest.limit + 1,
        query.branches,
        query.path,
        {
            search: query.search,
            authors: query.authors,
            dateFrom: query.dateFrom,
            dateTo: query.dateTo,
            skip: offset,
        },
        signal,
    );
    return pageFromOffset(commits, pageRequest.limit, offset);
}

async function diffNameStatus(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    baseRef: string,
    headRef: string,
    options: unknown,
    signal?: AbortSignal,
) {
    const args = ['diff', '--name-status', '-z'];
    if (booleanOption(options, 'includeRenames')) { args.push('-M'); }
    if (booleanOption(options, 'ignoreWhitespace')) { args.push('-w'); }
    args.push(baseRef, headRef, '--');
    const output = await readonlyRawExec(runProcess, context)(args, signal);
    return output ? parseNameStatusZ(output) : [];
}

async function getPatch(
    input: unknown,
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<string> {
    const scope = requiredStringField(input, 'scope');
    const paths = requiredStringArrayField(input, 'paths');
    switch (scope) {
        case 'index':
        case 'staged':
            return readonlyRawExec(runProcess, context)(['diff', '--cached', '--binary', '--', ...paths], signal);
        case 'workingTree':
        case 'unstaged':
            return readonlyRawExec(runProcess, context)(['diff', '--binary', '--', ...paths], signal);
        case 'combined':
            return readonlyRawExec(runProcess, context)(['diff', 'HEAD', '--binary', '--', ...paths], signal);
        case 'untracked':
            return diffUntrackedFile(runProcess, context, singlePath(paths, 'untracked patch'), signal);
        default:
            throw new Error(`Unsupported patch scope "${scope}".`);
    }
}

async function diffUntrackedFile(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    filePath: string,
    signal?: AbortSignal,
): Promise<string> {
    try {
        return await runRaw(runProcess, context, ['diff', '--binary', '--no-index', '--', nullDevicePath(), filePath], signal);
    } catch (error) {
        const stdout = stdoutFromExecError(error);
        if (stdout !== undefined) { return stdout; }
        throw error;
    }
}

function nullDevicePath(): string {
    return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

async function applyPatchContent(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    patch: string,
    args: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'look-git-apply-patch-'));
    const filePath = path.join(dir, 'patch.diff');
    try {
        await fs.writeFile(filePath, patch, 'utf8');
        await runTrimmed(runProcess, context, [...args, filePath], signal);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

function patchApplyArgs(input: unknown, check: boolean, index = false): readonly string[] {
    const options = objectField(input, 'options');
    return [
        'apply',
        ...(check ? ['--check'] : []),
        ...(booleanOption(options, 'threeWay') ? ['--3way'] : []),
        ...(booleanOption(options, 'reject') ? ['--reject'] : []),
        ...(index ? ['--index'] : []),
    ];
}

function singlePath(paths: readonly string[], label: string): string {
    const [filePath, ...rest] = paths;
    if (!filePath || rest.length > 0) { throw new Error(`Exactly one path is required for ${label}.`); }
    return filePath;
}

function resultFor(operation: SemanticGitOperation, output: string): unknown {
    switch (operation) {
        case 'listRemotes':
            return output ? output.split(/\r?\n/).filter(Boolean) : [];
        case 'previewClean':
            return output ? output.split(/\r?\n/).map(cleanPreviewPath).filter(Boolean) : [];
        default:
            return output;
    }
}

function requiredString(input: unknown, label: string): string {
    if (typeof input === 'string' && input) { return input; }
    throw new Error(`${label} is required.`);
}

function requiredStringField(input: unknown, field: string): string {
    const value = objectField(input, field);
    if (typeof value === 'string' && value) { return value; }
    throw new Error(`${field} is required.`);
}

function optionalStringField(input: unknown, field: string): string | undefined {
    const value = objectField(input, field);
    if (value === undefined) { return undefined; }
    if (typeof value === 'string') { return value; }
    throw new Error(`${field} must be a string.`);
}

function stringField(input: unknown, field: string): string {
    const value = objectField(input, field);
    if (typeof value === 'string') { return value; }
    throw new Error(`${field} must be a string.`);
}

function optionalBooleanField(input: unknown, field: string): boolean | undefined {
    const value = objectField(input, field);
    if (value === undefined) { return undefined; }
    if (typeof value === 'boolean') { return value; }
    throw new Error(`${field} must be a boolean.`);
}

function requiredStringArrayField(input: unknown, field: string): readonly string[] {
    const value = objectField(input, field);
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) { return value; }
    throw new Error(`${field} must be a string array.`);
}

function optionalStringArrayField(input: unknown, field: string): readonly string[] {
    const value = objectField(input, field);
    if (value === undefined) { return []; }
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) { return value; }
    throw new Error(`${field} must be a string array.`);
}

function objectField(input: unknown, field: string): unknown {
    if (typeof input !== 'object' || input === null) { return undefined; }
    return (input as Readonly<Record<string, unknown>>)[field];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecordField(input: unknown, field: string): Readonly<Record<string, string>> | undefined {
    const value = objectField(input, field);
    if (value === undefined) { return undefined; }
    if (!isRecord(value)) { throw new Error(`${field} must be an object.`); }
    const entries = Object.entries(value);
    if (!entries.every(([, entry]) => typeof entry === 'string')) {
        throw new Error(`${field} must contain only string values.`);
    }
    const record: Record<string, string> = {};
    for (const [key, entry] of entries) {
        if (typeof entry !== 'string') { continue; }
        record[key] = entry;
    }
    return record;
}

function stdoutFromExecError(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('stdout' in error)) { return undefined; }
    const stdout = (error as { readonly stdout?: unknown }).stdout;
    return typeof stdout === 'string' ? stdout : undefined;
}

function isAbortError(error: unknown): boolean {
    return typeof error === 'object'
        && error !== null
        && 'name' in error
        && (error as { readonly name?: unknown }).name === 'AbortError';
}

function isNotFoundError(error: unknown): boolean {
    return typeof error === 'object'
        && error !== null
        && 'code' in error
        && (error as { readonly code?: unknown }).code === 'ENOENT';
}

async function runRaw(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    args: readonly string[],
    signal?: AbortSignal,
    env?: Readonly<Record<string, string>>,
): Promise<string> {
    return textOutput(await runProcess(args, context, { signal, env }));
}

function textOutput(output: string | Uint8Array): string {
    if (typeof output !== 'string') { throw new Error('Git process returned bytes for a text operation.'); }
    return output;
}

function byteOutput(output: string | Uint8Array): Uint8Array {
    if (typeof output === 'string') { throw new Error('Git process returned text for a byte operation.'); }
    return output;
}

async function runTrimmed(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    args: readonly string[],
    signal?: AbortSignal,
    env?: Readonly<Record<string, string>>,
): Promise<string> {
    return (await runRaw(runProcess, context, args, signal, env)).trim();
}

function createBranchArgs(input: unknown): readonly string[] {
    const name = requiredStringField(input, 'name');
    const startPoint = optionalStringField(input, 'startPoint');
    return startPoint ? ['branch', name, startPoint] : ['branch', name];
}

function deleteBranchArgs(input: unknown): readonly string[] {
    const flag = optionalBooleanField(input, 'force') ? '-D' : '-d';
    return ['branch', flag, requiredStringField(input, 'name')];
}

function createTagArgs(input: unknown): readonly string[] {
    const name = requiredStringField(input, 'name');
    const target = requiredStringField(input, 'target');
    const message = optionalStringField(input, 'message');
    return message ? ['tag', '-a', name, target, '-m', message] : ['tag', name, target];
}

function withOptionalRemote(args: readonly string[], remote: string | undefined): readonly string[] {
    return remote ? [...args, remote] : args;
}

function withOptionalMessage(args: readonly string[], message: string | undefined): readonly string[] {
    return message ? [...args, '-m', message] : args;
}

function stashArgs(input: unknown): readonly string[] {
    const message = optionalStringField(input, 'message');
    const options = objectField(input, 'options');
    const args = ['stash', 'push'];
    if (booleanOption(options, 'includeUntracked')) { args.push('--include-untracked'); }
    if (booleanOption(options, 'keepIndex')) { args.push('--keep-index'); }
    if (booleanOption(options, 'staged')) { args.push('--staged'); }
    const messageArgs = withOptionalMessage(args, message);
    const paths = optionalStringArrayField(options, 'paths');
    return paths.length > 0 ? [...messageArgs, '--', ...paths] : messageArgs;
}

async function createStash(
    input: unknown,
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<void> {
    const options = objectField(input, 'options');
    const paths = optionalStringArrayField(options, 'paths');
    if (paths.length === 0 || booleanOption(options, 'keepIndex') || booleanOption(options, 'staged')) {
        await runTrimmed(runProcess, context, stashArgs(input), signal);
        return;
    }

    // A stash pathspec limits cleanup, but Git still records the entire index in the stash commit.
    // Build the stash against a selected-only index so unrelated staged entries are not captured.
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'look-git-stash-'));
    const indexPath = path.join(tempDir, 'index');
    const patchPath = path.join(tempDir, 'selected-index.patch');
    const env = { GIT_INDEX_FILE: indexPath };
    try {
        await runTrimmed(runProcess, context, ['read-tree', 'HEAD'], signal, env);
        const stagedPatch = await runRaw(runProcess, context, [
            'diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--', ...paths,
        ], signal);
        if (stagedPatch) {
            await fs.writeFile(patchPath, stagedPatch, 'utf8');
            await runTrimmed(runProcess, context, ['apply', '--cached', '--whitespace=nowarn', patchPath], signal, env);
        }
        await runTrimmed(runProcess, context, stashArgs(input), signal, env);
        await runTrimmed(runProcess, context, ['reset', '-q', 'HEAD', '--', ...paths]);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
}

function fetchArgs(input: unknown, all: boolean): readonly string[] {
    const args = ['fetch'];
    if (all) { args.push('--all'); }
    const options = objectField(input, 'options');
    const prune = optionalBooleanField(options, 'prune');
    if (prune !== undefined) { args.push(prune ? '--prune' : '--no-prune'); }
    const tags = optionalBooleanField(options, 'tags');
    if (tags !== undefined) { args.push(tags ? '--tags' : '--no-tags'); }
    return all ? args : withOptionalRemote(args, optionalStringField(input, 'remote'));
}

function booleanOption(input: unknown, field: string): boolean {
    if (input === undefined) { return false; }
    if (typeof input !== 'object' || input === null) {
        throw new Error('options must be an object.');
    }
    const value = objectField(input, field);
    if (value === undefined) { return false; }
    if (typeof value === 'boolean') { return value; }
    throw new Error(`options.${field} must be a boolean.`);
}

function checkoutNewBranchArgs(input: unknown): readonly string[] {
    const branch = requiredStringField(input, 'name');
    const startPoint = optionalStringField(input, 'startPoint');
    return startPoint ? ['checkout', '-b', branch, startPoint] : ['checkout', '-b', branch];
}

function checkoutArgs(input: unknown): readonly string[] {
    const options = objectField(input, 'options');
    return ['checkout',
        ...(booleanOption(options, 'detach') ? ['--detach'] : []),
        ...(booleanOption(options, 'force') ? ['--force'] : []),
        requiredStringField(input, 'ref'),
    ];
}

function restorePathsArgs(input: unknown): readonly string[] {
    const paths = requiredStringArrayField(input, 'paths');
    const sourceRef = optionalStringField(input, 'sourceRef');
    return sourceRef ? ['restore', '--source', sourceRef, '--', ...paths] : ['restore', '--', ...paths];
}

function mergeArgs(input: unknown): readonly string[] {
    const args = ['merge', '--no-edit'];
    const options = objectField(input, 'options');
    switch (optionalStringField(options, 'strategy')) {
        case undefined: break;
        case MergeStrategy.FastForward: args.push('--ff'); break;
        case MergeStrategy.FastForwardOnly: args.push('--ff-only'); break;
        case MergeStrategy.NoFastForward: args.push('--no-ff'); break;
        // Plain squash rejects inherited no-ff settings; SquashNoFastForward has its own handler.
        case MergeStrategy.Squash: args.push('--squash', '--ff'); break;
        default: throw new Error('Unsupported merge strategy.');
    }
    if (booleanOption(options, 'noCommit')) { args.push('--no-commit'); }
    const message = optionalStringField(options, 'message');
    if (message !== undefined) { args.push('-m', message); }
    args.push(requiredStringField(input, 'ref'));
    return args;
}

function commitArgs(input: unknown, amend: boolean): readonly string[] {
    const options = objectField(input, 'options');
    return ['commit', ...(amend ? ['--amend'] : []),
        ...(booleanOption(options, 'signoff') ? ['--signoff'] : []),
        ...(booleanOption(options, 'allowEmpty') ? ['--allow-empty'] : []),
        '-m', requiredStringField(input, 'message')];
}

function rebaseArgs(upstream: string, branch: string | undefined, options: RebaseOptions): readonly string[] {
    const args = ['rebase'];
    if (options.autostash !== undefined) { args.push(options.autostash ? '--autostash' : '--no-autostash'); }
    if (options.interactive) { args.push('-i'); }
    if (options.autosquash !== undefined) { args.push(options.autosquash ? '--autosquash' : '--no-autosquash'); }
    if (options.rebaseMerges !== undefined) { args.push(options.rebaseMerges ? '--rebase-merges' : '--no-rebase-merges'); }
    if (options.onto) { args.push('--onto', options.onto); }
    args.push(upstream);
    if (branch) { args.push(branch); }
    return args;
}

function cherryPickArgs(input: unknown): readonly string[] {
    const args = ['cherry-pick'];
    const options = objectField(input, 'options');
    if (booleanOption(options, 'noCommit')) { args.push('--no-commit'); }
    args.push(requiredStringField(input, 'commit'));
    return args;
}

function revertCommitArgs(input: unknown): readonly string[] {
    const args = ['revert'];
    const options = objectField(input, 'options');
    if (booleanOption(options, 'noCommit')) { args.push('--no-commit'); }
    if (booleanOption(options, 'noEdit')) { args.push('--no-edit'); }
    args.push(requiredStringField(input, 'commit'));
    return args;
}

function resetPathsArgs(input: unknown): readonly string[] {
    const paths = requiredStringArrayField(input, 'paths');
    const sourceRef = optionalStringField(input, 'sourceRef');
    return sourceRef ? ['reset', sourceRef, '--', ...paths] : ['reset', '--', ...paths];
}

function pullArgs(input: unknown): readonly string[] {
    const options = objectField(input, 'options');
    const strategy = requiredStringField(options, 'strategy');
    const args = ['pull'];
    switch (strategy) {
        case PullStrategy.GitConfig: break;
        case PullStrategy.Rebase: args.push('--rebase', '--ff'); break;
        case PullStrategy.Merge: args.push('--no-rebase', '--ff'); break;
        case PullStrategy.FastForwardOnly: args.push('--ff-only'); break;
        default: throw new Error(`Unsupported pull strategy: ${strategy}`);
    }
    const remote = optionalStringField(options, 'remote');
    const branch = optionalStringField(options, 'branch');
    if (branch && !remote) { throw new Error('An explicit pull branch requires a remote.'); }
    if (remote) { args.push(remote); }
    if (branch) { args.push(branch); }
    return args;
}

async function push(
    input: unknown,
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<void> {
    const options = objectField(input, 'options');
    const requestedRemote = optionalStringField(input, 'remote');
    if (requestedRemote) {
        await runProcess(pushArgs(requestedRemote, options), context, { signal });
        return;
    }

    const branch = await resolveCurrentBranch(runProcess, context, signal);
    if (!branch) {
        await runProcess(pushArgs(undefined, options), context, { signal });
        return;
    }

    const upstream = await queryPushUpstream(runProcess, context, branch, signal);
    if (upstream) {
        await runProcess(pushArgs(undefined, options), context, { signal });
        return;
    }

    await runProcess(pushBranchArgs(await defaultRemote(runProcess, context, signal), branch, options, true), context, { signal });
}

function pushArgs(remote: string | undefined, options: unknown): readonly string[] {
    const args = withOptionalRemote(['push'], remote);
    const forceArg = pushForceArg(options);
    return forceArg ? [...args, forceArg] : args;
}

async function pushBranch(
    input: unknown,
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<void> {
    const branch = requiredStringField(input, 'branch');
    const options = objectField(input, 'options');
    const requestedRemote = optionalStringField(input, 'remote');
    const upstream = await queryPushUpstream(runProcess, context, branch, signal);
    const remote = requestedRemote ?? upstream?.remote ?? await defaultRemote(runProcess, context, signal);
    const refspec = pushBranchRefspec(branch, requestedRemote === undefined ? upstream?.ref : undefined);
    await runProcess(pushBranchArgs(remote, refspec, options, requestedRemote === undefined && upstream === undefined), context, { signal });
}

function pushBranchArgs(remote: string, branch: string, options: unknown, setUpstreamByDefault: boolean): readonly string[] {
    const args = ['push'];
    if (optionalBooleanField(options, 'setUpstream') ?? setUpstreamByDefault) { args.push('-u'); }
    const forceArg = pushForceArg(options);
    if (forceArg) { args.push(forceArg); }
    args.push(remote, branch);
    return args;
}

function pushForceArg(options: unknown): string | undefined {
    if (booleanOption(options, 'forceWithLease')) { return '--force-with-lease'; }
    return booleanOption(options, 'force') ? '--force' : undefined;
}

async function queryPushUpstream(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    branch: string,
    signal?: AbortSignal,
): Promise<PushUpstream | undefined> {
    return parsePushUpstream(await runRaw(runProcess, context,
        ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${branch}`], signal));
}

async function resolveCurrentBranch(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<string | undefined> {
    try {
        const branch = await runTrimmed(runProcess, context, ['rev-parse', '--abbrev-ref', 'HEAD'], signal);
        return branch && branch !== 'HEAD' ? branch : undefined;
    } catch (error) {
        if (isAbortError(error)) { throw error; }
        return undefined;
    }
}

async function defaultRemote(
    runProcess: CliGitRuntimeProcess,
    context: GitExecutionContext,
    signal?: AbortSignal,
): Promise<string> {
    const remote = (await runRaw(runProcess, context, ['remote'], signal))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
    if (!remote) { throw new Error('No Git remote configured.'); }
    return remote;
}

function cleanArgs(operation: 'cleanUntracked' | 'cleanIgnored', input: unknown): readonly string[] {
    const modeArgs = operation === 'cleanIgnored' ? ['-f', '-X'] : ['-f'];
    return ['clean', ...modeArgs, ...cleanPathArgs(input)];
}

function cleanPathArgs(input: unknown): readonly string[] {
    const paths = objectField(input, 'paths');
    if (paths === undefined) { return []; }
    if (Array.isArray(paths) && paths.every((item) => typeof item === 'string')) {
        return paths.length > 0 ? ['--', ...paths] : [];
    }
    throw new Error('paths must be a string array.');
}

function cleanPreviewPath(line: string): string {
    return line.replace(/^Would remove /, '').trim();
}

function readonlyRawExec(runProcess: CliGitRuntimeProcess, context: GitExecutionContext): GitExec {
    return (args, signal) => runRaw(runProcess, context, args, signal, { GIT_OPTIONAL_LOCKS: '0' });
}

function readonlyTrimmedExec(runProcess: CliGitRuntimeProcess, context: GitExecutionContext): GitExec {
    const execRaw = readonlyRawExec(runProcess, context);
    return async (args, signal) => (await execRaw(args, signal)).trim();
}

function trimmedExec(runProcess: CliGitRuntimeProcess, context: GitExecutionContext): GitExec {
    return (args, signal) => runTrimmed(runProcess, context, args, signal);
}

function pageRequestFromInput(input: unknown): { readonly limit: number; readonly encodedCursor?: string } {
    const pageRequest = objectField(input, 'pageRequest');
    if (typeof pageRequest !== 'object' || pageRequest === null) {
        throw new Error('pageRequest is required.');
    }
    const limit = objectField(pageRequest, 'limit');
    const encodedCursor = objectField(pageRequest, 'encodedCursor');
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
        throw new Error('pageRequest.limit must be a positive integer.');
    }
    if (encodedCursor !== undefined && typeof encodedCursor !== 'string') {
        throw new Error('pageRequest.encodedCursor must be a string.');
    }
    return { limit, encodedCursor };
}

function queryFromInput(input: unknown): CommitGraphQuery {
    const query = objectField(input, 'query');
    if (query === undefined) { return {}; }
    if (typeof query !== 'object' || query === null) {
        throw new Error('query must be an object.');
    }
    return query as CommitGraphQuery;
}

function decodeOffset(encodedCursor: string | undefined): number {
    if (!encodedCursor) { return 0; }
    const offset = Number.parseInt(encodedCursor, 10);
    if (!Number.isInteger(offset) || offset < 0) {
        throw new Error('encodedCursor must be a non-negative offset.');
    }
    return offset;
}

function pageFromOffset<T>(items: readonly T[], limit: number, offset: number): Page<T> {
    const pageItems = items.slice(0, limit);
    const hasMore = items.length > limit;
    return new Page(pageItems, hasMore, hasMore ? String(offset + limit) : undefined);
}
