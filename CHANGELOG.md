# Changelog

All notable changes to Look Git are documented in this file.

## [Unreleased]

## [1.4.1] - 2026-12-15

### Fixed

#### Changes Panel
- Reset the activity bar counter when the working tree becomes clean, including VS Code versions that retain a webview badge cleared with `undefined`
- Refresh submodule conflicts and cached changes even when the parent repository status is unchanged, preserving updates received while a detail request is still loading
- Stop retry loops after failed submodule status or stash file reads, and offer an explicit retry when submodule changes cannot be loaded
- Keep pending file actions, commit and sync steps, and submodule requests bound to their original repository when navigating elsewhere; ignore their late results in the newly selected repository

#### Look Graph
- Refresh submodule branches and worktrees when their parent graph snapshot is unchanged
- Detect conflicts in the worktree targeted by Pull or branch updates, including commands that complete successfully but leave unresolved conflicts
- Reload after updates received during an in-flight graph read, coalescing repeated refreshes and discarding cancelled responses after a reset

#### Git Operations
- Edit both Squash + no-ff commit messages in one window with a resizable 70/30 split, and explicitly request foreground focus after opening a floating commit message editor
- Request foreground focus consistently for floating editors, including Visual Rebase and successive message editors, while preserving the editor-tab fallback and ignoring closed panels
- Start the merge loading indicator after confirming its options and commit messages, including both messages for Squash + no-ff, and finish it before refreshing other views
- Report view refresh failures separately from completed Git operations
- Prevent standard merges from waiting for a hidden Git editor, and allow plain squash merges when Git configuration disables fast-forwards
- Retry actual index lock contention without delaying or repeating unrelated Git failures that mention an `index.lock` filename

#### Repo loading
- Refresh registered submodule worktrees when branches, commits or worktree topology change, while reusing unchanged runtimes
- Resolve the main submodule worktree to its working directory instead of displaying its Git metadata directory as a separate worktree

## [1.4.0] - 2026-11-26

### Added

#### Look Graph Tags
- Delete tags from graph badge and tag list context menus, choosing local, a selected remote or both, with explicit confirmation and refreshed publication status

#### Git Operations
- Add Squash + no-ff merging with separate squash and merge messages, an automatically generated, editable squash message, source branch preservation and native merge conflict recovery
- Choose Git pull strategies consistently from Changes, History, Graph, worktrees and submodules, including Sync, Commit & Sync, Pull From and push recovery
- Select merge `--ff`, `--no-ff`, `--ff-only` or `--squash`, rebase `--rebase-merges` and `--autostash`, cherry-pick/revert `--no-commit`, and stash scope through shared native Quick Picks

### Fixed

#### Look Graph Tags
- Highlight the selected tag in the tag list and graph badges while opening its commit details

#### Diffs
- Apply Git textconv drivers when reading revisions, the index, merge conflict stages and comparison patches, matching VS Code Git and displaying decrypted git-crypt content in unlocked repositories
- Preserve original file bytes through a read-only file system so VS Code handles text encodings, binary files and image previews in native editors
- Reuse identical diff snapshots without duplicate tabs or cached contents, while keeping changed file versions and repository contexts isolated
- Open branch comparison diffs independently of Git's stored-content line counts, including files decrypted by textconv drivers
- Stream Git output without the former 10 MiB buffer limit, preserving cancellation and Git error details

#### Git Operations
- Honor standard rebase options, including autostash, merge preservation, interactive autosquash, onto and the supplied editor environment
- Push selected branches to their configured upstream destination even when local and remote branch names differ or the tracking reference was pruned
- Read comparison file lists and revision contents from the selected worktree rather than the main working directory
- Respect explicit fetch tag options, forced checkout, commit sign-off trailers and empty commits/amendments; use CLI fallback when native Git APIs cannot express the requested options
- Prune deleted remote-tracking branches during Fetch and Fetch All across views and both Git backends, so Look Graph removes branches deleted on the server while preserving local branches
- Use the existing push recovery actions across views when upstream commits reject a push, and distinguish recovery or cancellation from a completed push
- Preserve commit drafts when cancelling an operation or when the commit fails

## [1.3.0] - 2026-11-14

### Added

#### Changes Panel
- Resize staged, unstaged, conflict, stash and submodule lists vertically, with independent scrolling and remembered sizes

