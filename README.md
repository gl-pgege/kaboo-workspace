# kaboo-workspace

A computer for every agent chat. Agents work in a sandbox the way a proficient employee works at a desk: folders, the
product's skills, and one command-line tool that calls the product's GraphQL services. Those services stay the single
source of truth: they enforce permissions, trigger approvals and keep the records.

**Status: 0.1, the first working release.** Every piece below exists and is tested; expect changes as the first
product (EndofSzn) adopts it. See CHANGELOG.md.

## What it provides

| Entry point | Runs | What it does |
|---|---|---|
| `@pgege/kaboo-workspace/server` | in your backend | Builds a computer per chat on any sandbox provider (E2B, Docker, or your own adapter), lays out its folders, and serves the `sandbox_run` tool: runs commands, streams and trims output, attaches pictures the agent `view`s, keeps a record per script run with a token that lives only as long as the command. |
| `@pgege/kaboo-workspace/approvals` | in your backend | One approvals table for direct tool calls and whole script runs, and the `kaboo_approval` responses that kaboo-workflows turns into cards. |
| `@pgege/kaboo-workspace/artifacts` | in your backend | Versioned artifacts on plain git: change requests, a merge queue with checks on the combined result, squash merges as versions, and a live pointer. You supply the checks, preview builds and deploys. |
| `@pgege/kaboo-workspace/skills` | in your backend | Skills in the open Agent Skills format (`<name>/SKILL.md`), by audience, synced read-only into computers. |
| `@pgege/kaboo-workspace/manifest` and the `kaboo-workspace` command | at build time | Turns your GraphQL schema (plus a description overlay and directives) into a command manifest, and checks the schema is documented well enough to generate from. |
| The toolkit (GitHub release assets) | inside the sandbox | One standalone executable: the command-line runner you name (EndofSzn calls it `eos`), `view`, `tasks`, and git's credential helper. |

## Background tasks

Long work runs without anyone waiting on it, and its end is delivered to the product once. `Tasks` (in `/server`)
keeps them: each belongs to a chat, is numbered within it, and ends exactly once as passed, failed, couldn't run or
stopped. `onFinished` tells the product; a delivery that fails is made again by the next one that succeeds and at
start-up, so write it idempotently.

- **In the computer:** `tasks start [--label "…"] -- <command>` runs a command in the background and prints
  `task <n> started` at once. It's checked like any command (a change to the product only if the command that started
  it was approved for it), gets its own token while it runs, keeps its output in `~/tasks/<n>.log`, and reports its own
  end. `tasks`, `tasks show <n>`, `tasks output <n>` (pipeable) and `tasks stop <n>` read and stop them. There is no
  `tasks wait`: the product hands a task's result to the agent as its next turn.
- **Pushes:** `gitHandler`'s `onPushed(push, pusher, check)` gets the accepted push and a `check` that runs its checks
  and preview; start it as a task and answer at once, so `git push` returns in seconds.
- **A call whose caller gave up:** pass `run()` an `AbortSignal`; if it aborts while the command runs, the command
  carries on as a task.
- **Computers stay awake** while a started command runs in them (`Sandbox.keepAwake`; E2B otherwise pauses a sandbox a
  set time after it was last connected to). A computer the provider lost closes its running commands as couldn't run.
- **Stopping a chat:** `workspace.stopChat(chat)` is the person's Stop. Every running task ends as stopped (commands
  are killed; server work finishes its step but its task is already ended, so it reports nothing), no stopped task's
  end is delivered, and the chat's approved or running commands are stopped with their tokens revoked: a command still
  running in the foreground is killed with everything it started, can't call the product or become a task, and a
  repeat of its tool call is refused.
- Mount `tasksHandler(workspace)` where computers reach the service, and pass that address as `service`.

## How a product uses it

1. Install `@pgege/kaboo-workspace` in your backend and host the server with your sandbox adapter, your schema's
   command manifest, your artifacts and your skills.
2. Build your sandbox image with the toolkit executable from the GitHub release, named after your product.
3. Give your agents the `sandbox_run` tool (kaboo-workflows) and show its cards (kaboo-react).

## Releases

CI publishes to npm with Trusted Publishing when `main` has a version npm doesn't, tags it and attaches the toolkit
executables for Linux x64 and arm64 to the GitHub release.

## License

MIT
