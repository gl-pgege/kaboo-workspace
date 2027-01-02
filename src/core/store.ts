/**
 * The records kaboo-workspace keeps, and the store interface behind them. A product picks a store: the in-memory one
 * for tests and local tools, or the SQL one over its own database connection.
 */

/** Who a command acts for: the product's own credential for the person (EndofSzn: the assistant session). */
export type ActingFor = string;

export interface ComputerRecord {
  /** The product's key for the computer, usually the chat. */
  key: string;
  provider: string;
  /** The sandbox's id at its provider. */
  sandboxId: string;
  createdAt: Date;
  lastUsedAt: Date;
}

/** `stopped`: the person stopped the chat while the run was approved or running; it must not run, or report, again. */
export type ScriptRunStatus = 'awaiting-approval' | 'approved' | 'declined' | 'running' | 'finished' | 'stopped';

export interface ScriptRunRecord {
  id: string;
  /** The tool call that asked for this run; calling it again finds the same record. */
  toolCall: string;
  chat: string;
  run: string;
  actingFor: ActingFor;
  command: string;
  /** A hash of the command and the script files it runs; a changed script is a different run. */
  scriptHash: string;
  /** The command calls something that changes the product's data; only an approved (or covered) run may. */
  changesStore: boolean;
  status: ScriptRunStatus;
  approvalId?: string;
  /** The hash of the command token while it runs; cleared when it ends. */
  tokenHash?: string;
  createdAt: Date;
  finishedAt?: Date;
}

export type ApprovalKind = 'tool-call' | 'script-run';
export type ApprovalDecision = 'pending' | 'approved' | 'declined';
/** How far a decision reaches: this one call or run, or the rest of the chat (kaboo-workflows' `thread`). */
export type ApprovalReach = 'once' | 'thread';

export interface ApprovalRecord {
  id: string;
  kind: ApprovalKind;
  /** What the decision is about: an operation plus a hash of its arguments, or a script hash. */
  subject: string;
  /** For script runs, the operations it changes; an approval for the chat covers later scripts within this set. */
  operations: string[];
  /** What the card shows, as the product built it. */
  card: Record<string, unknown>;
  chat: string;
  run: string;
  toolCall: string;
  actingFor: ActingFor;
  decision: ApprovalDecision;
  reach: ApprovalReach;
  message?: string;
  createdAt: Date;
  decidedAt?: Date;
  /** When a single-use approval of a tool call was spent by the call it approved. */
  usedAt?: Date;
}

/** `command`: a command started with `tasks start` in a computer. `checks`: server work, such as a push's checks and preview. */
export type TaskKind = 'command' | 'checks';
export type TaskStatus = 'running' | 'passed' | 'failed' | 'couldnt' | 'stopped';

/**
 * Work that runs without anyone waiting on it, and ends exactly once. A task belongs to a chat; `number` counts the
 * chat's tasks from 1 and is what people and the `tasks` command see.
 */
export interface TaskRecord {
  id: string;
  chat: string;
  number: number;
  /** The assistant run, tool call and person the task was started for. */
  run: string;
  toolCall: string;
  actingFor: string;
  kind: TaskKind;
  /** What it is, in the product's words ("Checking draft 3 and building its preview"). */
  label: string;
  /** While it runs, no other running task may share it: a second push of one commit joins the first's checks. */
  key?: string;
  /** What it's about, for the product (a design, a change request, a commit). */
  subject?: Record<string, string>;
  /** A `command` task's script run, whose token its command uses while it runs. */
  scriptRun?: string;
  /** The command, for a `command` task. */
  command?: string;
  status: TaskStatus;
  exitCode?: number;
  /** One line on how it ended, for the chat. */
  summary?: string;
  /** What the work returned, for `tasks show --json`. */
  result?: unknown;
  createdAt: Date;
  finishedAt?: Date;
  /** When the product was told it ended (`onFinished` returned); unset until then, so a restart tells it again. */
  deliveredAt?: Date;
}

/** How a task ended. */
export type TaskEnd = Pick<TaskRecord, 'status'> & Partial<Pick<TaskRecord, 'exitCode' | 'summary' | 'result'>>;

export interface WorkspaceStore {
  getComputer(key: string): Promise<ComputerRecord | null>;
  putComputer(record: ComputerRecord): Promise<void>;
  deleteComputer(key: string): Promise<void>;

  getScriptRunByToolCall(toolCall: string): Promise<ScriptRunRecord | null>;
  getScriptRunByTokenHash(tokenHash: string): Promise<ScriptRunRecord | null>;
  createScriptRun(record: ScriptRunRecord): Promise<void>;
  updateScriptRun(id: string, patch: Partial<ScriptRunRecord>): Promise<void>;
  /**
   * The person stopped the chat: its approved and running script runs become `stopped`, their tokens revoked.
   * Returns the ids of the runs that were running, whose processes the caller ends.
   */
  stopRuns(chat: string): Promise<string[]>;

  createApproval(record: ApprovalRecord): Promise<void>;
  getApproval(id: string): Promise<ApprovalRecord | null>;
  updateApproval(id: string, patch: Partial<ApprovalRecord>): Promise<void>;
  /** Approved decisions that reach the whole chat, of one kind. */
  chatGrants(chat: string, kind: ApprovalKind): Promise<ApprovalRecord[]>;
  /** An approved, unspent single-use approval of this subject in this chat. */
  unspentApproval(chat: string, subject: string): Promise<ApprovalRecord | null>;