#### Branch Comparison
- Compare any two local or remote branches in a separate editor window, with changes since divergence or between branch tips
- Select two branches with Ctrl/Cmd-click and compare them directly from the toolbar or context menu
- Search changed files by path and paginated commits by message, author or hash, inspect each commit's full message and changed files, and open native VS Code diffs
- Track viewed files and resize results and commit-message panels
- Keep comparisons pinned to specific commits and offer refresh when branches move

#### Commit History and Look Graph
- Compare two selected commits in the native VS Code changes editor

#### Look Graph Tags
- Browse and search tags in the branch panel, select their commits, and open native tag context menus from the list or graph badges
- Check out a tag in detached HEAD mode or create and check out a branch from it, with an explicit detached-state notice and a return action for the previous branch
- Distinguish local-only, published, differing and unverifiable tags using per-remote checks, with a manual refresh action
- Push only the selected tag to a chosen remote without force-overwriting remote tags

### Changed

#### Changes Panel
- Indent section children consistently and remove duplicate borders around resizable stash and submodule lists

#### Webview
- Share searchable dropdowns across branch comparison and graph filters, with keyboard navigation, loading states and paginated branch choices
- Reuse commit details and file trees across history, graph and comparison views

### Fixed

#### Changes Panel
- Refresh the activity badge from the latest Git status without waiting for worktree topology, stashes or submodule metadata, including while Changes is hidden

#### Look Graph Tags
- Allow mouse and keyboard tag context-menu events to reach VS Code without replacing the tag context with its parent commit

#### Commit History and Look Graph
- Adapt context menus to the selection and hide single-item actions, including comparisons with Local or Worktree, when multiple items are selected
- Honour detached checkout options and resolve annotated tags to their target commits while retaining their tag object IDs

## [1.2.14] - 2026-10-20

### Fixed

#### Changes Panel
- Clear a stale Activity Bar change badge after VS Code recreates the Changes webview with a clean repository

## [1.2.13] - 2026-10-02

### Fixed

#### Webview
- Dismiss custom tooltips when their target leaves the DOM, cancel pending hover delays, and restore temporary target attributes

## [1.2.12] - 2026-10-02

### Fixed

#### Changes Panel
- Clear the activity badge when the repository changes or becomes clean, and prevent canceled refreshes from restoring stale counts or errors

## [1.2.11] - 2026-10-02

### Fixed

#### Repo loading
- Prevent background repository reads from creating optional index locks and avoid redundant submodule status scans
- Reconcile initialized and deinitialized submodules without reloading the window, and prevent stale runtimes from executing actions in a parent repository
- Identify gitlinks from Git status metadata, including removed and conflicted entries, without misclassifying ordinary files from stale `.gitmodules` configuration
- Avoid repository rediscovery for routine submodule and worktree metadata writes and reuse status snapshots when loading repository summaries
- Cancel index-lock retry waits immediately and honor initialization, recursive, and remote options when updating submodules

#### Look Graph
- Keep incoming and parallel lanes continuous through worktree WIP rows without moving lane transitions away from their commits
- Align WIP and merge marker sizes and hide graph lines beneath their full outlines while preserving hollow WIP centers and selected-row backgrounds

#### Packaging
- Exclude local IntelliJ IDEA project metadata and shelved changes from VSIX packages

## [1.2.10] - 2026-08-31

### Fixed

#### Repo loading
- Race loading issue resolved
- Large repo git action application accelerated

## [1.2.9] - 2026-08-18

### Added

#### Multi-Repo
- Add a resource-scoped `lookGit.repositoryScanMaxDepth` setting with live repository redetection and independent values for each workspace folder

### Fixed

#### Multi-Repo
- Keep the active repository content visible while browsing collapsible child repositories, with semantic parent and root navigation shared by Changes, Commit History, and Look Graph
- Hide discovered nested repositories from their parent's Changes state and global actions while keeping them available through the Repository Navigator
- Keep repositories available when the index contains gitlinks that are not registered in `.gitmodules`

## [1.2.8] - 2026-08-13

### Added

#### Changes Panel
- Show selection checkboxes for change rows, folders, and submodules when selecting files for batch actions

