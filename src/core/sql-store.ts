import type { ApprovalKind, ApprovalRecord, ComputerRecord, ScriptRunRecord, TaskEnd, TaskRecord, WorkspaceStore } from './store';

/**
 * The store over any SQL database that speaks Postgres: pass a function that runs a parameterised query and returns
 * its rows (for `pg`: `(text, values) => pool.query(text, values).then(result => result.rows)`). Run `MIGRATION` once
 * (it's idempotent) before use. Tables are prefixed `kw_` so they sit beside the product's own.
 */
export type Query = (text: string, values?: unknown[]) => Promise<Array<Record<string, unknown>>>;

export const MIGRATION = `
create table if not exists kw_computer (
  key text primary key,
  provider text not null,
  sandbox_id text not null,
  created_at timestamptz not null,
  last_used_at timestamptz not null
);
create table if not exists kw_approval (
  id text primary key,
  kind text not null,
  subject text not null,
  operations jsonb not null default '[]',
  card jsonb not null default '{}',
  chat text not null,
  run text not null,
  tool_call text not null,
  acting_for text not null,
  decision text not null,
  reach text not null,
  message text,
  created_at timestamptz not null,
  decided_at timestamptz,
  used_at timestamptz
);
alter table kw_approval add column if not exists used_at timestamptz;
create index if not exists kw_approval_chat on kw_approval (chat, kind) where decision = 'approved' and reach = 'thread';
create table if not exists kw_script_run (
  id text primary key,
  tool_call text not null unique,
  chat text not null,
  run text not null,
  acting_for text not null,
  command text not null,
  script_hash text not null,
  changes_store boolean not null,
  status text not null,
  approval_id text references kw_approval (id),
  token_hash text unique,
  created_at timestamptz not null,
  finished_at timestamptz
);
create table if not exists kw_task (
  id text primary key,
  chat text not null,
  number integer not null,
  run text not null,
  tool_call text not null,
  acting_for text not null,
  kind text not null,
  label text not null,
  key text,
  subject jsonb,
  script_run text,
  command text,
  status text not null,
  exit_code integer,
  summary text,
  result jsonb,
  created_at timestamptz not null,
  finished_at timestamptz,
  delivered_at timestamptz,
  unique (chat, number)
);
create index if not exists kw_task_undelivered on kw_task (finished_at) where status <> 'running' and delivered_at is null;
create unique index if not exists kw_task_running_key on kw_task (key) where status = 'running' and key is not null;
create index if not exists kw_task_running on kw_task (chat) where status = 'running';
`;

const TASK_COLUMNS: Record<keyof TaskRecord, string> = {
  id: 'id',
  chat: 'chat',
  number: 'number',
  run: 'run',
  toolCall: 'tool_call',
  actingFor: 'acting_for',
  kind: 'kind',
  label: 'label',
  key: 'key',
  subject: 'subject',
  scriptRun: 'script_run',
  command: 'command',
  status: 'status',
  exitCode: 'exit_code',
  summary: 'summary',
  result: 'result',
  createdAt: 'created_at',
  finishedAt: 'finished_at',
  deliveredAt: 'delivered_at',
};

const RUN_COLUMNS: Record<keyof ScriptRunRecord, string> = {
  id: 'id',
  toolCall: 'tool_call',
  chat: 'chat',
  run: 'run',
  actingFor: 'acting_for',
  command: 'command',
  scriptHash: 'script_hash',
  changesStore: 'changes_store',
  status: 'status',
  approvalId: 'approval_id',
  tokenHash: 'token_hash',
  createdAt: 'created_at',
  finishedAt: 'finished_at',
};

const APPROVAL_COLUMNS: Record<keyof ApprovalRecord, string> = {
  id: 'id',
  kind: 'kind',
  subject: 'subject',
  operations: 'operations',
  card: 'card',
  chat: 'chat',
  run: 'run',
  toolCall: 'tool_call',
  actingFor: 'acting_for',
  decision: 'decision',
  reach: 'reach',
  message: 'message',
  createdAt: 'created_at',
  decidedAt: 'decided_at',
  usedAt: 'used_at',
};