  /**
   * Adds a running task, numbered next in its chat. When a running task already holds its `key`, nothing is added and
   * that task comes back with `joined: true`.
   */
  startTask(record: Omit<TaskRecord, 'number'>): Promise<{ task: TaskRecord; joined: boolean }>;
  /** Ends a running task; `null` when it had already ended (a task ends exactly once). */
  finishTask(id: string, end: TaskEnd): Promise<TaskRecord | null>;
  getTask(chat: string, number: number): Promise<TaskRecord | null>;
  getTaskById(id: string): Promise<TaskRecord | null>;
  /** A chat's tasks, newest first; only running ones with `running`. */
  tasks(chat: string, options?: { running?: boolean; limit?: number }): Promise<TaskRecord[]>;
  /** Every running task, in every chat (after a restart). */
  runningTasks(): Promise<TaskRecord[]>;
  /** Finished tasks the product hasn't been told about yet. */
  undeliveredTasks(): Promise<TaskRecord[]>;
  markTaskDelivered(id: string): Promise<void>;
}

export class MemoryStore implements WorkspaceStore {
  private readonly computers = new Map<string, ComputerRecord>();
  private readonly runs = new Map<string, ScriptRunRecord>();
  private readonly approvals = new Map<string, ApprovalRecord>();
  private readonly taskList = new Map<string, TaskRecord>();

  async startTask(record: Omit<TaskRecord, 'number'>) {
    const holder = record.key ? [...this.taskList.values()].find(task => task.key === record.key && task.status === 'running') : undefined;
    if (holder) return { task: { ...holder }, joined: true };
    const number = Math.max(0, ...[...this.taskList.values()].filter(task => task.chat === record.chat).map(task => task.number)) + 1;
    const task = { ...record, number } as TaskRecord;
    this.taskList.set(task.id, task);
    return { task: { ...task }, joined: false };
  }
  async finishTask(id: string, end: TaskEnd) {
    const task = this.taskList.get(id);
    if (!task || task.status !== 'running') return null;
    const finished = { ...task, ...end, finishedAt: new Date() };
    this.taskList.set(id, finished);
    return { ...finished };
  }
  async getTask(chat: string, number: number) {
    const task = [...this.taskList.values()].find(item => item.chat === chat && item.number === number);
    return task ? { ...task } : null;
  }
  async getTaskById(id: string) {
    const task = this.taskList.get(id);
    return task ? { ...task } : null;
  }
  async tasks(chat: string, options: { running?: boolean; limit?: number } = {}) {
    return [...this.taskList.values()]
      .filter(task => task.chat === chat && (!options.running || task.status === 'running'))
      .sort((a, b) => b.number - a.number)
      .slice(0, options.limit ?? 50)
      .map(task => ({ ...task }));
  }
  async runningTasks() {
    return [...this.taskList.values()].filter(task => task.status === 'running').map(task => ({ ...task }));
  }
  async undeliveredTasks() {
    return [...this.taskList.values()].filter(task => task.status !== 'running' && !task.deliveredAt).map(task => ({ ...task }));
  }
  async markTaskDelivered(id: string) {
    const task = this.taskList.get(id);
    if (task) this.taskList.set(id, { ...task, deliveredAt: new Date() });
  }

  async getComputer(key: string) {
    return this.computers.get(key) ?? null;
  }
  async putComputer(record: ComputerRecord) {
    this.computers.set(record.key, { ...record });
  }
  async deleteComputer(key: string) {
    this.computers.delete(key);
  }
  async getScriptRunByToolCall(toolCall: string) {
    return [...this.runs.values()].find(run => run.toolCall === toolCall) ?? null;
  }
  async getScriptRunByTokenHash(tokenHash: string) {
    return [...this.runs.values()].find(run => run.tokenHash === tokenHash) ?? null;
  }
  async createScriptRun(record: ScriptRunRecord) {
    this.runs.set(record.id, { ...record });
  }
  async updateScriptRun(id: string, patch: Partial<ScriptRunRecord>) {
    const run = this.runs.get(id);
    if (run) this.runs.set(id, { ...run, ...patch });
  }
  async stopRuns(chat: string) {
    const now = new Date();
    const running: string[] = [];
    for (const [id, run] of this.runs) {
      if (run.chat === chat && (run.status === 'approved' || run.status === 'running')) {
        if (run.status === 'running') running.push(id);
        this.runs.set(id, { ...run, status: 'stopped', tokenHash: undefined, finishedAt: now });
      }
    }
    return running;
  }
  async createApproval(record: ApprovalRecord) {
    this.approvals.set(record.id, { ...record });
  }
  async getApproval(id: string) {
    return this.approvals.get(id) ?? null;
  }
  async updateApproval(id: string, patch: Partial<ApprovalRecord>) {
    const approval = this.approvals.get(id);
    if (approval) this.approvals.set(id, { ...approval, ...patch });
  }
  async chatGrants(chat: string, kind: ApprovalKind) {
    return [...this.approvals.values()].filter(item => item.chat === chat && item.kind === kind && item.decision === 'approved' && item.reach === 'thread');
  }
  async unspentApproval(chat: string, subject: string) {
    return [...this.approvals.values()].find(item => item.chat === chat && item.subject === subject && item.decision === 'approved' && item.reach === 'once' && !item.usedAt) ?? null;
  }
}
