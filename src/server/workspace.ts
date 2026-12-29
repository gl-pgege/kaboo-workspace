import { randomUUID } from 'node:crypto';
import { extname, posix } from 'node:path';
import { approvalReply, Approvals } from '../approvals';
import { newToken, sha256 } from '../core/hash';
import type { ScriptRunRecord, WorkspaceStore } from '../core/store';
import type { Manifest } from '../manifest/types';
import { analyse, PYTHON_ANALYSER, type Analysis, type PythonFinding } from './analyse';
import { scriptCard, stepLabel, type ScriptCard, type StepLabels } from './card';
import type { Sandbox, SandboxProvider } from './sandbox';

/** Who and where a command comes from: the chat (one computer each), the run and tool call, who it acts for. */
export interface RunContext {
  chat: string;
  run: string;
  toolCall: string;
  /** The product's credential for the person; never enters the computer. */
  actingFor: string;
}

export interface WorkspaceOptions {
  provider: SandboxProvider;
  store: WorkspaceStore;
  manifest: Manifest;
  /** The names the product's tool is installed under (default: the manifest's tool). */
  tools?: string[];
  /** The product's GraphQL endpoint as the computer reaches it. */
  api: string;
  /** Where the image keeps the manifest (default /etc/kaboo-workspace/manifest.json). */
  manifestPath?: string;
  /** The agent's home folder: commands start here; `files/` and `work/` live here (default /home/agent). */
  home?: string;
  /** Prepares a new or resumed computer: the context file, skills, artifacts. */
  prepare?: (sandbox: Sandbox, context: RunContext) => Promise<void>;
  /** Runs before every command: refresh skills, fetch artifacts. */
  refresh?: (sandbox: Sandbox, context: RunContext) => Promise<void>;
  /** Called with the skills a command reads, to record their use. */
  onSkillsRead?: (skills: string[], context: RunContext) => Promise<void>;
  /** How chat steps are worded: skill titles, program labels in the product's words (see StepLabels). */
  labels?: StepLabels;
  /** Scales a picture before it reaches the model (e.g. with sharp); without one, oversized pictures are skipped. */
  resizePicture?: (bytes: Buffer, mimeType: string) => Promise<{ bytes: Buffer; mimeType: string }>;
  /** The script card's title (default: "Run a command that changes things"). */
  cardTitle?: string;
  limits?: Partial<Limits>;
}

export interface Limits {
  timeoutMs: number;
  outputChars: number;
  pictures: number;
  pictureBytes: number;
}

const DEFAULT_LIMITS: Limits = { timeoutMs: 10 * 60_000, outputChars: 30_000, pictures: 8, pictureBytes: 3_750_000 };
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

export interface Picture {
  path: string;
  mimeType: string;
  /** Base64. */
  data: string;
}

/**
 * Where a run's time went, in milliseconds: getting the computer (`cold` when it had to be created and prepared),
 * reading the command, the product's records, refreshing the computer, the command itself, and collecting its output
 * and pictures.
 */
export interface RunTimings {
  computer: number;
  cold: boolean;
  analyse: number;
  records: number;
  refresh?: number;
  exec?: number;
  collect?: number;
  total: number;
}

type RunOutcome =
  | { kind: 'approval'; reply: { kaboo_approval: Record<string, unknown> }; card: ScriptCard; label: string }
  | { kind: 'refused'; message: string; label: string }
  | { kind: 'declined'; message: string; label: string }
  | { kind: 'done'; exitCode: number; timedOut: boolean; output: string; trimmed: boolean; pictures: Picture[]; notes: string[]; skills: string[]; label: string };

export type RunResult = RunOutcome & { timings: RunTimings };

/** What a product's service learns from a command token: who the call acts for, and whether it may change data. */
export interface TokenOwner {
  actingFor: string;
  chat: string;
  run: string;
  toolCall: string;
  scriptRun: string;
  /** The run was approved (or a decision for the chat covers it): its calls may change data. */
  mayChange: boolean;
}

/**
 * Computers for agent chats and the `sandbox_run` tool. One computer per chat, rebuilt from the product's own
 * records when it's gone. Each command gets a token that lives only as long as the command, a record of the run,
 * and, when it changes data, an approval for the whole run first.
 */
export class Workspace {
  readonly approvals: Approvals;
  private readonly limits: Limits;
  private readonly home: string;
  private readonly tools: string[];