function fromRow<T>(row: Record<string, unknown> | undefined, columns: Record<string, string>): T | null {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  for (const [field, column] of Object.entries(columns)) {
    const value = row[column];
    if (value !== null && value !== undefined) out[field] = value instanceof Date || typeof value !== 'string' || !column.endsWith('_at') ? value : new Date(value);
  }
  return out as T;
}

function insert(table: string, columns: Record<string, string>, record: Record<string, unknown>): [string, unknown[]] {
  const fields = Object.keys(columns).filter(field => record[field] !== undefined);
  const values = fields.map(field => (Array.isArray(record[field]) || (record[field] && typeof record[field] === 'object' && !(record[field] instanceof Date)) ? JSON.stringify(record[field]) : record[field]));
  return [`insert into ${table} (${fields.map(field => columns[field]).join(', ')}) values (${fields.map((_, i) => `$${i + 1}`).join(', ')})`, values];
}

function update(table: string, columns: Record<string, string>, id: string, patch: Record<string, unknown>): [string, unknown[]] | null {
  const fields = Object.keys(patch).filter(field => field !== 'id' && columns[field]);
  if (!fields.length) return null;
  const values = fields.map(field => {
    const value = patch[field];
    if (value === undefined) return null;
    return Array.isArray(value) || (value && typeof value === 'object' && !(value instanceof Date)) ? JSON.stringify(value) : value;
  });
  return [`update ${table} set ${fields.map((field, i) => `${columns[field]} = $${i + 1}`).join(', ')} where id = $${fields.length + 1}`, [...values, id]];
}

export class SqlStore implements WorkspaceStore {
  constructor(private readonly query: Query) {}

  async migrate(): Promise<void> {
    await this.query(MIGRATION);
  }

  async getComputer(key: string): Promise<ComputerRecord | null> {
    const [row] = await this.query('select * from kw_computer where key = $1', [key]);
    return row ? { key: String(row.key), provider: String(row.provider), sandboxId: String(row.sandbox_id), createdAt: new Date(row.created_at as string), lastUsedAt: new Date(row.last_used_at as string) } : null;
  }
  async putComputer(record: ComputerRecord): Promise<void> {
    await this.query(
      `insert into kw_computer (key, provider, sandbox_id, created_at, last_used_at) values ($1, $2, $3, $4, $5)
       on conflict (key) do update set provider = excluded.provider, sandbox_id = excluded.sandbox_id, last_used_at = excluded.last_used_at`,
      [record.key, record.provider, record.sandboxId, record.createdAt, record.lastUsedAt],
    );
  }
  async deleteComputer(key: string): Promise<void> {
    await this.query('delete from kw_computer where key = $1', [key]);
  }

  async getScriptRunByToolCall(toolCall: string) {
    return fromRow<ScriptRunRecord>((await this.query('select * from kw_script_run where tool_call = $1', [toolCall]))[0], RUN_COLUMNS);
  }
  async getScriptRunByTokenHash(tokenHash: string) {
    return fromRow<ScriptRunRecord>((await this.query('select * from kw_script_run where token_hash = $1', [tokenHash]))[0], RUN_COLUMNS);
  }
  async createScriptRun(record: ScriptRunRecord) {
    await this.query(...insert('kw_script_run', RUN_COLUMNS, record as unknown as Record<string, unknown>));
  }
  async updateScriptRun(id: string, patch: Partial<ScriptRunRecord>) {
    const statement = update('kw_script_run', RUN_COLUMNS, id, patch as Record<string, unknown>);
    if (statement) await this.query(...statement);
  }
  async stopRuns(chat: string) {
    // The old status comes from the row as it was before the update (a self-join on the same snapshot).
    const rows = await this.query(
      `update kw_script_run r set status = 'stopped', token_hash = null, finished_at = $2
         from kw_script_run before where before.id = r.id and r.chat = $1 and r.status in ('approved', 'running')
         returning r.id, before.status as was`,
      [chat, new Date()],
    );
    return rows.filter(row => row.was === 'running').map(row => String(row.id));
  }

