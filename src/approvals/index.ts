/**
 * Approvals: one table for every decision, whether about a direct tool call or a whole script run. The product's
 * services decide when to ask, and ask through their response: a `kaboo_approval` reply, which kaboo-workflows turns
 * into a card and a paused run, and which calls the tool again once the person decides.
 */
import { randomUUID } from 'node:crypto';
import { canonical, sha256 } from '../core/hash';
import type { ApprovalDecision, ApprovalRecord, ApprovalReach, WorkspaceStore } from '../core/store';

export { VERSION } from '../version';
export { MemoryStore, type ApprovalKind, type ApprovalRecord, type ApprovalReach, type ApprovalDecision, type WorkspaceStore } from '../core/store';
export { SqlStore, MIGRATION, type Query } from '../core/sql-store';

/** Who and where a request comes from. */
export interface RequestContext {
  chat: string;
  run: string;
  toolCall: string;
  actingFor: string;
}

/** The subject of a direct tool call's approval: the operation and a hash of its exact arguments. */
export function toolCallSubject(operation: string, args: unknown): string {
  return `${operation}:${sha256(canonical(args)).slice(0, 32)}`;
}

/**
 * The reply a service sends instead of a result when a call needs the person first. kaboo-workflows reads
 * `request`, `subject`, `scopes` and `message`; `kind` and `card` let the UI show a tool-call or script card.
 */
export function approvalReply(approval: ApprovalRecord, title: string): { kaboo_approval: Record<string, unknown> } {
  return {
    kaboo_approval: {
      request: approval.id,
      subject: { key: approval.kind === 'script-run' ? `script-run:${approval.operations.join(',')}` : approval.subject.split(':')[0], label: title },
      scopes: ['once', 'thread'],
      kind: approval.kind,
      card: approval.card,
    },
  };
}

export class Approvals {
  constructor(private readonly store: WorkspaceStore) {}

  /**
   * Whether a direct tool call may run now without asking: a decision for the whole chat covers the operation, or an
   * approved single-use decision for exactly these arguments is waiting (and is spent by this call).
   */
  async toolCallAllowed(context: Pick<RequestContext, 'chat'>, operation: string, args: unknown): Promise<boolean> {
    const grants = await this.store.chatGrants(context.chat, 'tool-call');
    if (grants.some(grant => grant.subject.split(':')[0] === operation)) return true;
    const once = await this.store.unspentApproval(context.chat, toolCallSubject(operation, args));
    if (!once) return false;
    await this.store.updateApproval(once.id, { usedAt: new Date() });
    return true;
  }

  /** Records a pending approval for a direct tool call; reply with `approvalReply(record, title)`. */
  async requestToolCall(context: RequestContext, operation: string, args: unknown, card: Record<string, unknown>): Promise<ApprovalRecord> {
    return this.create({ ...context, kind: 'tool-call', subject: toolCallSubject(operation, args), operations: [operation], card });
  }

  /** Whether a decision for the whole chat covers a script that changes these operations. */
  async scriptRunCovered(chat: string, operations: string[]): Promise<boolean> {
    const grants = await this.store.chatGrants(chat, 'script-run');
    return grants.some(grant => operations.every(operation => grant.operations.includes(operation)));
  }

  /** Records a pending approval for a whole script run. */
  async requestScriptRun(context: RequestContext, scriptHash: string, operations: string[], card: Record<string, unknown>): Promise<ApprovalRecord> {
    return this.create({ ...context, kind: 'script-run', subject: `script:${scriptHash}`, operations: [...new Set(operations)].sort(), card });
  }

  /** The person's decision, as the runtime forwards it. Only a pending approval can be decided. */
  async decide(id: string, decision: Exclude<ApprovalDecision, 'pending'>, options: { reach?: ApprovalReach; message?: string; actingFor?: string } = {}): Promise<ApprovalRecord> {
    const approval = await this.store.getApproval(id);
    if (!approval) throw new Error(`No approval ${id}`);
    if (approval.decision !== 'pending') throw new Error(`Approval ${id} was already ${approval.decision}`);
    if (options.actingFor !== undefined && options.actingFor !== approval.actingFor) throw new Error(`Approval ${id} belongs to someone else`);
    const patch = { decision, reach: decision === 'approved' ? (options.reach ?? 'once') : 'once', message: options.message, decidedAt: new Date() } as const;
    await this.store.updateApproval(id, patch);
    return { ...approval, ...patch };
  }

  get(id: string): Promise<ApprovalRecord | null> {
    return this.store.getApproval(id);
  }

  private async create(fields: Omit<ApprovalRecord, 'id' | 'decision' | 'reach' | 'createdAt'>): Promise<ApprovalRecord> {
    const record: ApprovalRecord = { ...fields, id: randomUUID(), decision: 'pending', reach: 'once', createdAt: new Date() };
    await this.store.createApproval(record);
    return record;
  }
}
