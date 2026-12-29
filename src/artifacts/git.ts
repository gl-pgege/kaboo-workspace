import { spawn } from 'node:child_process';

/** Runs git and returns its output; throws with git's own message on failure. */
export function git(args: string[], options: { cwd?: string; env?: Record<string, string>; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'kaboo-workspace',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'workspace@kaboo.invalid',
        GIT_COMMITTER_NAME: 'kaboo-workspace',
        GIT_COMMITTER_EMAIL: 'workspace@kaboo.invalid',
        ...options.env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(stdout) : reject(Object.assign(new Error(`git ${args[0]} failed: ${stderr.trim() || stdout.trim()}`), { stdout, stderr, code }))));
    // The process may exit before reading its input; the unread rest then has nowhere to go.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

/** Runs git and returns its output as bytes (file contents, which may not be text). */
export function gitBytes(args: string[], cwd: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`git ${args[0]} failed: ${stderr.trim()}`))));
    child.stdin.on('error', () => undefined);
    child.stdin.end();
  });
}

/**
 * The pre-receive hook every repository gets. It enforces the rules for pushes from computers, whatever they run:
 *
 * - only `main` and `cr/*` branches exist; no tags or other refs;
 * - `main` moves only through the service's own merge (marked with KABOO_WORKSPACE_SERVICE, which pushes over HTTP
 *   never carry); it's never deleted or rewritten;
 * - a `cr/*` branch must be an open change request (listed in `kaboo-workspace-open` in the repository);
 * - files with refused extensions (listed in `kaboo-workspace-refused`) can't be added or changed on a branch;
 * - protected files (listed in `kaboo-workspace-protected`) can't be changed on a branch.
 */
export const PRE_RECEIVE = `#!/bin/sh
zero=0000000000000000000000000000000000000000
status=0
while read old new ref; do
  case "$ref" in
    refs/heads/main)
      if [ -z "$KABOO_WORKSPACE_SERVICE" ]; then
        echo "refused: main moves only by merging a change request" >&2; status=1; continue
      fi
      if [ "$new" = "$zero" ]; then echo "refused: main can't be deleted" >&2; status=1; continue; fi
      if [ "$old" != "$zero" ] && ! git merge-base --is-ancestor "$old" "$new"; then
        echo "refused: main's history can't be rewritten" >&2; status=1; continue
      fi
      ;;
    refs/heads/cr/*)
      branch=\${ref#refs/heads/}
      if [ "$new" = "$zero" ]; then
        if [ -z "$KABOO_WORKSPACE_SERVICE" ]; then echo "refused: change requests are closed by the service, not deleted" >&2; status=1; fi
        continue
      fi
      if ! grep -qx "$branch" kaboo-workspace-open 2>/dev/null; then
        echo "refused: $branch isn't an open change request" >&2; status=1; continue
      fi
      base=$(git merge-base refs/heads/main "$new" 2>/dev/null)
      if [ -n "$base" ]; then changed=$(git diff --name-only "$base" "$new"); added=$(git diff --name-only --diff-filter=AMR "$base" "$new"); else changed=$(git ls-tree -r --name-only "$new"); added="$changed"; fi
      if [ -s kaboo-workspace-refused ]; then
        bad=$(printf '%s\\n' "$added" | grep -iE "\\\\.($(paste -sd'|' kaboo-workspace-refused))$")
        if [ -n "$bad" ]; then
          echo "refused: these files can't be in this repository (keep them as files in the product, referenced by id):" >&2
          printf '  %s\\n' $bad >&2; status=1; continue
        fi
      fi
      if [ -s kaboo-workspace-protected ] && [ -n "$base" ]; then
        kept=$(printf '%s\\n' "$changed" | grep -Fx -f kaboo-workspace-protected)
        if [ -n "$kept" ]; then
          echo "refused: these files are kept as they are; change something else:" >&2
          printf '  %s\\n' $kept >&2; status=1; continue
        fi
      fi
      ;;
    *)
      echo "refused: only main and cr/* branches can be pushed ($ref)" >&2; status=1
      ;;
  esac
done
exit $status
`;

/**
 * The post-receive hook every repository gets: after a push lands, it hands the updated branches to the git server
 * (over the local socket named in KABOO_WORKSPACE_PUSH_SOCKET) and prints what the server reports back (the push's
 * checks, its preview) before exiting, so `git push` returns when the push has been checked, with the results as
 * `remote:` lines. Pushes not made through the git server (no socket) are left alone.
 */
export const POST_RECEIVE = `#!/usr/bin/env node
const socketPath = process.env.KABOO_WORKSPACE_PUSH_SOCKET;
if (!socketPath) process.exit(0);
let input = '';
process.stdin.on('data', chunk => (input += chunk));
process.stdin.on('end', () => {
  const updates = input.split('\\n').filter(Boolean).map(line => {
    const [old, next, ref] = line.split(' ');
    return { old, new: next, ref };
  });
  const socket = require('node:net').createConnection(socketPath, () => {
    socket.end(JSON.stringify({ artifactId: process.env.KABOO_WORKSPACE_ARTIFACT, push: process.env.KABOO_WORKSPACE_PUSH, updates }) + '\\n');
  });
  socket.on('data', chunk => process.stdout.write(chunk));
  socket.on('error', error => {
    process.stdout.write('The push landed, but its checks could not be started: ' + error.message + '\\n');
    process.exit(0);
  });
  socket.on('close', () => process.exit(0));
});
`;