  constructor(private readonly options: WorkspaceOptions) {
    this.approvals = new Approvals(options.store);
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.home = options.home ?? '/home/agent';
    this.tools = options.tools ?? [options.manifest.tool];
  }

  /** The chat's computer: found, resumed, or created and prepared. */
  async computer(context: RunContext): Promise<Sandbox> {
    return (await this.computerOf(context)).sandbox;
  }

  private async computerOf(context: RunContext): Promise<{ sandbox: Sandbox; cold: boolean }> {
    const { provider, store } = this.options;
    const record = await store.getComputer(context.chat);
    if (record && record.provider === provider.name) {
      const sandbox = await provider.connect(record.sandboxId);
      if (sandbox) {
        await store.putComputer({ ...record, lastUsedAt: new Date() });
        return { sandbox, cold: false };
      }
    }
    const sandbox = await provider.create({ key: context.chat, env: { KABOO_WORKSPACE_API: this.options.api, ...(this.options.manifestPath ? { KABOO_WORKSPACE_MANIFEST: this.options.manifestPath } : {}) } });
    await sandbox.exec(`mkdir -p ${quote(posix.join(this.home, 'files'))} ${quote(posix.join(this.home, 'work'))}`);
    await this.options.prepare?.(sandbox, context);
    const now = new Date();
    await store.putComputer({ key: context.chat, provider: provider.name, sandboxId: sandbox.id, createdAt: now, lastUsedAt: now });
    return { sandbox, cold: true };
  }

  /**
   * The `sandbox_run` tool. Called again with the same tool call after the person decides, it finds its record and
   * runs (or reports the decline) instead of asking again.
   */
  async run(context: RunContext, command: string, onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void): Promise<RunResult> {
    const started = performance.now();
    const marks: Partial<RunTimings> = {};
    const outcome = await this.runTimed(context, command, marks, onOutput);
    return { ...outcome, timings: { computer: 0, cold: false, analyse: 0, records: 0, ...marks, total: Math.round(performance.now() - started) } };
  }

  private async runTimed(context: RunContext, command: string, marks: Partial<RunTimings>, onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void): Promise<RunOutcome> {
    const { store } = this.options;
    let mark = performance.now();
    const lap = () => {
      const now = performance.now();
      const elapsed = Math.round(now - mark);
      mark = now;
      return elapsed;
    };
    const { sandbox, cold } = await this.computerOf(context);
    marks.computer = lap();
    marks.cold = cold;
    const analysis = await this.analyse(sandbox, command);
    marks.analyse = lap();
    const label = stepLabel(analysis, this.options.labels);
    if (analysis.unresolved.length) {
      return { kind: 'refused', label, message: `Not run: every ${this.tools[0]} call must be written literally so it can be checked first.\n${analysis.unresolved.map(line => `- ${line}`).join('\n')}` };
    }
    const scriptHash = sha256(`${command}\0${Object.entries(analysis.scripts).sort(([a], [b]) => a.localeCompare(b)).map(([path, text]) => `${path}\0${text}`).join('\0')}`);
    const operations = [...new Set(analysis.invocations.filter(item => item.command.effect === 'change').map(item => item.command.operation))];
    const changesStore = operations.length > 0;

    let record = await store.getScriptRunByToolCall(context.toolCall);
    if (record) {
      if (record.status === 'running' || record.status === 'finished') return { kind: 'refused', label, message: 'This tool call already ran; run the command again in a new call.' };
      if (record.scriptHash !== scriptHash) return { kind: 'refused', label, message: 'The script changed after it was shown for approval; run it again to ask about the new version.' };
      if (record.status === 'awaiting-approval' && record.approvalId) {
        const approval = await this.approvals.get(record.approvalId);
        if (!approval || approval.decision === 'pending') {
          const card = scriptCard(analysis, command, this.options.cardTitle);
          return { kind: 'approval', label, card, reply: approvalReply(approval ?? (await this.approvals.requestScriptRun(context, scriptHash, operations, card as never)), card.title) };
        }
        if (approval.decision === 'declined') {
          await store.updateScriptRun(record.id, { status: 'declined', finishedAt: new Date() });
          return { kind: 'declined', label, message: `Declined: not run.${approval.message ? ` The person said: ${approval.message}` : ''}` };
        }
        await store.updateScriptRun(record.id, { status: 'approved' });
        record = { ...record, status: 'approved' };
      }
    } else {
      const covered = changesStore && (await this.approvals.scriptRunCovered(context.chat, operations));
      const id = randomUUID();
      if (changesStore && !covered) {
        const card = await this.withPreviews(sandbox, scriptCard(analysis, command, this.options.cardTitle));
        const approval = await this.approvals.requestScriptRun(context, scriptHash, operations, card as never);
        await store.createScriptRun(this.newRecord(id, context, command, scriptHash, changesStore, 'awaiting-approval', approval.id));
        return { kind: 'approval', label, card, reply: approvalReply(approval, card.title) };
      }
      record = this.newRecord(id, context, command, scriptHash, changesStore, 'approved');
      await store.createScriptRun(record);
    }
    marks.records = lap();
    return this.execute(sandbox, context, record, command, analysis, label, marks, onOutput);
  }

