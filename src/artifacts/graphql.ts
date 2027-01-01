import { previewScreen, type PreviewScreen } from './screens';
import { ArtifactError, type Artifacts, type CheckTier } from './service';
import type { ArtifactRecord, ArtifactStore, ChangeRequestRecord, VersionRecord } from './store';

/**
 * Artifacts as GraphQL, to mount in a product's schema, so its generated tool gets commands for change requests,
 * merging and going live. Framework-agnostic: SDL plus a plain resolver map. The product says whose artifacts the
 * caller works on, who they are, and whether they may do each step; the service enforces the rest.
 */
export const ARTIFACTS_SDL = /* GraphQL */ `
  "Something versioned in git that people and agents change through change requests (EndofSzn: a storefront design)."
  type Artifact {
    id: ID!
    name: String!
    "The artifact this one was duplicated from."
    parentId: ID
    "Versions, newest first."
    versions: [ArtifactVersion!]!
    "Change requests, open ones first."
    changeRequests("Only those with this status: open, merged or closed; all when left out." status: String): [ChangeRequest!]!
    "The repository address for git clone (with the command token as the password)."
    gitUrl: String!
    "The files at a revision (main, v<number>, cr/<number> or a commit), with their sizes in bytes."
    files("main, v<number>, cr/<number> or a commit; main when left out." revision: String = "main"): [ArtifactFile!]!
    "One file's text at a revision; null when it isn't there or isn't text."
    file("main, v<number>, cr/<number> or a commit." revision: String = "main", "The file's path in the repository." path: String!): String
    "What changed between two revisions."
    diff("The older revision." from: String!, "The newer revision." to: String!): [FileChange!]!
  }

  "A file in an artifact's repository."
  type ArtifactFile {
    path: String!
    "Its size in bytes."
    size: Int!
  }

  "A file that changed between two revisions."
  type FileChange {
    path: String!
    "A (added), M (modified), D (deleted) or R (renamed)."
    status: String!
  }

  "A file to save: its new text, or null to delete it."
  input ArtifactFileInput {
    "The file's path in the repository."
    path: String!
    "Its new content; null deletes the file."
    content: String
  }

  "A version: one merged change request on the artifact's main."
  type ArtifactVersion {
    number: Int!
    commit: String!
    title: String!
    "The change request it came from; none for the first version."
    changeRequest: Int
    author: String!
    createdAt: String!
    "Check results kept for this version at a tier (merge or live); empty when they haven't run."
    checks("merge or live." tier: String!): [CheckResult!]!
    "Where this version can be previewed; null before a preview is built."
    previewUrl: String
  }

  "A piece of work on its own branch, merged into main as one version."
  type ChangeRequest {
    number: Int!
    title: String!
    "The git branch to push to: cr/<number>-<title>."
    branch: String!
    "open, merged or closed."
    status: String!
    openedBy: String!
    "The version it became, once merged."
    mergedVersion: Int
    createdAt: String!
    updatedAt: String!
    "The latest commit on its branch."
    head: String!
    "The push checks on its latest commit; empty when they haven't run."
    checks: [CheckResult!]!
    "Where its latest push can be previewed; null before a preview is built."
    previewUrl: String
  }

  "One check's result."
  type CheckResult {
    name: String!
    "passed, failed or couldnt (the checker didn't run; try again)."
    status: String!
    message: String
    "A failure stops this step."
    blocks: Boolean!
    "A failure may be published past by someone allowed to."
    overridable: Boolean!
  }

  "What a merge did: a new version, or why main didn't move."
  type MergeResult {
    merged: Boolean!
    version: ArtifactVersion
    "With auto-publish on, whether the new version went live; false when its live checks failed (they're in publishChecks)."
    published: Boolean!
    "The live checks auto-publish ran on the new version; empty when it didn't run."
    publishChecks: [CheckResult!]!
    "conflict, checks or empty when it didn't merge."
    reason: String
    "Files that conflict with main."
    conflicts: [String!]!
    checks: [CheckResult!]!
  }

  "Which version is live for the owner."
  type LiveVersion {
    artifact: Artifact!
    version: Int!
    commit: String!
    setBy: String!
    "Failed checks it was published past."
    overrides: [String!]!
    setAt: String!
  }

  "A picture of a page of a preview."
  type PreviewScreenshot {
    "The revision it shows."
    revision: String!
    path: String!
    "The kind of screen: phone, tablet, laptop, desktop or wide."
    device: String!
    "The screen's width in CSS pixels."
    width: Int!
    "The screen's height in CSS pixels."
    height: Int!
    "The picture (a data: URL, or a link); eos saves it to a file."
    url: String!
  }

  "The owner's design settings."
  type ArtifactSettings {
    "Merged versions of the live artifact go live by themselves when every live check passes. Off unless turned on."
    autoPublish: Boolean!
  }

  extend type Query {
    "The owner's design settings."
    artifactSettings: ArtifactSettings!
    """
    A picture of one page of a revision's preview on a screen (the preview is built first if needed): a phone
    (390×844), tablet (834×1194), laptop (1280×800), desktop (1366×900) or wide screen (1920×1080), or any size with
    width and height. Phones and tablets render as touch devices with a mobile browser.
    """
    previewScreenshot(
      "The artifact's id."
      artifactId: ID!
      "main, v<number>, cr/<number> or a commit."
      revision: String = "main"
      "The page's path."
      path: String = "/"
      "The kind of screen: phone, tablet, laptop, desktop or wide."
      device: String = "desktop"
      "The screen's width in CSS pixels, 320 to 2560, instead of the device's (a 360-wide phone: device phone, width 360)."
      width: Int
      "The screen's height in CSS pixels, 480 to 4000, instead of the device's."
      height: Int
      "The whole page, top to bottom, instead of one screen."
      fullPage: Boolean = false
      "Only the element this CSS selector matches first (such as footer or [data-block=reviews])."
      selector: String
      "The screen after scrolling down this many pixels; 0 when left out."
      scrollY: Int = 0
    ): PreviewScreenshot
    "The caller's artifacts."
    artifacts: [Artifact!]!
    "One artifact by id; null when it isn't the caller's."
    artifact("The artifact's id." id: ID!): Artifact
    "What is live now; null before anything was published."
    liveVersion: LiveVersion
  }

  extend type Mutation {
    "Open a change request on an artifact: a new branch from its latest version to push work to."
    openChangeRequest("The artifact's id." artifactId: ID!, "What the change is, in a few words." title: String!): ChangeRequest!
    "Merge a change request: combined with the latest main, checked, and landed as the next version. Nothing goes live."
    mergeChangeRequest("The artifact's id." artifactId: ID!, "The change request's number." number: Int!): MergeResult!
    "Close a change request without merging; its work is kept and it can be reopened."
    closeChangeRequest("The artifact's id." artifactId: ID!, "The change request's number." number: Int!): ChangeRequest!
    "Reopen a closed change request."
    reopenChangeRequest("The artifact's id." artifactId: ID!, "The change request's number." number: Int!): ChangeRequest!
    "Put a version live (past the live checks). An older version is a rollback; another artifact's version switches."
    setLiveVersion("The artifact's id." artifactId: ID!, "The version number." version: Int!, "Publish past failed checks that allow it; false when left out." override: Boolean = false): LiveVersion!
    "Start a new artifact from the product's starter files, as its v1."
    createArtifact("The new artifact's name." name: String!): Artifact!
    "Copy an artifact's latest version into a new artifact."
    duplicateArtifact("The artifact to copy." artifactId: ID!, "The new artifact's name." name: String!): Artifact!
    "Change the owner's design settings."
    updateArtifactSettings("Publish merged versions of the live artifact by themselves when their live checks pass." autoPublish: Boolean!): ArtifactSettings!
    "Rename an artifact."
    renameArtifact("The artifact's id." artifactId: ID!, "Its new name." name: String!): Artifact!
    "Save files to a change request (a person's edits): one commit, checked like a push. Without a change request number, opens a new one titled with the message."
    saveArtifactFiles("The artifact's id." artifactId: ID!, "The open change request to save to; a new one when left out." changeRequest: Int, "What the edit is, in a few words." message: String!, "The files to save or delete." files: [ArtifactFileInput!]!): ChangeRequest!
    "Run the live checks on a version without publishing it: what publishing it would find."
    checkArtifactVersion("The artifact's id." artifactId: ID!, "The version number." version: Int!): [CheckResult!]!
  }
`;

