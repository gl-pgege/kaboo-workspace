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

export type ScriptRunStatus = 'awaiting-approval' | 'approved' | 'declined' | 'running' | 'finished';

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

export interface WorkspaceStore {
  getComputer(key: string): Promise<ComputerRecord | null>;
  putComputer(record: ComputerRecord): Promise<void>;
  deleteComputer(key: string): Promise<void>;

  getScriptRunByToolCall(toolCall: string): Promise<ScriptRunRecord | null>;
  getScriptRunByTokenHash(tokenHash: string): Promise<ScriptRunRecord | null>;
  createScriptRun(record: ScriptRunRecord): Promise<void>;
  updateScriptRun(id: string, patch: Partial<ScriptRunRecord>): Promise<void>;

  createApproval(record: ApprovalRecord): Promise<void>;
  getApproval(id: string): Promise<ApprovalRecord | null>;
  updateApproval(id: string, patch: Partial<ApprovalRecord>): Promise<void>;
  /** Approved decisions that reach the whole chat, of one kind. */
  chatGrants(chat: string, kind: ApprovalKind): Promise<ApprovalRecord[]>;
  /** An approved, unspent single-use approval of this subject in this chat. */
  unspentApproval(chat: string, subject: string): Promise<ApprovalRecord | null>;
}

export class MemoryStore implements WorkspaceStore {
  private readonly computers = new Map<string, ComputerRecord>();
  private readonly runs = new Map<string, ScriptRunRecord>();
  private readonly approvals = new Map<string, ApprovalRecord>();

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