  /** For the product's API: whose call a command token carries, while its command runs. */
  async resolveToken(token: string): Promise<TokenOwner | null> {
    if (!token) return null;
    const record = await this.options.store.getScriptRunByTokenHash(sha256(token));
    if (!record || record.status !== 'running') return null;
    return { actingFor: record.actingFor, chat: record.chat, run: record.run, toolCall: record.toolCall, scriptRun: record.id, mayChange: record.changesStore };
  }

  /** Turns a result into an MCP tool result: text, pictures, and the `kaboo_approval` reply when it's one. */
  toToolResult(result: RunResult): { content: Array<Record<string, unknown>>; structuredContent?: Record<string, unknown>; isError?: boolean } {
    if (result.kind === 'approval') return { content: [{ type: 'text', text: JSON.stringify(result.reply) }], structuredContent: result.reply };
    // What the step did, for the chat (kaboo-workflows shows `kaboo_step.label` as the step's label); the model
    // only reads `content`.
    const step = (extra: Record<string, unknown> = {}) => ({ kaboo_step: { label: result.label, ...extra } });
    if (result.kind === 'refused') return { content: [{ type: 'text', text: result.message }], structuredContent: step({ refused: true }), isError: true };
    if (result.kind === 'declined') return { content: [{ type: 'text', text: result.message }], structuredContent: step({ declined: true }) };
    const status = result.timedOut ? `(stopped: ran out of time; exit ${result.exitCode})` : result.exitCode ? `(exit ${result.exitCode})` : '';
    const text = [result.output, status, ...result.notes].filter(Boolean).join('\n') || '(no output)';
    return {
      content: [{ type: 'text', text }, ...result.pictures.map(picture => ({ type: 'image', mimeType: picture.mimeType, data: picture.data }))],
      structuredContent: step({ exitCode: result.exitCode, timedOut: result.timedOut, pictures: result.pictures.length, skills: result.skills }),
    };
  }

  private newRecord(id: string, context: RunContext, command: string, scriptHash: string, changesStore: boolean, status: ScriptRunRecord['status'], approvalId?: string): ScriptRunRecord {
    return { id, toolCall: context.toolCall, chat: context.chat, run: context.run, actingFor: context.actingFor, command, scriptHash, changesStore, status, approvalId, createdAt: new Date() };
  }

  private async execute(
    sandbox: Sandbox,
    context: RunContext,
    record: ScriptRunRecord,
    command: string,
    analysis: Analysis,
    label: string,
    marks: Partial<RunTimings>,
    onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void,
  ): Promise<RunOutcome> {
    const { store } = this.options;
    let mark = performance.now();
    const lap = () => {
      const now = performance.now();
      const elapsed = Math.round(now - mark);
      mark = now;
      return elapsed;
    };
    const token = newToken();
    const viewList = `/tmp/kaboo-workspace-view-${record.id}`;
    await store.updateScriptRun(record.id, { status: 'running', tokenHash: sha256(token) });
    let result;
    try {
      await this.options.refresh?.(sandbox, context);
      marks.refresh = lap();
      result = await sandbox.exec(command, {
        cwd: this.home,
        timeoutMs: this.limits.timeoutMs,
        onOutput,
        env: {
          KABOO_WORKSPACE_TOKEN: token,
          KABOO_WORKSPACE_VIEW: viewList,
          KABOO_WORKSPACE_API: this.options.api,
          ...(this.options.manifestPath ? { KABOO_WORKSPACE_MANIFEST: this.options.manifestPath } : {}),
        },
      });
      marks.exec = lap();
    } finally {
      await store.updateScriptRun(record.id, { status: 'finished', tokenHash: undefined, finishedAt: new Date() });
    }
    const full = [result.stdout, result.stderr].filter(text => text.trim()).join(result.stdout.endsWith('\n') ? '' : '\n');
    await sandbox.writeFile(posix.join(this.home, 'work', '.last-output'), full).catch(() => undefined);
    const { text, trimmed } = trim(full, this.limits.outputChars);
    const { pictures, notes } = await this.pictures(sandbox, viewList);
    if (trimmed) notes.push(`(output trimmed: the start and end are shown; all of it is in ~/work/.last-output)`);
    if (analysis.skills.length) await this.options.onSkillsRead?.(analysis.skills, context);
    marks.collect = lap();
    return { kind: 'done', exitCode: result.exitCode, timedOut: result.timedOut, output: text, trimmed, pictures, notes, skills: analysis.skills, label };
  }

