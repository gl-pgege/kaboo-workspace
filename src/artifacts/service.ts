import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { git, gitBytes, POST_RECEIVE, PRE_RECEIVE } from './git';
import type { ArtifactRecord, ArtifactStore, ChangeRequestRecord, CheckItem, CheckRecord, LiveRecord, VersionRecord } from './store';

/** The tiers checks run at: every push to a change request, the merge queue, and going live. */
export type CheckTier = 'push' | 'merge' | 'live';

/** What the product plugs in. */
export interface ArtifactHooks {
  /** Run this tier's checks on a commit, checked out at `dir`. Results are kept per commit, so nothing runs twice. */
  checks?(tier: CheckTier, context: { artifact: ArtifactRecord; commit: string; dir: string; tree: string }): Promise<CheckItem[]>;
  /** Build a shareable preview of a change request's latest push. */
  buildPreview?(context: { artifact: ArtifactRecord; changeRequest: ChangeRequestRecord; commit: string; dir: string }): Promise<void>;
  /** Put a version live (build and publish it). */
  deploy?(context: { artifact: ArtifactRecord; version: VersionRecord; dir: string }): Promise<void>;
  /** Told when main moves, with the open change requests whose files now overlap it. */
  onMainMoved?(context: { artifact: ArtifactRecord; version: VersionRecord; overlaps: Array<{ changeRequest: ChangeRequestRecord; files: string[] }> }): Promise<void>;
}

export interface ArtifactsOptions {
  store: ArtifactStore;
  /** Where the bare repositories live (EFS, a disk). */
  root: string;
  hooks?: ArtifactHooks;
  /** File extensions refused in every repository (pictures, documents: they belong in the product as files). */
  refusedExtensions?: string[];
  /** Open change requests allowed per artifact. */
  maxOpen?: number;
  /** Paths kept as they are: pushes and saved edits that change them are refused (the product's own plumbing). */
  protectedPaths?: string[];
}

export class ArtifactError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'cap' | 'conflict' | 'checks' | 'state' | 'empty',
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** A push that landed on a change request: which one, and the commit it's at now. */
export interface AcceptedPush {
  artifactId: string;
  changeRequest: ChangeRequestRecord;
  commit: string;
}

/** A pushed commit, checked. */
export interface PushResult extends AcceptedPush {
  checks: CheckItem[];
}

export type MergeOutcome = { merged: true; version: VersionRecord; published: { live: boolean; items: CheckItem[] } | null } | { merged: false; reason: 'conflict'; files: string[] } | { merged: false; reason: 'checks'; items: CheckItem[] } | { merged: false; reason: 'empty' };

const SERVICE_ENV = { KABOO_WORKSPACE_SERVICE: '1' };

/**
 * Versioned artifacts on plain git. Every artifact is one bare repository whose `main` holds its versions. Work
 * happens on change requests (`cr/<n>-<title>` branches the service opens); merging one combines it with the latest
 * `main`, runs the merge checks on the result, and lands it as one squashed commit: the next version. Which version
 * is live is a separate pointer per owner, set only through `setLive`, past the live checks.
 */
export class Artifacts {
  private readonly queue = new Map<string, Promise<unknown>>();
  private readonly maxOpen: number;

  constructor(private readonly options: ArtifactsOptions) {
    this.maxOpen = options.maxOpen ?? 20;
    // Git runs from scratch folders too, so the repositories' root must not depend on the working directory.
    this.options = { ...options, root: resolve(options.root) };
  }

  repoPath(artifactId: string): string {
    return join(this.options.root, `${artifactId}.git`);
  }