#### Visual Rebase
- Add drag-and-drop commit reordering alongside the existing move controls
- Add in-panel ref pickers, automatic plan previews, published-history and dirty-worktree risk confirmation, and explicit backup-ref status
- Show the files changed by the selected commit in the inspector and open file diffs in pinned editor tabs
- Add dedicated running, paused, conflict, failed, aborted, and completed states with contextual Continue, Skip, and Abort actions
- Expand the generated interactive-rebase scenario to cover linear actions, sequential conflicts, merge topology, merge conflicts, alternate replay targets, published commits, and autostash

#### Webview
- Expand file and folder icon coverage to all 1,244 bundled `vscode-icons` assets with cached on-demand loading
- Add extension-aware search to the generated icon gallery

### Changed

#### Visual Rebase
- Keep the Visual Rebase panel visible while opening commit diffs and merge editors, and close its floating editor window when cancelling

### Fixed

#### Changes Panel
- Stash only the selected files while preserving staged and unselected working-tree changes across regular, keep-index, include-untracked, and staged stash modes
- Disable the commit action selector whenever the primary Commit action is unavailable

#### Commit History and Look Graph
- Add regression coverage for context actions targeting multiple selected commits

#### Webview
- Replace delayed native browser tooltips with consistent webview tooltips and prevent duplicate native titles

#### Visual Rebase
- Present rebase conflicts as a resolvable paused state instead of an operation failure and avoid rendering the same Git error twice

#### File Icons
- Preserve official TypeScript and JavaScript variants, React icons for JSX and TSX, and specialized TypeScript definition icons
- Restore missing Kotlin script, GraphQL, Elixir script, Erlang header, Scala script, generic configuration, and folder alias associations

## [1.2.7] - 2026-08-11

### Added

#### Look Graph
- Add a Push action for the selected local branch in the branch panel toolbar
- Add a paginated branch details panel with remote URL, upstream tracking, HEAD parents, and recent commits
- Cover branch publication, behind-state recovery, divergence handling, and force-with-lease with a real VS Code E2E workflow

### Changed

#### Branches
- Disable Fetch and Update actions when the selected branch has not been published
- Publish new branches and push branches that are only ahead without an extra prompt
- Offer Update for branches that are behind and contextual update or checkout recovery for diverged branches
- Prefer force-with-lease for diverged branches and place raw force push behind an advanced action and explicit confirmation
- Fetch and recalculate branch tracking after an unexpected non-fast-forward rejection before offering recovery actions

## [1.2.6] - 2026-08-01

### Fixed

#### Repository Lifecycle
- Detect repositories initialized or removed after opening a workspace without requiring a window reload
- Refresh Changes, Commit History, and Look Graph after Git operations and external repository changes
- Handle unborn branches in fresh repositories so default branch and WIP state load without revision errors
- Keep repository lifecycle updates synchronized for worktrees, submodules, and multi-repository workspaces

## [1.2.5] - 2026-07-15

### Added

#### Documentation
- Add animated README demos for Commit History and Git blame workflows

## [1.2.4] - 2026-07-09

### Added

#### Changes Panel
- Prompt for regular or squash merge when merging branches from Look Git
- Prefill the commit composer with Git's generated squash merge message after squash merges, including submodule commit composers

### Changed

### Fixed

#### Look Graph
- Restore worktree WIP rows in graph data after status parsing changes
- Compare repository, worktree, and submodule paths consistently across platforms

#### Branches
- Avoid detached checkouts when checking out remote branches from Look Git actions

## [1.2.3] - 2026-07-02

### Added

#### Git Blame
- Add editor Git blame commands for inline blame, full-file annotations, and reveal-in-history/graph links from blame hovers
- Add blame display settings for merged commit blocks, changed-line highlighting, date format, and author name format

## [1.2.2] - 2026-07-02

### Fixed

#### Commit History
- Preserve the floating file history panel context while hidden so pending commit details continue resolving when switching tabs or windows

## [1.2.1] - 2026-06-30

### Fixed

#### Look Graph
- Fix infinite loader when clicking a newly created worktree in the graph panel
- Re-register worktrees on file-watcher refresh so new worktrees are resolvable at runtime
- Distinguish details request errors from stale graph errors using `error.operation`
- Widen graph toolbar input and add ellipsis overflow for long filter values

#### Commit History
- Fix file path truncation in the commit history file list when no rename is present

## [1.2.0] - 2026-06-26

### Added

#### Multi-Repo
- Discover repositories inside non-Git workspace folders and expose repository navigation in Changes, Commit History, and Look Graph