  private analyse(sandbox: Sandbox, command: string): Promise<Analysis> {
    return analyse(command, {
      manifest: this.options.manifest,
      tools: this.tools,
      cwd: this.home,
      readFile: async path => (await sandbox.readFile(path))?.toString('utf8') ?? null,
      analysePython: async source => {
        const script = `/tmp/kaboo-workspace-analyse-${randomUUID()}.py`;
        await sandbox.writeFile(script, source);
        const result = await sandbox.exec(`python3 -c ${quote(PYTHON_ANALYSER)} < ${script}; code=$?; rm -f ${script}; exit $code`, { timeoutMs: 30_000 });
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || 'the analyser failed');
        return JSON.parse(result.stdout) as PythonFinding[];
      },
    });
  }

  /** Previews of input files the card mentions (`--from work/changes.jsonl`): the row count and the first rows. */
  private async withPreviews(sandbox: Sandbox, card: ScriptCard): Promise<ScriptCard> {
    for (const change of card.changes) {
      const from = change.flags.from;
      if (!from || from.startsWith('(')) continue;
      const bytes = await sandbox.readFile(posix.resolve(this.home, from));
      if (!bytes) continue;
      const lines = bytes.toString('utf8').split('\n').filter(line => line.trim());
      const isCsv = from.endsWith('.csv');
      change.input = { path: from, rows: isCsv ? Math.max(0, lines.length - 1) : lines.length, preview: lines.slice(0, isCsv ? 6 : 5) };
    }
    return card;
  }

  private async pictures(sandbox: Sandbox, viewList: string): Promise<{ pictures: Picture[]; notes: string[] }> {
    const listed = await sandbox.readFile(viewList);
    const notes: string[] = [];
    const pictures: Picture[] = [];
    if (!listed) return { pictures, notes };
    await sandbox.exec(`rm -f ${quote(viewList)}`).catch(() => undefined);
    const paths = [...new Set(listed.toString('utf8').split('\n').map(line => line.trim()).filter(Boolean))];
    for (const path of paths) {
      if (pictures.length >= this.limits.pictures) {
        notes.push(`(not attached, over ${this.limits.pictures} pictures: ${path}; view it in another command)`);
        continue;
      }
      let mimeType = MIME[extname(path).toLowerCase()];
      let bytes = mimeType ? await sandbox.readFile(path) : null;
      if (!mimeType || !bytes) {
        notes.push(`(not attached: ${path} isn't a readable picture)`);
        continue;
      }
      if (this.options.resizePicture) ({ bytes, mimeType } = await this.options.resizePicture(bytes, mimeType));
      if (bytes.length > this.limits.pictureBytes) {
        notes.push(`(not attached: ${path} is too large; scale it down first, e.g. magick in.png -resize 1568x1568 out.png)`);
        continue;
      }
      pictures.push({ path, mimeType, data: bytes.toString('base64') });
    }
    return { pictures, notes };
  }
}

function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function trim(text: string, limit: number): { text: string; trimmed: boolean } {
  if (text.length <= limit) return { text: text.trimEnd(), trimmed: false };
  const head = Math.floor(limit * 0.4);
  const tail = limit - head;
  return { text: `${text.slice(0, head)}\n… (${text.length - limit} characters cut) …\n${text.slice(-tail)}`.trimEnd(), trimmed: true };
}