export type ArtifactAction = 'read' | 'change' | 'merge' | 'publish' | 'override';

export interface ArtifactsResolverOptions<Context> {
  artifacts: Artifacts;
  store: ArtifactStore;
  /** Whose artifacts the caller works on (EndofSzn: the active store). */
  ownerOf(context: Context): string;
  /** A name for the caller, for authors and logs. */
  userOf(context: Context): string;
  /** Whether the caller may do this; throw or return false to refuse. */
  can?(action: ArtifactAction, context: Context): boolean | Promise<boolean>;
  /** The public git address of an artifact's repository. */
  gitUrl(artifactId: string): string;
  /** The files a new artifact starts with (EndofSzn: the storefront template). Without it, createArtifact refuses. */
  starterFiles?(context: Context): Promise<Record<string, string | Buffer>>;
  /** A picture of a page of a commit's preview on a screen (the product builds the preview if needed); null when it can't. */
  screenshot?(artifact: ArtifactRecord, commit: string, path: string, screen: PreviewScreen, frame?: { fullPage?: boolean; selector?: string; scrollY?: number }): Promise<string | null>;
  /** Where a commit's preview is, once built (the product's buildPreview hook made it); null otherwise. */
  previewUrl?(artifact: ArtifactRecord, commit: string): string | null | Promise<string | null>;
}