## [1.1.3] - 2026-06-22

### Fixed
- Avoid blink on unchanged refresh
- Align resizable column headers with table rows

## [1.1.2] - 2026-06-17

### Changed

#### Packaging
- Exclude Storybook configuration and generated Storybook/artifact output from VSCE packages


## [1.1.1] - 2026-06-17

### Added

#### Look Graph
- Add persistent resizable columns for commit message, author, and date in the graph table, with mouse and keyboard resizing

#### Tooling
- Add Storybook previews for shared controls, Changes panel components, Look Graph components, Commit History components, and full feature scenarios
- Add searchable icon gallery generation for bundled file icons, Codicons, and Iconify assets

#### Webview
- Add file icon support for `.plist`, `.pbxproj`, `.gradle`, and `pom.xml` files

## [1.1.0] - 2026-06-15

### Added

#### Visual Rebase
- Add a floating Visual Rebase panel for commit and graph interactive rebase actions, with editable pick/reword/edit/squash/fixup/drop/break actions and merge-aware planning that preserves topology
- Detect active interactive rebases when the panel is reopened, then expose Continue, Skip, Abort, merge editor, mark resolved, accept current, and accept incoming actions for conflicted files
- Add a `lookGit` interactive-rebase-conflicts fixture for testing multi-commit rebases with multiple conflicts

### Fixed

#### Commit History
- Harden commit context actions so reset, rebase, and other commit commands consistently target the selected commit from Commit History and Look Graph context menus

#### CI
- Normalize path assertions across macOS and Windows and stabilize Git-backed Visual Rebase tests

## [1.0.8] - 2026-06-14

### Added

#### Commit History
- Add **Show History for Selection...** to the editor Look Git context menu, opening paginated commit history for the selected line range in a floating history window

## [1.0.7] - 2026-06-14

### Added

#### Commit History
- Add a floating commit message editor for rewording commits, with multiline editing, a Commit action that applies the rewritten message, and VS Code language model generation for replacement messages

## [1.0.6] - 2026-06-12

### Added

#### Changes
- Support multiline commit messages in the commit box — Enter inserts a new line, Ctrl/Cmd+Enter commits, and the field grows to fit the message

## [1.0.5] - 2026-06-12

### Added

#### Documentation
- Add annotated screenshots and an animated demo to the README and Marketplace listing, referenced by absolute URLs so they render on the Marketplace and in-editor Extensions view

## [1.0.4] - 2026-06-12

### Fixed

#### Commit History
- Make the "Show Output" button on a failed operation reveal the Look Git output channel with the captured error, matching Look Graph, instead of toggling an empty output panel

## [1.0.3] - 2026-06-11

### Fixed

#### Commit History
- Open changed-file diffs reliably on Windows by diffing commit blob snapshots instead of Windows-sensitive `git:` document URIs

#### CI
- Pin Windows CI jobs to `windows-2022` to avoid `windows-latest` runner image drift breaking E2E tests

#### Packaging
- Run VSCE through the local `@vscode/vsce` CLI entrypoint so `pnpm run vsix` works on Windows

## [1.0.2] - 2026-06-09

### Fixed

#### Diffs
- Open submodule (gitlink) diffs consistently across the Changes panel, Look Graph, and Commit History

#### Commit History
- Use the badge foreground color for the file-count badge so it stays legible against the badge background across themes

## [1.0.1] - 2026-06-09

### Changed

#### Licensing
- Switch Look Git from MIT to PolyForm Noncommercial 1.0.0, with paid commercial licensing required for commercial use

## [1.0.0] - 2026-06-09

### Added

#### Commit History
- Show selection checkboxes beside every commit after the first commit is selected, with the selected commit checked by default, so multi-commit actions are easier to discover and adjust

#### Look Graph
- Add newer graph layout renderers for large histories, including a logical v4 renderer and Bezier edge rendering across graph layouts

#### Tooling
- Add a `lookGit` stash-pop fixture for repositories where local unstaged changes block applying a stash

### Changed

#### Look Graph
- Improve graph pagination so load-more requests preserve lane continuity and avoid unnecessary layout jumps
- Refine graph search pagination for branch, path, author, date, message, and hash-filtered histories
- Optimize graph pagination and reachability checks for larger repositories

#### Webview
- Unify operation feedback patterns and improve conflict guidance and keyboard menu behavior