  /** A new artifact: its repository, with the given files as v1. */
  async create(owner: string, name: string, files: Record<string, string | Buffer>, author: string, parentId?: string): Promise<ArtifactRecord> {
    if (!Object.keys(files).length) throw new ArtifactError('An artifact starts with at least one file', 'empty');
    const artifact: ArtifactRecord = { id: randomUUID(), owner, name, parentId, createdAt: new Date() };
    const repo = this.repoPath(artifact.id);
    await mkdir(repo, { recursive: true });
    await git(['init', '--bare', '--initial-branch=main', repo]);
    await git(['config', 'receive.denyNonFastForwards', 'false'], { cwd: repo });
    await git(['config', 'http.receivepack', 'true'], { cwd: repo });
    await this.installHooks(repo);
    await writeFile(join(repo, 'kaboo-workspace-refused'), (this.options.refusedExtensions ?? []).join('\n'));
    await writeFile(join(repo, 'kaboo-workspace-protected'), (this.options.protectedPaths ?? []).join('\n'));
    await writeFile(join(repo, 'kaboo-workspace-open'), '');
    const dir = await this.scratch();
    try {
      await git(['init', '--initial-branch=main', dir]);
      for (const [path, data] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), data);
      }
      await git(['add', '-A'], { cwd: dir });
      await git(['commit', '-q', '-m', name], { cwd: dir, env: authorEnv(author) });
      await git(['push', '-q', repo, 'main'], { cwd: dir, env: SERVICE_ENV });
      const commit = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
      await this.options.store.createArtifact(artifact);
      await this.options.store.createVersion({ artifactId: artifact.id, number: 1, commit, title: name, author, createdAt: new Date() });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return artifact;
  }

  /** Writes the repository's hooks when they're missing or out of date (repositories made by older versions). */
  async ensureHooks(artifactId: string): Promise<void> {
    await this.installHooks(this.repoPath(artifactId));
  }

  private async installHooks(repo: string): Promise<void> {
    // The repository's rules files follow the service's settings (they can change between releases).
    const protectedList = (this.options.protectedPaths ?? []).join('\n');
    if ((await readFile(join(repo, 'kaboo-workspace-protected'), 'utf8').catch(() => null)) !== protectedList) await writeFile(join(repo, 'kaboo-workspace-protected'), protectedList);
    for (const [name, content] of [['pre-receive', PRE_RECEIVE], ['post-receive', POST_RECEIVE]] as const) {
      const path = join(repo, 'hooks', name);
      const current = await readFile(path, 'utf8').catch(() => null);
      if (current === content) continue;
      await mkdir(join(repo, 'hooks'), { recursive: true });
      await writeFile(path, content);
      await chmod(path, 0o755);
    }
  }

  /** A copy of an artifact's latest version as a new artifact (its own history starts at v1). */
  async duplicate(artifactId: string, name: string, author: string): Promise<ArtifactRecord> {
    const artifact = await this.artifact(artifactId);
    const files = await this.files(artifactId, 'main');
    return this.create(artifact.owner, name, files, author, artifactId);
  }

  /** Every file of a commit or branch, path → bytes. */
  async files(artifactId: string, revision: string): Promise<Record<string, Buffer>> {
    const dir = await this.checkout(artifactId, revision);
    try {
      const out: Record<string, Buffer> = {};
      for (const path of await walk(dir)) out[relative(dir, path).split(sep).join('/')] = await readFile(path);
      return out;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * A revision as a commit: `main`, `v3` (a version), `cr/3` (a change request's latest push, open or closed), or a
   * commit hash.
   */
  async resolve(artifactId: string, revision: string): Promise<string> {
    const repo = this.repoPath(artifactId);
    const version = /^v(\d+)$/.exec(revision);
    if (version) {
      const found = await this.options.store.getVersion(artifactId, Number(version[1]));
      if (!found) throw new ArtifactError(`No ${revision}`, 'not-found');
      return found.commit;
    }
    const cr = /^cr\/(\d+)$/.exec(revision);
    if (cr) {
      const found = await this.changeRequest(artifactId, Number(cr[1]));
      if (found.status === 'merged') return (await this.options.store.getVersion(artifactId, found.mergedVersion!))!.commit;
      const ref = found.status === 'closed' ? `refs/kaboo-workspace/closed/${found.number}` : `refs/heads/${found.branch}`;
      return (await git(['rev-parse', ref], { cwd: repo })).trim();
    }
    if (revision === 'main' || /^[0-9a-f]{7,40}$/.test(revision)) {
      try {
        return (await git(['rev-parse', '--verify', `${revision === 'main' ? 'refs/heads/main' : revision}^{commit}`], { cwd: repo })).trim();
      } catch {
        throw new ArtifactError(`No revision ${revision}`, 'not-found');
      }
    }
    throw new ArtifactError(`${revision} isn't a revision: use main, v<number>, cr/<number> or a commit`, 'not-found');
  }

  /** The files at a revision, with their sizes, without checking them out. */
  async tree(artifactId: string, revision: string): Promise<Array<{ path: string; size: number }>> {
    const commit = await this.resolve(artifactId, revision);
    const listing = await git(['ls-tree', '-r', '-l', commit], { cwd: this.repoPath(artifactId) });
    return listing
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [meta, path] = line.split('\t');
        return { path, size: Number(meta.trim().split(/\s+/)[3]) || 0 };
      });
  }

  /** One file at a revision, or null when it isn't there. */
  async file(artifactId: string, revision: string, path: string): Promise<Buffer | null> {
    const commit = await this.resolve(artifactId, revision);
    try {
      return await gitBytes(['show', `${commit}:${path.replace(/^\/+/, '')}`], this.repoPath(artifactId));
    } catch {
      return null;
    }
  }

  /** What changed between two revisions: each file added (A), modified (M), deleted (D) or renamed (R). */
  async diff(artifactId: string, from: string, to: string): Promise<Array<{ path: string; status: string }>> {
    const [a, b] = [await this.resolve(artifactId, from), await this.resolve(artifactId, to)];
    const out = await git(['diff', '--name-status', '-M', a, b], { cwd: this.repoPath(artifactId) });
    return out
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const parts = line.split('\t');
        return { status: parts[0][0], path: parts[parts.length - 1] };
      });
  }

  async rename(artifactId: string, name: string): Promise<ArtifactRecord> {
    const artifact = await this.artifact(artifactId);
    const trimmed = name.trim().slice(0, 100);
    if (!trimmed) throw new ArtifactError('A name is required', 'empty');
    await this.options.store.renameArtifact(artifactId, trimmed);
    return { ...artifact, name: trimmed };
  }

  /**
   * Commits changes to an open change request from outside git (a person's edits in the product): each path gets its
   * new content, or is deleted when it is null. Runs like a push (its checks and preview) and returns the commit.
   */
  async commitFiles(artifactId: string, number: number, changes: Array<{ path: string; content: string | Buffer | null }>, message: string, author: string) {
    const commit = await this.serial(artifactId, async () => {
      const cr = await this.changeRequest(artifactId, number);
      if (cr.status !== 'open') throw new ArtifactError(`cr/${number} is ${cr.status}`, 'state');
      if (!changes.length) throw new ArtifactError('Nothing to save', 'empty');
      const refused = this.options.refusedExtensions ?? [];
      const repo = this.repoPath(artifactId);
      const dir = await this.scratch();
      try {
        await git(['clone', '-q', '--no-hardlinks', '--branch', cr.branch, repo, dir]);
        for (const change of changes) {
          const path = change.path.replace(/^\/+/, '');
          if (!path || path.split('/').includes('..') || path.startsWith('.git/') || path === '.git') throw new ArtifactError(`${change.path} isn't a file path in the repository`, 'state');
          if (refused.some(extension => path.toLowerCase().endsWith(`.${extension.toLowerCase()}`))) throw new ArtifactError(`${path} can't be in this repository`, 'state');
          if ((this.options.protectedPaths ?? []).includes(path)) throw new ArtifactError(`${path} is kept as it is`, 'state');
          const target = join(dir, path);
          if (change.content === null) await rm(target, { force: true });
          else {
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, change.content);
          }
        }
        await git(['add', '-A'], { cwd: dir });
        if (!(await git(['status', '--porcelain'], { cwd: dir })).trim()) throw new ArtifactError('Those changes are already saved', 'empty');
        await git(['commit', '-q', '-m', message.trim().slice(0, 200) || 'Edits'], { cwd: dir, env: authorEnv(author) });
        await git(['push', '-q', 'origin', `HEAD:refs/heads/${cr.branch}`], { cwd: dir });
        return (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    const pushed = await this.pushed(artifactId, (await this.changeRequest(artifactId, number)).branch);
    return { commit, checks: pushed?.checks ?? [] };
  }

  /** The live checks on a version without publishing it (what Publish will find), kept per commit. */
  async liveChecks(artifactId: string, versionNumber: number): Promise<CheckItem[]> {
    const artifact = await this.artifact(artifactId);
    const version = await this.options.store.getVersion(artifactId, versionNumber);
    if (!version) throw new ArtifactError(`${artifact.name} has no v${versionNumber}`, 'not-found');
    const dir = await this.checkout(artifactId, version.commit);
    try {
      return await this.runChecks('live', artifact, version.commit, dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async openChangeRequest(artifactId: string, title: string, openedBy: string): Promise<ChangeRequestRecord> {
    return this.serial(artifactId, async () => {
      const artifact = await this.artifact(artifactId);
      const open = await this.options.store.changeRequests(artifactId, 'open');
      if (open.length >= this.maxOpen) throw new ArtifactError(`${artifact.name} already has ${open.length} open change requests (the most is ${this.maxOpen}); merge or close one first`, 'cap');
      const number = await this.options.store.nextChangeRequestNumber(artifactId);
      const branch = `cr/${number}-${slug(title)}`;
      const repo = this.repoPath(artifactId);
      const base = (await git(['rev-parse', 'refs/heads/main'], { cwd: repo })).trim();
      await git(['update-ref', `refs/heads/${branch}`, base], { cwd: repo });
      const now = new Date();
      const cr: ChangeRequestRecord = { id: randomUUID(), artifactId, number, title: title.trim().slice(0, 200), branch, status: 'open', openedBy, baseCommit: base, createdAt: now, updatedAt: now };
      await this.options.store.createChangeRequest(cr);
      await this.writeOpenList(artifactId);
      return cr;
    });
  }

  async closeChangeRequest(artifactId: string, number: number): Promise<ChangeRequestRecord> {
    return this.serial(artifactId, async () => {
      const cr = await this.changeRequest(artifactId, number);
      if (cr.status !== 'open') throw new ArtifactError(`cr/${number} is ${cr.status}`, 'state');
      // Keep its work under a hidden ref so it can be reopened.
      const repo = this.repoPath(artifactId);
      await git(['update-ref', `refs/kaboo-workspace/closed/${number}`, `refs/heads/${cr.branch}`], { cwd: repo });
      await git(['update-ref', '-d', `refs/heads/${cr.branch}`], { cwd: repo });
      await this.options.store.updateChangeRequest(cr.id, { status: 'closed', updatedAt: new Date() });
      await this.writeOpenList(artifactId);
      return { ...cr, status: 'closed' };
    });
  }

  async reopenChangeRequest(artifactId: string, number: number): Promise<ChangeRequestRecord> {
    return this.serial(artifactId, async () => {
      const cr = await this.changeRequest(artifactId, number);
      if (cr.status !== 'closed') throw new ArtifactError(`cr/${number} is ${cr.status}`, 'state');
      const open = await this.options.store.changeRequests(artifactId, 'open');
      if (open.length >= this.maxOpen) throw new ArtifactError(`Too many open change requests (the most is ${this.maxOpen})`, 'cap');
      const repo = this.repoPath(artifactId);
      await git(['update-ref', `refs/heads/${cr.branch}`, `refs/kaboo-workspace/closed/${number}`], { cwd: repo });
      await this.options.store.updateChangeRequest(cr.id, { status: 'open', updatedAt: new Date() });
      await this.writeOpenList(artifactId);
      return { ...cr, status: 'open' };
    });
  }

  /**
   * A push landed on a change request (the git HTTP handler calls it): records it and says which commit it landed,
   * without checking anything, so the push can return at once. {@link Artifacts.checkPush} checks it.
   */
  async acceptPush(artifactId: string, branch: string): Promise<AcceptedPush | null> {
    const cr = (await this.options.store.changeRequests(artifactId, 'open')).find(item => item.branch === branch);
    if (!cr) return null;
    const commit = (await git(['rev-parse', `refs/heads/${branch}`], { cwd: this.repoPath(artifactId) })).trim();
    await this.options.store.updateChangeRequest(cr.id, { updatedAt: new Date() });
    return { artifactId, changeRequest: cr, commit };
  }

  /**
   * Runs a pushed commit's push checks and builds its preview. Failures never undo the push; they're recorded against
   * the commit, and checks already run for it aren't run again.
   */
  async checkPush(push: AcceptedPush): Promise<PushResult> {
    const artifact = await this.artifact(push.artifactId);
    const dir = await this.checkout(push.artifactId, push.commit);
    try {
      const checks = await this.runChecks('push', artifact, push.commit, dir);
      await this.options.hooks?.buildPreview?.({ artifact, changeRequest: push.changeRequest, commit: push.commit, dir }).catch(() => undefined);
      return { ...push, checks };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** {@link Artifacts.acceptPush} then {@link Artifacts.checkPush}, for edits saved in the product, which wait for both. */
  async pushed(artifactId: string, branch: string): Promise<PushResult | null> {
    const push = await this.acceptPush(artifactId, branch);
    return push ? this.checkPush(push) : null;
  }

  /**
   * The merge queue, one merge at a time per artifact: combine the change request with the latest main, run the
   * merge checks on the result, and land it as one squashed commit (the next version). A conflict or a blocking
   * failure leaves main where it was and says why.
   */
  async merge(artifactId: string, number: number, mergedBy: string): Promise<MergeOutcome> {
    const outcome = await this.mergeQueued(artifactId, number, mergedBy);
    if (!outcome.merged) return outcome;
    // Auto-publish (off unless the owner turns it on): a new version of what's live goes live when every live check
    // passes; a failure leaves it ready to publish by hand, never published past a failed check.
    const artifact = await this.artifact(artifactId);
    const live = await this.options.store.getLive(artifact.owner);
    if (!(await this.options.store.getSettings(artifact.owner)).autoPublish || live?.artifactId !== artifactId) return outcome;
    try {
      const { items } = await this.setLive(artifactId, outcome.version.number, `${mergedBy} (auto-publish)`);
      return { ...outcome, published: { live: true, items } };
    } catch (error) {
      return { ...outcome, published: { live: false, items: error instanceof ArtifactError && Array.isArray(error.details) ? (error.details as CheckItem[]) : [] } };
    }
  }

  getSettings(owner: string) {
    return this.options.store.getSettings(owner);
  }

  setSettings(owner: string, settings: { autoPublish: boolean }) {
    return this.options.store.setSettings(owner, settings);
  }

  private async mergeQueued(artifactId: string, number: number, mergedBy: string): Promise<MergeOutcome> {
    return this.serial(artifactId, async () => {
      const artifact = await this.artifact(artifactId);
      const cr = await this.changeRequest(artifactId, number);
      if (cr.status !== 'open') throw new ArtifactError(`cr/${number} is ${cr.status}`, 'state');
      const repo = this.repoPath(artifactId);
      const dir = await this.scratch();
      try {
        await git(['clone', '-q', '--no-hardlinks', repo, dir]);
        await git(['checkout', '-q', 'main'], { cwd: dir });
        try {
          await git(['merge', '--squash', `origin/${cr.branch}`], { cwd: dir });
        } catch {
          const files = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir })).split('\n').filter(Boolean);
          return { merged: false, reason: 'conflict', files };
        }
        if (!(await git(['status', '--porcelain'], { cwd: dir })).trim()) return { merged: false, reason: 'empty' };
        await git(['commit', '-q', '-m', `${cr.title} (cr/${cr.number})`], { cwd: dir, env: authorEnv(mergedBy) });
        const commit = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
        const items = await this.runChecks('merge', artifact, commit, dir);
        const blocking = items.filter(item => item.blocks && item.status === 'failed');
        if (blocking.length) return { merged: false, reason: 'checks', items };
        await git(['push', '-q', 'origin', 'HEAD:refs/heads/main'], { cwd: dir, env: SERVICE_ENV });
        const number_ = ((await this.options.store.versions(artifactId))[0]?.number ?? 0) + 1;
        const version: VersionRecord = { artifactId, number: number_, commit, title: cr.title, changeRequest: cr.number, author: mergedBy, createdAt: new Date() };
        await this.options.store.createVersion(version);
        await git(['push', '-q', 'origin', `:refs/heads/${cr.branch}`], { cwd: dir, env: SERVICE_ENV });
        await this.options.store.updateChangeRequest(cr.id, { status: 'merged', mergedVersion: number_, updatedAt: new Date() });
        await this.writeOpenList(artifactId);
        await this.options.hooks?.onMainMoved?.({ artifact, version, overlaps: await this.overlaps(artifactId, version) }).catch(() => undefined);
        return { merged: true, version, published: null };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  /** Open change requests whose changed files overlap what the latest version changed. */
  async overlaps(artifactId: string, version: VersionRecord): Promise<Array<{ changeRequest: ChangeRequestRecord; files: string[] }>> {
    const repo = this.repoPath(artifactId);
    const changedOnMain = new Set((await git(['diff', '--name-only', `${version.commit}^`, version.commit], { cwd: repo })).split('\n').filter(Boolean));
    const out: Array<{ changeRequest: ChangeRequestRecord; files: string[] }> = [];
    for (const cr of await this.options.store.changeRequests(artifactId, 'open')) {
      const base = (await git(['merge-base', `refs/heads/${cr.branch}`, `${version.commit}^`], { cwd: repo })).trim();
      const files = (await git(['diff', '--name-only', base, `refs/heads/${cr.branch}`], { cwd: repo })).split('\n').filter(file => file && changedOnMain.has(file));
      if (files.length) out.push({ changeRequest: cr, files });
    }
    return out;
  }

  /**
   * Puts a version live for its owner, past the live checks: a blocking failure stops it, unless every such failure
   * may be overridden and the caller overrides it (recorded on the live pointer). Rolling back is setting an older
   * version; switching artifacts is setting another artifact's version.
   */
  async setLive(artifactId: string, versionNumber: number, setBy: string, options: { override?: boolean } = {}): Promise<{ live: LiveRecord; items: CheckItem[] }> {
    const artifact = await this.artifact(artifactId);
    const version = await this.options.store.getVersion(artifactId, versionNumber);
    if (!version) throw new ArtifactError(`${artifact.name} has no v${versionNumber}`, 'not-found');
    const dir = await this.checkout(artifactId, version.commit);
    try {
      const items = await this.runChecks('live', artifact, version.commit, dir);
      const blocking = items.filter(item => item.blocks && item.status === 'failed');
      const hard = blocking.filter(item => !item.overridable);
      if (hard.length || (blocking.length && !options.override)) {
        throw new ArtifactError(`v${versionNumber} can't go live: ${blocking.map(item => item.name).join(', ')} failed`, 'checks', items);
      }
      await this.options.hooks?.deploy?.({ artifact, version, dir });
      const live: LiveRecord = { owner: artifact.owner, artifactId, version: versionNumber, commit: version.commit, setBy, overrides: blocking.map(item => item.name), setAt: new Date() };
      await this.options.store.setLive(live);
      return { live, items };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  getLive(owner: string): Promise<LiveRecord | null> {
    return this.options.store.getLive(owner);
  }

  versions(artifactId: string): Promise<VersionRecord[]> {
    return this.options.store.versions(artifactId);
  }

  changeRequests(artifactId: string, status?: ChangeRequestRecord['status']): Promise<ChangeRequestRecord[]> {
    return this.options.store.changeRequests(artifactId, status);
  }

  /** Check results kept for a commit and tier, if they ran. */
  checks(artifactId: string, commit: string, tier: CheckTier): Promise<CheckRecord | null> {
    return this.options.store.getCheck(artifactId, commit, tier);
  }

  private async runChecks(tier: CheckTier, artifact: ArtifactRecord, commit: string, dir: string): Promise<CheckItem[]> {
    const kept = await this.options.store.getCheck(artifact.id, commit, tier);
    if (kept && !kept.items.some(item => item.status === 'couldnt')) return kept.items;
    if (!this.options.hooks?.checks) return [];
    let items: CheckItem[];
    try {
      // The tree hash names the files' exact content: a product can reuse a result for identical files (a merge whose
      // result is the change request's last push).
      const tree = (await git(['rev-parse', `${commit}^{tree}`], { cwd: this.repoPath(artifact.id) }).catch(() => git(['rev-parse', `${commit}^{tree}`], { cwd: dir }))).trim();
      items = await this.options.hooks.checks(tier, { artifact, commit, dir, tree });
    } catch (error) {
      // A checker that couldn't run isn't a failure: say so, and let the next attempt run it again.
      items = [{ name: `${tier} checks`, status: 'couldnt', message: (error as Error).message, blocks: false }];
    }
    await this.options.store.putCheck({ artifactId: artifact.id, commit, tier, items, createdAt: new Date() });
    return items;
  }

  private async artifact(id: string): Promise<ArtifactRecord> {
    const artifact = await this.options.store.getArtifact(id);
    if (!artifact) throw new ArtifactError(`No artifact ${id}`, 'not-found');
    return artifact;
  }

  private async changeRequest(artifactId: string, number: number): Promise<ChangeRequestRecord> {
    const cr = await this.options.store.getChangeRequest(artifactId, number);
    if (!cr) throw new ArtifactError(`No cr/${number}`, 'not-found');
    return cr;
  }

  private async writeOpenList(artifactId: string): Promise<void> {
    const open = await this.options.store.changeRequests(artifactId, 'open');
    await writeFile(join(this.repoPath(artifactId), 'kaboo-workspace-open'), open.map(cr => cr.branch).join('\n') + (open.length ? '\n' : ''));
  }

  private async checkout(artifactId: string, revision: string): Promise<string> {
    const dir = await this.scratch();
    // Its own index, outside the files: checkouts run at the same time (a preview, a publish) must not share the
    // repository's index and its lock.
    const index = `${dir}.index`;
    try {
      await git(['--git-dir', this.repoPath(artifactId), `--work-tree=${dir}`, 'checkout', '-f', revision, '--', '.'], { env: { GIT_INDEX_FILE: index } });
    } finally {
      await rm(index, { force: true });
    }
    return dir;
  }

  private scratch(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'kaboo-workspace-'));
  }

  /** One operation at a time per artifact (the merge queue). Across several server processes, add a database lock. */
  private serial<T>(artifactId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queue.get(artifactId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.queue.set(artifactId, next.catch(() => undefined));
    return next;
  }
}

function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'change'
  );
}

function authorEnv(author: string): Record<string, string> {
  return { GIT_AUTHOR_NAME: author.slice(0, 100), GIT_AUTHOR_EMAIL: `${author.replace(/[^\w.+-]/g, '_').slice(0, 60)}@kaboo-workspace.invalid` };
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if ((await stat(path)).isFile()) out.push(path);
  }
  return out;
}
