import { ArtifactError, type Artifacts } from './service';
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

  extend type Query {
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
    "Copy an artifact's latest version into a new artifact."
    duplicateArtifact("The artifact to copy." artifactId: ID!, "The new artifact's name." name: String!): Artifact!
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
  const version = (item: VersionRecord) => ({ ...item, createdAt: date(item.createdAt) });
  const cr = (item: ChangeRequestRecord) => ({ ...item, createdAt: date(item.createdAt), updatedAt: date(item.updatedAt) });
  const artifact = (item: ArtifactRecord) => ({
    ...item,
    gitUrl: options.gitUrl(item.id),
    versions: async () => (await artifacts.versions(item.id)).map(version),
    changeRequests: async ({ status }: { status?: string | null }) => {
      const list = await artifacts.changeRequests(item.id, (status ?? undefined) as ChangeRequestRecord['status'] | undefined);
      return list.sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.number - a.number).map(cr);
    },
  });
  const check = (item: { name: string; status: string; message?: string; blocks: boolean; overridable?: boolean }) => ({ ...item, overridable: Boolean(item.overridable) });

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
        if (outcome.merged) return { merged: true, version: version(outcome.version), reason: null, conflicts: [], checks: [] };
        return { merged: false, version: null, reason: outcome.reason, conflicts: outcome.reason === 'conflict' ? outcome.files : [], checks: outcome.reason === 'checks' ? outcome.items.map(check) : [] };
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
      duplicateArtifact: async (_: unknown, args: { artifactId: string; name: string }, context: Context) => {
        await allow('change', context);
        await mine(args.artifactId, context);
        return artifact(await artifacts.duplicate(args.artifactId, args.name, options.userOf(context)));
      },
    },
  };
}