#### Tooling
- Package release VSIX files with the stable Look Git display name and filename on every branch

### Fixed

#### Changes Panel
- Keep stash-pop failures visible when local changes would be overwritten, with `Show Output` and `Dismiss` actions
- Keep stash and submodule hover actions scoped to their own header rows

#### Look Graph
- Stabilize graph load-more layout and connect stacked dots correctly across pagination lane locks
- Disable invalid graph context actions

## [0.9.1] - 2026-06-05

### Fixed

#### Changes Panel
- Open conflicted files, including submodule conflicts, directly in VS Code's modern 3-way merge editor using Git conflict stages

## [0.9.0] - 2026-06-05

### Added

#### Look Graph
- Add explicit empty states for repositories with no commits and filtered graphs with no matching commits
- Add actionable graph errors with retry and output details, plus keyboard navigation between commits with Arrow Up and Arrow Down
- Add branch badges for local branches that have remotes available but are not published yet

#### Tooling
- Add `lookGit` fixture scenarios for empty repositories, remote-only repositories, unpublished branches, and unavailable remotes
- Add UX reference SVGs for graph empty states, actionable errors, keyboard navigation, operation feedback, and special Git states

### Changed

#### Changes Panel
- Show a clear-filters action when filtering hides every change row

#### Commit History
- Show a clear-filters action when commit search has no matches

## [0.8.0] - 2026-06-05

### Added

#### AI
- Add `Explain this diff` for selected Changes rows, Look Graph commits, and Commit History commits using the VS Code language model API
- Add review buttons to Changes, Staged, and submodule change bars to explain patchable diffs from the current section or submodule
- Support explaining staged, unstaged, untracked, multi-file, multi-commit, and submodule-scoped diffs in read-only Markdown documents

### Changed

#### Changes Panel
- Default the changes view to list mode while preserving the user's selected list/tree mode in VS Code webview state

### Fixed

#### Commit History
- Show an empty history state instead of a Git error for initialized repositories that do not have any commits yet

#### Look Graph
- Handle repositories without a local `HEAD` commit while still rendering fetched remote refs when available

## [0.7.0] - 2026-06-05

### Added

#### Changes Panel
- Add `Apply Patch...` to the native Changes panel menu and Command Palette, with clipboard/file sources, working-tree or staged apply modes, preflight validation, conflict-aware refresh, output details, and VS Code toast feedback
- Add `Create Patch...` for selected change rows, including staged, unstaged, untracked, and submodule-scoped selections with copy-to-clipboard or save-to-file destinations

## [0.6.0] - 2026-06-04

### Added

#### Changes Panel
- Add VS Code language model commit message generation from staged changes
- Add file sorting modes for path, name, status, and extension in the native Changes view menu
- Add native submodule toolbar context actions for pull, push, fetch, commit, changes, branch, remote, stash, and tags workflows
- Add a compact commit composer that shows the target branch and delegates advanced commit options to a native VS Code menu

### Fixed

#### Changes Panel
- Publish branches without an upstream through VS Code Git instead of failing with a plain push
- Keep advanced commit composer actions working for both the main repository and submodule scopes

## [0.5.0] - 2026-06-04

### Added

#### Look Graph
- Add operation feedback for graph Git commands with running, success, and failure states
- Show busy indicators on graph fetch, update selected branch, and refresh controls while operations are active
- Surface background remote operations as started instead of implying completion when work continues in a hidden terminal

## [0.4.0] - 2026-06-04

### Added

#### Commit History
- Add a repository scope selector when submodules are available, so toolbar actions, commit details, diffs, and commit commands can run against the selected submodule
- Add end-to-end coverage for commit history submodule scope workflows

### Changed

#### Look Graph
- Show full commit dates with hours, minutes, and seconds in the graph date column

## [0.3.0] - 2026-06-03

### Added

#### Look Graph
- Add reusable resizable panels for the branch panel, commit details panel, and commit message sub-panel
- Add file search to the commit details panel
- Increase the branch panel resize limit for long branch names

#### Webview
- Reuse a shared search input across branch search, commit details file search, commit history search, and graph text/hash search
- Add file icons for `Fastfile`, `.bin`, and `.properties` files

## [0.2.3] - 2026-06-03

### Fixed

#### Look Graph
- Make the branch panel resize handle keyboard accessible with ARIA sizing metadata and arrow-key resizing
- Restore document cursor and text-selection state when branch panel resizing is interrupted

