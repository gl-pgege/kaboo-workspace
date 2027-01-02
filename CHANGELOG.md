# Changelog

## 0.6.1 (2027-01-02)

- **Stop kills a command still running in the foreground**, with everything it started. `stopChat` ended background
  tasks and revoked a running command's token, but the command itself ran on (a `sleep 45 && touch` still touched).
  Its processes are found by the run's marker in their environment (`/proc/*/environ`; children inherit it), on any
  provider. `WorkspaceStore.stopRuns` returns the ids of the runs that were running.

## 0.6.0 (2027-01-02)

- **Stop reaches everything a chat started.** `workspace.stopChat(chat)` ends every running task of the chat as
  stopped without delivering any of those ends (so nothing starts another turn), kills its commands, and stops its
  approved or running commands with their tokens revoked (a command whose caller gave up after the stop never becomes
  a task; calling its tool call again is refused). `Tasks.stopAll(chat)` is the task half.
- **Stores:** `WorkspaceStore` gains `stopRuns(chat)`, and `ScriptRunStatus` gains `stopped`. A custom store must
  implement it (the memory and SQL stores do; no schema change).

## 0.5.1 (2027-01-01)

- **`tasks start` says what happens next:** after `task <n> started`, a line that the result is delivered by itself
  when the task ends (so agents don't wait or poll) and that `tasks output <n>` shows what it has printed so far.

## 0.5.0 (2027-01-01)

- **Preview pictures on any screen.** `previewScreenshot` takes `device` phone (390×844), tablet (834×1194), laptop
  (1280×800), desktop (1366×900) or wide (1920×1080), and optional `width` (320–2560) and `height` (480–4000) for any
  other size, keeping the kind's touch and browser (a 360-wide phone: `device: "phone", width: 360`). Unknown kinds
  and sizes out of range are refused with what's allowed. `PreviewScreenshot` gains `width` and `height`.
- **Breaking:** the `screenshot` option gets a `PreviewScreen` (`{ device, width, height }`) instead of
  `'phone' | 'desktop'`. `previewScreen()`, `SCREENS` and the types are exported from `/artifacts`.

## 0.4.2 (2027-01-01)

- **Skills can change after a computer has them.** `syncSkills` made the copy read-only folders and all, so the next
  sync couldn't remove it ("Permission denied") and every command in that computer failed until it was made again.
  The old copy is made writable just before it's replaced. A test now syncs twice on a real computer.

## 0.4.1 (2027-01-01)

- **A provider refusing to keep a computer awake never stops the work.** A started command was marked couldn't run
  when `keepAwake` threw (an E2B cluster whose longest sandbox lifetime is under the one asked for). The work now runs
  regardless (the computer may pause and resume with it when next used), and the new `onWarning` option reports it.

## 0.4.0 (2027-01-01)

Background tasks: long work runs without anyone waiting on it, and no timer decides anything.

- **`Tasks`** (`/server`): work that ends exactly once (`passed`, `failed`, `couldnt`, `stopped`), numbered per chat. A
  start with a running task's `key` joins it. `onFinished` delivers each end once; a failed delivery is made again by
  the next one that succeeds and by `recover()` at start-up, which also hands running server work back to run again.
  Stores gain the task methods (`kw_task`).
- **`tasks` in the computer:** `tasks start [--label] -- <command>` runs a command in the background (in the folder it
  ran from, its output in `~/tasks/<n>.log`) and prints `task <n> started` at once; `tasks`, `tasks show`,
  `tasks output` (pipeable) and `tasks stop` read and stop them. A started command is analysed like any other (the
  analysis reads through `tasks start`), may change the product only if the command that started it was approved for
  it, gets its own token while it runs, and reports its own end. Serve it with `tasksHandler(workspace)` and pass
  `service`, the address computers reach it at (`KABOO_WORKSPACE_SERVICE`). (`bg` was the first name: it's a bash
  builtin, so it can't be a command.)
- **Breaking: pushes return at once.** `gitHandler`'s `onPushed(push, pusher, check)` replaces `onPushed(result)` and
  `describePush`: it gets the accepted push and a `check` that runs its checks and preview, and returns the lines
  `git push` prints. `Artifacts.acceptPush` and `checkPush` split `pushed`, which remains for edits saved in the
  product. New types `AcceptedPush` and `PushResult`.
- **A call whose caller gave up becomes a task:** `run(context, command, onOutput, signal)`; an abort while the command
  runs lets it carry on, and its result is delivered like any task's.
- **Computers stay awake while work runs in them:** `Sandbox.keepAwake` (E2B: its longest lifetime while a started
  command runs, `awakeMs`), and a computer the provider lost closes its running commands as couldn't run.

## 0.3.10 (2027-01-01)

- **A flag followed by a short flag is true:** `--full-page -q` no longer takes `-q` as the flag's value (it failed with "--full-page is true or false, not \"-q\""); `-q` and `-f` still count.

## 0.3.9 (2026-12-29)

- **Step labels in the person's words:** calls share a verb ("Looking up products and customers"), recipe reads use the skill's title, and common programs get plain labels ("Installing packages", "Sharing changes"); never the tool's name or file paths. A product words its own with the `labels` option (`StepLabels`: skill titles, recipe wording, program labels, the idle label). The analysis records the programs a command runs (`programs`).
- **Raw GraphQL can be turned off:** `generateManifest(schema, { rawApi: false })` makes `<tool> api` refuse with a pointer to `search` and the command's `--help`, leaves it out of the help, and refuses such a call before it runs.

## 0.3.8 (2026-12-29)

- **Commands over 100 KB run on Docker and E2B** (a big heredoc): they go through a script file, as both cap a command's length.
- **A contract test for the sandbox adapters** (`test/providers.contract.test.mjs`): commands, exit codes, environment, streaming, time limits, files and kill, against Docker and, with `E2B_API_KEY`, E2B.

## 0.3.7 (2026-12-29)

- **Who pushed:** `authorize` may return a `context`; `onPushed` and `describePush` get the pusher (`user` and that context), so a product can credit the push to the person and run behind the command.

## 0.3.6 (2026-12-29)

- **Step labels for the chat:** `toToolResult` adds `structuredContent.kaboo_step` (the step's label, exit code, pictures and skills read), which kaboo-workflows 0.37+ shows as the step's label; the model only reads `content`.

## 0.3.5 (2026-12-29)

- **Auto-publish** (off by default): `artifactSettings` / `updateArtifactSettings(autoPublish)`; with it on, a merge that makes a new version of the live artifact publishes it when every live check passes, and never past a failure. `MergeResult.published` and `publishChecks` say what happened. Stores gain `getSettings`/`setSettings` (`kw_artifact_settings`).

## 0.3.4 (2026-12-29)

- **Protected paths** (`protectedPaths`): files kept as they are; pushes to change requests and saved edits that change them are refused. Existing repositories pick up the list on their next push.

## 0.3.3 (2026-12-29)

- **Nested downloads:** a download address like `screenshots.url` saves every file in that list on the result and shows the rest of the result (a browser's outline with its screenshots, say).

## 0.3.2 (2026-12-29)

- **Screenshots of any part of a page:** `previewScreenshot` takes `fullPage`, `selector` (one element) and `scrollY` (the screen at a scroll position), passed to the `screenshot` option as a frame.

## 0.3.1 (2026-12-29)

- **Checkouts at the same time no longer collide:** each uses its own index instead of the repository's (a preview building while a version is published failed on `index.lock`).

## 0.3.0 (2026-12-28)

- **`git push` returns when the push has been checked.** Every repository gets a post-receive hook that hands the pushed change request branches to the git server and prints its report (`describePush`, by default each check) as `remote:` lines; the push checks and preview run inside it. No more polling or waiting for results after a push. Repositories made by older versions get the hook on their next push (`ensureHooks`). `onPushed` still fires.
- **The `checks` hook gets the commit's `tree`** (its files' content hash), so a product can reuse results for identical files, such as a merge whose result is the change request's last push.

## 0.2.5 (2026-12-28)

- **Run timings:** every `sandbox_run` result carries `timings` (milliseconds for getting the computer, with `cold` when it was created, reading the command, records, refreshing, the command and collecting output), so products can see where time goes.

## 0.2.4 (2026-12-28)

- **`… | view` with a slow command before it** (a screenshot): `view` reads stdin as it arrives instead of all at once, which failed with EAGAIN on a pipe that wasn't ready; a closed pipe ends the toolkit's output quietly instead of crashing with EPIPE.

## 0.2.3 (2026-12-28)

- **`previewScreenshot`**: a picture of one page of a revision's preview, phone or desktop (the `screenshot` resolver option), so agents can look at their work with `<tool> … -q | view`.
- **Downloads take `data:` URLs**, saved with their type's extension.

## 0.2.2 (2026-12-28)

- **`ArtifactVersion.previewUrl`** (from the `previewUrl` option), for previews of versions as well as change requests.
- **A relative `root` works:** it's resolved once, as git also runs from scratch folders.

## 0.2.1 (2026-12-28)

- **`createArtifact`** in GraphQL: a new artifact from the product's starter files (the `starterFiles` resolver option).

## 0.2.0 (2026-12-28)

- **Artifacts in SQL:** `SqlArtifactStore` and `ARTIFACTS_MIGRATION` (`kw_artifact`, `kw_change_request`, `kw_version`, `kw_live`, `kw_check`) over the same query function as the workspace store.
- **Reading artifacts:** `resolve` (`main`, `v<n>`, `cr/<n>` or a commit), `tree`, `file`, `diff`; in GraphQL `Artifact.files`, `file`, `diff`, `ArtifactVersion.checks`, and `ChangeRequest.head`, `checks` and `previewUrl` (from a new `previewUrl` resolver option).
- **Edits from the product:** `commitFiles` saves files to an open change request as one commit, checked like a push; `saveArtifactFiles` in GraphQL opens a change request for them when none is given. `rename`/`renameArtifact`; `liveChecks`/`checkArtifactVersion` run the live checks without publishing.

## 0.1.8 (2026-12-28)

- **Union results:** commands whose result is a union get a fragment per member; `--fields` applies to the result type, and an errors-as-data member (one with `errorCode` and `message`) prints `CODE: message` and exits 1.
- **`--fields` expands object fields:** `--fields "id product"` selects the product's own fields (the manifest records each command's object fields).

## 0.1.7 (2026-12-28)

- **Manifest and docs check:** deprecated operations, arguments and input fields are left out of commands and the docs check (introspection hides deprecated input fields, so a check from SDL and one from a live server now agree).

## 0.1.6 (2026-12-28)

- **E2B provider:** a `user` option, so commands run and files are written as the sandbox image's own user (E2B's default is `user`).

## 0.1.5 (2026-12-28)

- **Toolkit:** list shortcuts `--take`, `--skip`, `--sort field:asc|desc` and `--filter` fold into a list's `options` input (Vendure's list queries), shown in its help; `--version` works under any name; a computer without a manifest says so instead of a stack trace.