export function artifactsResolvers<Context>(options: ArtifactsResolverOptions<Context>) {
  const { artifacts, store } = options;
  const allow = async (action: ArtifactAction, context: Context) => {
    if (options.can && !(await options.can(action, context))) throw new ArtifactError(`You may not ${action === 'override' ? 'publish past failed checks' : action} here`, 'state');
  };
  const mine = async (id: string, context: Context): Promise<ArtifactRecord> => {
    const artifact = await store.getArtifact(id);
    if (!artifact || artifact.owner !== options.ownerOf(context)) throw new ArtifactError(`No artifact ${id}`, 'not-found');
    return artifact;
  };
  const date = (value: Date) => value.toISOString();
  const check = (item: { name: string; status: string; message?: string; blocks: boolean; overridable?: boolean }) => ({ ...item, overridable: Boolean(item.overridable) });
  const version = (item: VersionRecord) => ({
    ...item,
    createdAt: date(item.createdAt),
    checks: async ({ tier }: { tier: string }) => ((await artifacts.checks(item.artifactId, item.commit, tier as CheckTier))?.items ?? []).map(check),
    previewUrl: async () => {
      if (!options.previewUrl) return null;
      const found = await store.getArtifact(item.artifactId);
      return found ? options.previewUrl(found, item.commit) : null;
    },
  });
  const cr = (item: ChangeRequestRecord) => {
    const head = () => artifacts.resolve(item.artifactId, `cr/${item.number}`);
    return {
      ...item,
      createdAt: date(item.createdAt),
      updatedAt: date(item.updatedAt),
      head,
      checks: async () => ((await artifacts.checks(item.artifactId, await head(), 'push'))?.items ?? []).map(check),
      previewUrl: async () => {
        if (!options.previewUrl) return null;
        const found = await store.getArtifact(item.artifactId);
        return found ? options.previewUrl(found, await head()) : null;
      },
    };
  };
  const artifact = (item: ArtifactRecord) => ({
    ...item,
    gitUrl: options.gitUrl(item.id),
    files: ({ revision }: { revision?: string | null }) => artifacts.tree(item.id, revision ?? 'main'),
    file: async ({ revision, path }: { revision?: string | null; path: string }) => {
      const bytes = await artifacts.file(item.id, revision ?? 'main', path);
      return bytes && !bytes.subarray(0, 8000).includes(0) ? bytes.toString('utf8') : null;
    },
    diff: ({ from, to }: { from: string; to: string }) => artifacts.diff(item.id, from, to),
    versions: async () => (await artifacts.versions(item.id)).map(version),
    changeRequests: async ({ status }: { status?: string | null }) => {
      const list = await artifacts.changeRequests(item.id, (status ?? undefined) as ChangeRequestRecord['status'] | undefined);
      return list.sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.number - a.number).map(cr);
    },
  });

  return {
    Query: {
      artifacts: async (_: unknown, __: unknown, context: Context) => {
        await allow('read', context);
        return (await store.artifacts(options.ownerOf(context))).map(artifact);
      },
      artifact: async (_: unknown, args: { id: string }, context: Context) => {
        await allow('read', context);
        const found = await store.getArtifact(args.id);
        return found && found.owner === options.ownerOf(context) ? artifact(found) : null;
      },
      previewScreenshot: async (
        _: unknown,
        args: { artifactId: string; revision?: string | null; path?: string | null; device?: string | null; width?: number | null; height?: number | null; fullPage?: boolean | null; selector?: string | null; scrollY?: number | null },
        context: Context,
      ) => {
        await allow('read', context);
        const found = await mine(args.artifactId, context);
        if (!options.screenshot) throw new ArtifactError('Previews have no pictures here', 'state');
        const revision = args.revision ?? 'main';
        const screen = previewScreen(args.device, args.width, args.height);
        const path = `/${(args.path ?? '/').replace(/^\/+/, '')}`;
        const frame = { fullPage: Boolean(args.fullPage), ...(args.selector ? { selector: args.selector } : {}), scrollY: Math.max(0, args.scrollY ?? 0) };
        const url = await options.screenshot(found, await artifacts.resolve(found.id, revision), path, screen, frame);
        return url ? { revision, path, ...screen, url } : null;
      },
      artifactSettings: async (_: unknown, __: unknown, context: Context) => {
        await allow('read', context);
        return artifacts.getSettings(options.ownerOf(context));
      },
      liveVersion: async (_: unknown, __: unknown, context: Context) => {
        await allow('read', context);
        const live = await artifacts.getLive(options.ownerOf(context));
        if (!live) return null;
        const found = await store.getArtifact(live.artifactId);
        return found ? { ...live, artifact: artifact(found), setAt: date(live.setAt) } : null;
      },
    },
    Mutation: {
      openChangeRequest: async (_: unknown, args: { artifactId: string; title: string }, context: Context) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        return cr(await artifacts.openChangeRequest(args.artifactId, args.title, options.userOf(context)));
      },
      mergeChangeRequest: async (_: unknown, args: { artifactId: string; number: number }, context: Context) => {
        await allow('merge', context);
        await mine(args.artifactId, context);
        const outcome = await artifacts.merge(args.artifactId, args.number, options.userOf(context));
        if (outcome.merged) return { merged: true, version: version(outcome.version), reason: null, conflicts: [], checks: [], published: Boolean(outcome.published?.live), publishChecks: (outcome.published?.items ?? []).map(check) };
        return { merged: false, published: false, publishChecks: [], version: null, reason: outcome.reason, conflicts: outcome.reason === 'conflict' ? outcome.files : [], checks: outcome.reason === 'checks' ? outcome.items.map(check) : [] };
      },
      closeChangeRequest: async (_: unknown, args: { artifactId: string; number: number }, context: Context) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        return cr(await artifacts.closeChangeRequest(args.artifactId, args.number));
      },
      reopenChangeRequest: async (_: unknown, args: { artifactId: string; number: number }, context: Context) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        return cr(await artifacts.reopenChangeRequest(args.artifactId, args.number));
      },
      setLiveVersion: async (_: unknown, args: { artifactId: string; version: number; override?: boolean | null }, context: Context) => {
        await allow('publish', context);
        if (args.override) await allow('override', context);
        const found = await mine(args.artifactId, context);
        const { live } = await artifacts.setLive(args.artifactId, args.version, options.userOf(context), { override: Boolean(args.override) });
        return { ...live, artifact: artifact(found), setAt: date(live.setAt) };
      },
      createArtifact: async (_: unknown, args: { name: string }, context: Context) => {
        await allow('change', context);
        if (!options.starterFiles) throw new ArtifactError('New artifacts come only from duplicating here', 'state');
        const name = args.name.trim().slice(0, 100);
        if (!name) throw new ArtifactError('A name is required', 'empty');
        return artifact(await artifacts.create(options.ownerOf(context), name, await options.starterFiles(context), options.userOf(context)));
      },
      updateArtifactSettings: async (_: unknown, args: { autoPublish: boolean }, context: Context) => {
        await allow('publish', context);
        await artifacts.setSettings(options.ownerOf(context), { autoPublish: args.autoPublish });
        return artifacts.getSettings(options.ownerOf(context));
      },
      renameArtifact: async (_: unknown, args: { artifactId: string; name: string }, context: Context) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        return artifact(await artifacts.rename(args.artifactId, args.name));
      },
      saveArtifactFiles: async (
        _: unknown,
        args: { artifactId: string; changeRequest?: number | null; message: string; files: Array<{ path: string; content?: string | null }> },
        context: Context,
      ) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        const user = options.userOf(context);
        const number = args.changeRequest ?? (await artifacts.openChangeRequest(args.artifactId, args.message, user)).number;
        await artifacts.commitFiles(args.artifactId, number, args.files.map(file => ({ path: file.path, content: file.content ?? null })), args.message, user);
        return cr((await store.getChangeRequest(args.artifactId, number))!);
      },
      checkArtifactVersion: async (_: unknown, args: { artifactId: string; version: number }, context: Context) => {
        await allow('read', context);
        await mine(args.artifactId, context);
        return (await artifacts.liveChecks(args.artifactId, args.version)).map(check);
      },
      duplicateArtifact: async (_: unknown, args: { artifactId: string; name: string }, context: Context) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        return artifact(await artifacts.duplicate(args.artifactId, args.name, options.userOf(context)));
      },
    },
  };
}
