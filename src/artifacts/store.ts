/** The records behind versioned artifacts, and their store: in memory, or SQL over the product's database. */

export interface ArtifactRecord {
  id: string;
  /** Whose artifact it is in the product (EndofSzn: the store). One live artifact per owner. */
  owner: string;
  name: string;
  /** The artifact this one was duplicated from. */
  parentId?: string;
  createdAt: Date;
}

export type ChangeRequestStatus = 'open' | 'merged' | 'closed';

export interface ChangeRequestRecord {
  id: string;
  artifactId: string;
  /** Numbered per artifact: cr/1, cr/2… */
  number: number;
  title: string;
  /** `cr/<number>-<short-title>`. */
  branch: string;
  status: ChangeRequestStatus;
  openedBy: string;
  /** The main commit it started from. */
  baseCommit: string;
  createdAt: Date;
  updatedAt: Date;
  mergedVersion?: number;
}

export interface VersionRecord {
  artifactId: string;
  /** v1, v2… per artifact. */
  number: number;
  commit: string;
  title: string;
  changeRequest?: number;
  author: string;
  createdAt: Date;
}

export interface LiveRecord {
  owner: string;
  artifactId: string;
  version: number;
  commit: string;
  setBy: string;
  /** Check results someone chose to publish past. */
  overrides: string[];
  setAt: Date;
}

export interface ArtifactSettings {
  autoPublish: boolean;
}

export type CheckStatus = 'passed' | 'failed' | 'couldnt';

export interface CheckItem {
  name: string;
  status: CheckStatus;
  message?: string;
  /** A failure stops this tier's step (merging, going live). */
  blocks: boolean;
  /** Someone with the right may go past this failure ("Publish anyway"). */
  overridable?: boolean;
}

export interface CheckRecord {
  artifactId: string;
  commit: string;
  tier: string;
  items: CheckItem[];
  createdAt: Date;
}

export interface ArtifactStore {
  createArtifact(record: ArtifactRecord): Promise<void>;
  getArtifact(id: string): Promise<ArtifactRecord | null>;
  artifacts(owner: string): Promise<ArtifactRecord[]>;
  renameArtifact(id: string, name: string): Promise<void>;

  createChangeRequest(record: ChangeRequestRecord): Promise<void>;
  updateChangeRequest(id: string, patch: Partial<ChangeRequestRecord>): Promise<void>;
  getChangeRequest(artifactId: string, number: number): Promise<ChangeRequestRecord | null>;
  changeRequests(artifactId: string, status?: ChangeRequestStatus): Promise<ChangeRequestRecord[]>;
  nextChangeRequestNumber(artifactId: string): Promise<number>;

  createVersion(record: VersionRecord): Promise<void>;
  versions(artifactId: string): Promise<VersionRecord[]>;
  getVersion(artifactId: string, number: number): Promise<VersionRecord | null>;

  setLive(record: LiveRecord): Promise<void>;
  getLive(owner: string): Promise<LiveRecord | null>;

  /** The owner's settings: whether merged versions of the live artifact go live by themselves when their checks pass. */
  getSettings(owner: string): Promise<ArtifactSettings>;
  setSettings(owner: string, settings: ArtifactSettings): Promise<void>;

  putCheck(record: CheckRecord): Promise<void>;
  getCheck(artifactId: string, commit: string, tier: string): Promise<CheckRecord | null>;
}

export class MemoryArtifactStore implements ArtifactStore {
  private readonly artifactsById = new Map<string, ArtifactRecord>();
  private readonly crs = new Map<string, ChangeRequestRecord>();
  private readonly versionList: VersionRecord[] = [];
  private readonly live = new Map<string, LiveRecord>();
  private readonly checks = new Map<string, CheckRecord>();
  private readonly settings = new Map<string, ArtifactSettings>();

  async createArtifact(record: ArtifactRecord) {
    this.artifactsById.set(record.id, { ...record });
  }
  async getArtifact(id: string) {
    return this.artifactsById.get(id) ?? null;
  }
  async artifacts(owner: string) {
    return [...this.artifactsById.values()].filter(item => item.owner === owner);
  }
  async renameArtifact(id: string, name: string) {
    const artifact = this.artifactsById.get(id);
    if (artifact) this.artifactsById.set(id, { ...artifact, name });
  }
  async createChangeRequest(record: ChangeRequestRecord) {
    this.crs.set(record.id, { ...record });
  }
  async updateChangeRequest(id: string, patch: Partial<ChangeRequestRecord>) {
    const cr = this.crs.get(id);
    if (cr) this.crs.set(id, { ...cr, ...patch });
  }
  async getChangeRequest(artifactId: string, number: number) {
    return [...this.crs.values()].find(item => item.artifactId === artifactId && item.number === number) ?? null;
  }
  async changeRequests(artifactId: string, status?: ChangeRequestStatus) {
    return [...this.crs.values()].filter(item => item.artifactId === artifactId && (!status || item.status === status)).sort((a, b) => a.number - b.number);
  }
  async nextChangeRequestNumber(artifactId: string) {
    return Math.max(0, ...[...this.crs.values()].filter(item => item.artifactId === artifactId).map(item => item.number)) + 1;
  }
  async createVersion(record: VersionRecord) {
    this.versionList.push({ ...record });
  }
  async versions(artifactId: string) {
    return this.versionList.filter(item => item.artifactId === artifactId).sort((a, b) => b.number - a.number);
  }
  async getVersion(artifactId: string, number: number) {
    return this.versionList.find(item => item.artifactId === artifactId && item.number === number) ?? null;
  }
  async setLive(record: LiveRecord) {
    this.live.set(record.owner, { ...record });
  }
  async getLive(owner: string) {
    return this.live.get(owner) ?? null;
  }
  async getSettings(owner: string) {
    return this.settings.get(owner) ?? { autoPublish: false };
  }
  async setSettings(owner: string, settings: ArtifactSettings) {
    this.settings.set(owner, { ...settings });
  }
  async putCheck(record: CheckRecord) {
    this.checks.set(`${record.artifactId}:${record.commit}:${record.tier}`, { ...record });
  }
  async getCheck(artifactId: string, commit: string, tier: string) {
    return this.checks.get(`${artifactId}:${commit}:${tier}`) ?? null;
  }
}
