/**
 * Versioned artifacts on plain git: change requests, a merge queue that checks the combined result, squash merges as
 * numbered versions, a live pointer per owner, and git over HTTP for computers behind the product's sign-in.
 */
export { VERSION } from '../version';
export { Artifacts, ArtifactError, type AcceptedPush, type ArtifactHooks, type ArtifactsOptions, type CheckTier, type MergeOutcome, type PushResult } from './service';
export { describeChecks, gitHandler, type GitHandlerOptions, type Pusher } from './http';
export { MemoryArtifactStore, type ArtifactRecord, type ArtifactSettings, type ArtifactStore, type ChangeRequestRecord, type ChangeRequestStatus, type CheckItem, type CheckRecord, type CheckStatus, type LiveRecord, type VersionRecord } from './store';
export { POST_RECEIVE, PRE_RECEIVE } from './git';
export { ARTIFACTS_MIGRATION, SqlArtifactStore } from './sql-store';
export { ARTIFACTS_SDL, artifactsResolvers, type ArtifactAction, type ArtifactsResolverOptions } from './graphql';
export { previewScreen, SCREENS, type PreviewScreen, type ScreenDevice } from './screens';