## [0.2.2] - 2026-06-03

### Added

#### Webview
- Add `lookGit.fontSize` so Look Git can follow VS Code `editor.fontSize` by default or use an independent user-configured font size

### Fixed

#### Webview
- Apply font-size changes live to Changes, Commit History, and Look Graph webviews without requiring a reload
- Improve readability of branch tracking, current-branch, graph ref, and history ref badges

## [0.2.1] - 2026-06-03

### Fixed

#### Commit History
- Delegate fetch, pull, and push toolbar actions to VS Code Git so HTTPS remotes can use the normal credential and authentication flow instead of failing in headless CLI mode

## [0.2.0] - 2026-06-02

### Added

#### Changes Panel
- Open parent-repo submodule gitlink diffs, including dirty submodule pointers, in a read-only generated diff document
- Open stash file diffs from stash rows and keep row selection/expansion stable across refreshes
- Native VS Code context menus and toolbar commands for refresh, graph navigation, view/sort, commit, branch, remote, stash, tag, pull, push, and fetch workflows

#### Look Graph
- Repository toolbar actions for selecting branches, returning to the current item, fetching, pulling, pushing, refreshing, and switching tree/list views
- Branch panel actions for create, update selected, delete, compare with local, show current branch, fetch, expand all, and collapse all
- Branch context actions for worktree-aware branch comparisons, worktree opening/reveal, checkout, rebase, merge, push, rename, and delete
- Remote branch indicators, origin badges, and not-pushed commit counters

#### Packaging
- VSIX packaging script support for experimental display names and filenames

### Fixed

#### Changes Panel
- Preserve expanded submodules, stashes, staged, unstaged, and conflict sections after parent status refreshes
- Keep submodule staged, unstaged, stash, and conflict sections toggleable and omit empty submodule detail sections
- Avoid save prompts when closing generated submodule gitlink diff documents

#### Look Graph
- Refresh branch ahead/behind state after fetch operations
- Route generated diff views through read-only virtual documents instead of dirty temporary editors

## [0.1.1] - 2026-06-02

### Fixed

#### Changes Panel
- Preserve expanded submodules after parent status refreshes and reload stale submodule details without collapsing the UI
- Preserve expanded stash entries when the same stash still exists after refreshes, and reload missing stash file details automatically
- Ignore stale submodule and stash detail responses after the underlying item disappears or changes identity

## [0.1.0] - 2026-06-02

### Added

#### Changes Panel
- Staged, unstaged, and conflict sections with file-type icons and status letters
- Hover-only inline action buttons (diff, stage, unstage, discard, open)
- Tree and list view modes with depth-based indentation
- Keyboard arrow navigation between file rows; Enter opens diff
- Stash creation via inline prompt in the Changes section header
- Stash panel: expand stash items to browse files and open diffs; apply, pop, drop actions
- Conflict resolution: merge editor launch, Accept Ours / Theirs, Mark Resolved per file

#### Commit History
- Paginated commit list (50 commits per page) with search/filter
- Multi-expand: multiple commits can be open simultaneously
- Each expanded commit shows subject, body, relative date, author, and copy-hash button
- Changed files displayed as a folder tree with click-to-diff support
- Submodule gitlink entries blocked from unsafe diff navigation

#### Look Graph
- SVG lane graph with 10 rotating colors; Bezier curves for merges and forks
- Primary branch (current) pinned to lane 0
- Branch panel: Local / Remote / Worktrees collapsible tree
- WIP rows above each dirty worktree's HEAD commit (staged/unstaged/untracked/conflict counts)
- Commit details side panel: full message, file tree, click-to-diff
- Branch commands: checkout, push, rename, delete, rebase, merge
- Worktree commands: add, remove, open in new window
- Graph filters: search text/hash, branch, author, date range, path
- Pagination with lane continuity across page loads

### Architecture

- Strict 4-layer architecture: `core` (pure logic) → `protocol` (typed messages) → `extension` (VS Code host) → `webview` (React)
- All string union types replaced with TypeScript string enums
- Virtual scrolling for commit graph (row-height 24px, overscan 8)
- `assignLanes` algorithm with primary-branch pinning and locked lanes for pagination

## [0.0.1] - 2026-05-29

### Added

- Initial experimental React-based VS Code extension shell.
