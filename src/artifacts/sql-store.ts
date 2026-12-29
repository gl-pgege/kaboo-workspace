import type { Query } from '../core/sql-store';
import type { ArtifactRecord, ArtifactSettings, ArtifactStore, ChangeRequestRecord, ChangeRequestStatus, CheckRecord, LiveRecord, VersionRecord } from './store';

/**
 * The artifact store over a Postgres-speaking database (the same query function as the workspace's SqlStore). Run
 * `ARTIFACTS_MIGRATION` once (idempotent). Tables are prefixed `kw_` beside the product's own.
 */
export const ARTIFACTS_MIGRATION = `
create table if not exists kw_artifact (
  id text primary key,
  owner text not null,
  name text not null,
  parent_id text,
  created_at timestamptz not null
);
create index if not exists kw_artifact_owner on kw_artifact (owner);
create table if not exists kw_change_request (
  id text primary key,
  artifact_id text not null references kw_artifact (id),
  number integer not null,
  title text not null,
  branch text not null,
  status text not null,
  opened_by text not null,
  base_commit text not null,
  merged_version integer,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (artifact_id, number)
);
create table if not exists kw_version (
  artifact_id text not null references kw_artifact (id),
  number integer not null,
  commit text not null,
  title text not null,
  change_request integer,
  author text not null,
  created_at timestamptz not null,
  primary key (artifact_id, number)
);
create table if not exists kw_live (
  owner text primary key,
  artifact_id text not null references kw_artifact (id),
  version integer not null,
  commit text not null,
  set_by text not null,
  overrides jsonb not null default '[]',
  set_at timestamptz not null
);
create table if not exists kw_artifact_settings (
  owner text primary key,
  auto_publish boolean not null default false
);
create table if not exists kw_check (
  artifact_id text not null references kw_artifact (id),
  commit text not null,
  tier text not null,
  items jsonb not null,
  created_at timestamptz not null,
  primary key (artifact_id, commit, tier)
);
`;

const date = (value: unknown) => new Date(value as string);
const optional = <T>(value: unknown): T | undefined => (value === null || value === undefined ? undefined : (value as T));

const artifactOf = (row: Record<string, unknown>): ArtifactRecord => ({
  id: row.id as string,
  owner: row.owner as string,
  name: row.name as string,
  parentId: optional<string>(row.parent_id),
  createdAt: date(row.created_at),
});

const crOf = (row: Record<string, unknown>): ChangeRequestRecord => ({
  id: row.id as string,
  artifactId: row.artifact_id as string,
  number: Number(row.number),
  title: row.title as string,
  branch: row.branch as string,
  status: row.status as ChangeRequestStatus,
  openedBy: row.opened_by as string,
  baseCommit: row.base_commit as string,
  mergedVersion: optional<number>(row.merged_version),
  createdAt: date(row.created_at),
  updatedAt: date(row.updated_at),
});

const versionOf = (row: Record<string, unknown>): VersionRecord => ({
  artifactId: row.artifact_id as string,
  number: Number(row.number),
  commit: row.commit as string,
  title: row.title as string,
  changeRequest: optional<number>(row.change_request),
  author: row.author as string,
  createdAt: date(row.created_at),
});

const CR_COLUMNS: Partial<Record<keyof ChangeRequestRecord, string>> = {
  title: 'title',
  branch: 'branch',
  status: 'status',
  mergedVersion: 'merged_version',
  updatedAt: 'updated_at',
};

export class SqlArtifactStore implements ArtifactStore {
  constructor(private readonly query: Query) {}

  async migrate(): Promise<void> {
    await this.query(ARTIFACTS_MIGRATION);
  }

  async createArtifact(record: ArtifactRecord): Promise<void> {
    await this.query('insert into kw_artifact (id, owner, name, parent_id, created_at) values ($1, $2, $3, $4, $5)', [record.id, record.owner, record.name, record.parentId ?? null, record.createdAt]);
  }

  async getArtifact(id: string): Promise<ArtifactRecord | null> {
    const [row] = await this.query('select * from kw_artifact where id = $1', [id]);
    return row ? artifactOf(row) : null;
  }

  async artifacts(owner: string): Promise<ArtifactRecord[]> {
    return (await this.query('select * from kw_artifact where owner = $1 order by created_at', [owner])).map(artifactOf);
  }

  async renameArtifact(id: string, name: string): Promise<void> {
    await this.query('update kw_artifact set name = $2 where id = $1', [id, name]);
  }

  async createChangeRequest(record: ChangeRequestRecord): Promise<void> {
    await this.query(
      'insert into kw_change_request (id, artifact_id, number, title, branch, status, opened_by, base_commit, merged_version, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [record.id, record.artifactId, record.number, record.title, record.branch, record.status, record.openedBy, record.baseCommit, record.mergedVersion ?? null, record.createdAt, record.updatedAt],
    );
  }