## 0.1.4 (2026-12-28)

- **Manifest:** an overlay's `exclude` list leaves operations out of both the manifest and `docs-check`, so the list of what agents may never call lives in one file.

## 0.1.3 (2026-12-28)

- **Skills:** `syncSkills` also takes a bundle (`{ files, version }`) another service sent, not only a local `SkillLibrary`.

## 0.1.2 (2026-12-28)

- **Manifest:** overlay `patterns` describe families of generated inputs and arguments (sort and filter inputs, paging options) with globs and `{type}`, `{field}`, `{operation}`, `{arg}` placeholders; exact entries still win. Used by `docs-check` and in generated help.

## 0.1.1 (2026-12-28)

- **Skills:** `Skill.metadata` keeps the frontmatter's `metadata` as written, for a product's own fields (a display title, say).

## 0.1.0 (2026-12-28)

- **Manifest:** `kaboo-workspace manifest` turns a GraphQL schema (SDL, so directives count: `@effect`, `@upload`, `@download`) plus an overlay into a command manifest: deterministic command words from operation names (`updateProducts` → `products update-many`, `assignAssetsToChannel` → `assets assign-to-channel`), flags with types and defaults, default selections, paging and downloads. `kaboo-workspace docs-check` fails on undocumented operations, arguments and input fields.
- **Toolkit:** the runner a product names (`eos`): help, groups and search from the manifest; tables by default, `--json`, `--jsonl`, `--fields`; `--all` and `--limit` paging (top-level or `options` take/skip); `--from` JSON Lines, JSON or CSV into a list argument in one call; uploads as GraphQL multipart requests; downloads to `files/<id>-<name>` (read-only) or fixed paths under `work/<group>/`, with `--out` and `-q`; `api query|mutation` for anything else; exit codes 0, 1, 2 and 3 (refused). `view` marks pictures for the model; `git-credential-kaboo` answers git with the command token. One executable, its role picked by the name it runs as.

## 0.0.1 (2026-12-28)

- First release from CI: the package and its entry points (`/server`, `/approvals`, `/artifacts`, `/skills`, `/manifest`) and the `kaboo-workspace` command, all placeholders for now, plus the toolkit executable for Linux x64 and arm64 on the GitHub release. Published with npm Trusted Publishing and provenance.

## 0.0.0

- Placeholder that reserved the package name on npm.