  async createApproval(record: ApprovalRecord) {
    await this.query(...insert('kw_approval', APPROVAL_COLUMNS, record as unknown as Record<string, unknown>));
  }
  async getApproval(id: string) {
    return fromRow<ApprovalRecord>((await this.query('select * from kw_approval where id = $1', [id]))[0], APPROVAL_COLUMNS);
  }
  async updateApproval(id: string, patch: Partial<ApprovalRecord>) {
    const statement = update('kw_approval', APPROVAL_COLUMNS, id, patch as Record<string, unknown>);
    if (statement) await this.query(...statement);
  }
  async chatGrants(chat: string, kind: ApprovalKind) {
    const rows = await this.query(`select * from kw_approval where chat = $1 and kind = $2 and decision = 'approved' and reach = 'thread'`, [chat, kind]);
    return rows.map(row => fromRow<ApprovalRecord>(row, APPROVAL_COLUMNS)!);
  }
  async unspentApproval(chat: string, subject: string) {
    const rows = await this.query(`select * from kw_approval where chat = $1 and subject = $2 and decision = 'approved' and reach = 'once' and used_at is null order by created_at limit 1`, [chat, subject]);
    return fromRow<ApprovalRecord>(rows[0], APPROVAL_COLUMNS);
  }

  async startTask(record: Omit<TaskRecord, 'number'>) {
    // The number is the chat's next one. A running task that holds the key turns the insert into a no-op (the partial
    // unique index); the task that holds it comes back instead. Two starts in one chat at the same moment can pick the
    // same number: the (chat, number) constraint refuses one, which numbers itself again.
    for (let attempt = 0; attempt < 5; attempt++) {
      const rows = await this.query(
        `insert into kw_task (id, chat, number, run, tool_call, acting_for, kind, label, key, subject, script_run, command, status, created_at)
         select $1, $2, coalesce(max(number), 0) + 1, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13 from kw_task where chat = $2
         on conflict do nothing
         returning *`,
        [
          record.id,
          record.chat,
          record.run,
          record.toolCall,
          record.actingFor,
          record.kind,
          record.label,
          record.key ?? null,
          record.subject ? JSON.stringify(record.subject) : null,
          record.scriptRun ?? null,
          record.command ?? null,
          record.status,
          record.createdAt,
        ],
      );
      if (rows[0]) return { task: fromRow<TaskRecord>(rows[0], TASK_COLUMNS)!, joined: false };
      if (record.key) {
        const [holder] = await this.query(`select * from kw_task where key = $1 and status = 'running'`, [record.key]);
        if (holder) return { task: fromRow<TaskRecord>(holder, TASK_COLUMNS)!, joined: true };
      }
    }
    throw new Error('Could not number the task');
  }
  async finishTask(id: string, end: TaskEnd) {
    const rows = await this.query(
      `update kw_task set status = $2, exit_code = $3, summary = $4, result = $5, finished_at = now() where id = $1 and status = 'running' returning *`,
      [id, end.status, end.exitCode ?? null, end.summary ?? null, end.result === undefined ? null : JSON.stringify(end.result)],
    );
    return fromRow<TaskRecord>(rows[0], TASK_COLUMNS);
  }
  async getTask(chat: string, number: number) {
    return fromRow<TaskRecord>((await this.query('select * from kw_task where chat = $1 and number = $2', [chat, number]))[0], TASK_COLUMNS);
  }
  async getTaskById(id: string) {
    return fromRow<TaskRecord>((await this.query('select * from kw_task where id = $1', [id]))[0], TASK_COLUMNS);
  }
  async tasks(chat: string, options: { running?: boolean; limit?: number } = {}) {
    const rows = await this.query(
      `select * from kw_task where chat = $1 ${options.running ? "and status = 'running'" : ''} order by number desc limit $2`,
      [chat, options.limit ?? 50],
    );
    return rows.map(row => fromRow<TaskRecord>(row, TASK_COLUMNS)!);
  }
  async runningTasks() {
    return (await this.query(`select * from kw_task where status = 'running'`)).map(row => fromRow<TaskRecord>(row, TASK_COLUMNS)!);
  }
  async undeliveredTasks() {
    return (await this.query(`select * from kw_task where status <> 'running' and delivered_at is null order by finished_at`)).map(row => fromRow<TaskRecord>(row, TASK_COLUMNS)!);
  }
  async markTaskDelivered(id: string) {
    await this.query('update kw_task set delivered_at = now() where id = $1', [id]);
  }
}