  async updateChangeRequest(id: string, patch: Partial<ChangeRequestRecord>): Promise<void> {
    const entries = Object.entries(patch).filter(([key]) => CR_COLUMNS[key as keyof ChangeRequestRecord]);
    if (!entries.length) return;
    const sets = entries.map(([key], index) => `${CR_COLUMNS[key as keyof ChangeRequestRecord]} = $${index + 2}`).join(', ');
    await this.query(`update kw_change_request set ${sets} where id = $1`, [id, ...entries.map(([, value]) => value ?? null)]);
  }

  async getChangeRequest(artifactId: string, number: number): Promise<ChangeRequestRecord | null> {
    const [row] = await this.query('select * from kw_change_request where artifact_id = $1 and number = $2', [artifactId, number]);
    return row ? crOf(row) : null;
  }

  async changeRequests(artifactId: string, status?: ChangeRequestStatus): Promise<ChangeRequestRecord[]> {
    const rows = status
      ? await this.query('select * from kw_change_request where artifact_id = $1 and status = $2 order by number', [artifactId, status])
      : await this.query('select * from kw_change_request where artifact_id = $1 order by number', [artifactId]);
    return rows.map(crOf);
  }

  async nextChangeRequestNumber(artifactId: string): Promise<number> {
    const [row] = await this.query('select coalesce(max(number), 0) + 1 as next from kw_change_request where artifact_id = $1', [artifactId]);
    return Number(row?.next ?? 1);
  }

  async createVersion(record: VersionRecord): Promise<void> {
    await this.query('insert into kw_version (artifact_id, number, commit, title, change_request, author, created_at) values ($1, $2, $3, $4, $5, $6, $7)', [
      record.artifactId,
      record.number,
      record.commit,
      record.title,
      record.changeRequest ?? null,
      record.author,
      record.createdAt,
    ]);
  }

  async versions(artifactId: string): Promise<VersionRecord[]> {
    return (await this.query('select * from kw_version where artifact_id = $1 order by number desc', [artifactId])).map(versionOf);
  }

  async getVersion(artifactId: string, number: number): Promise<VersionRecord | null> {
    const [row] = await this.query('select * from kw_version where artifact_id = $1 and number = $2', [artifactId, number]);
    return row ? versionOf(row) : null;
  }

  async setLive(record: LiveRecord): Promise<void> {
    await this.query(
      `insert into kw_live (owner, artifact_id, version, commit, set_by, overrides, set_at) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (owner) do update set artifact_id = excluded.artifact_id, version = excluded.version, commit = excluded.commit,
         set_by = excluded.set_by, overrides = excluded.overrides, set_at = excluded.set_at`,
      [record.owner, record.artifactId, record.version, record.commit, record.setBy, JSON.stringify(record.overrides), record.setAt],
    );
  }

  async getLive(owner: string): Promise<LiveRecord | null> {
    const [row] = await this.query('select * from kw_live where owner = $1', [owner]);
    if (!row) return null;
    return {
      owner: row.owner as string,
      artifactId: row.artifact_id as string,
      version: Number(row.version),
      commit: row.commit as string,
      setBy: row.set_by as string,
      overrides: (row.overrides as string[]) ?? [],
      setAt: date(row.set_at),
    };
  }

  async getSettings(owner: string): Promise<ArtifactSettings> {
    const [row] = await this.query('select auto_publish from kw_artifact_settings where owner = $1', [owner]);
    return { autoPublish: Boolean(row?.auto_publish) };
  }

  async setSettings(owner: string, settings: ArtifactSettings): Promise<void> {
    await this.query('insert into kw_artifact_settings (owner, auto_publish) values ($1, $2) on conflict (owner) do update set auto_publish = excluded.auto_publish', [owner, settings.autoPublish]);
  }

  async putCheck(record: CheckRecord): Promise<void> {
    await this.query(
      `insert into kw_check (artifact_id, commit, tier, items, created_at) values ($1, $2, $3, $4, $5)
       on conflict (artifact_id, commit, tier) do update set items = excluded.items, created_at = excluded.created_at`,
      [record.artifactId, record.commit, record.tier, JSON.stringify(record.items), record.createdAt],
    );
  }

  async getCheck(artifactId: string, commit: string, tier: string): Promise<CheckRecord | null> {
    const [row] = await this.query('select * from kw_check where artifact_id = $1 and commit = $2 and tier = $3', [artifactId, commit, tier]);
    return row ? { artifactId, commit, tier, items: row.items as CheckRecord['items'], createdAt: date(row.created_at) } : null;
  }
}
