import { randomUUID } from 'node:crypto';
import { extname, posix } from 'node:path';
import { approvalReply, Approvals } from '../approvals';
import { newToken, sha256 } from '../core/hash';
import type { ScriptRunRecord, TaskRecord, WorkspaceStore } from '../core/store';
import type { Tasks } from '../core/tasks';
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
  /**
   * Background work: `tasks start` in a computer starts a command as a task, a call whose caller gave up becomes one,
   * and `tasks` reads them. Without it, `tasks start` is refused.
   */
  tasks?: Tasks;
  /** Where a computer reaches this service for `tasks` (the toolkit's KABOO_WORKSPACE_SERVICE). */
  service?: string;
  /** Something went wrong that doesn't stop the work (a provider refusing to keep a computer awake), for the logs. */
  onWarning?: (message: string) => void;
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
        // Connecting hands the computer back to its idle rule; background work in it keeps it awake.
        if (await this.runsCommands(context.chat)) await this.awake(sandbox, true);
        return { sandbox, cold: false };
      }
    }
    // The chat's computer is gone (the provider lost it): what ran in the background there ended with it.
    if (record) await this.closeLostCommands(context.chat);
    const sandbox = await provider.create({
      key: context.chat,
      env: {
        KABOO_WORKSPACE_API: this.options.api,
        ...(this.options.service ? { KABOO_WORKSPACE_SERVICE: this.options.service } : {}),
        ...(this.options.manifestPath ? { KABOO_WORKSPACE_MANIFEST: this.options.manifestPath } : {}),
      },
    });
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
  /**
   * Runs a command in the chat's computer and returns its result. With `signal`, a caller that gives up while the
   * command runs doesn't stop it: the command becomes a task, and its result goes to the product like any task's.
   */
  async run(context: RunContext, command: string, onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void, signal?: AbortSignal): Promise<RunResult> {
    const started = performance.now();
    const marks: Partial<RunTimings> = {};
    const outcome = await this.runTimed(context, command, marks, onOutput, signal);
    return { ...outcome, timings: { computer: 0, cold: false, analyse: 0, records: 0, ...marks, total: Math.round(performance.now() - started) } };
  }

  private async runTimed(context: RunContext, command: string, marks: Partial<RunTimings>, onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void, signal?: AbortSignal): Promise<RunOutcome> {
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
      if (record.status === 'stopped') return { kind: 'refused', label, message: 'The person stopped the chat, so this did not run.' };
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
    return this.execute(sandbox, context, record, command, analysis, label, marks, onOutput, signal);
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
    signal?: AbortSignal,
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
    // The caller giving up (the gateway abandons a long tool call) doesn't stop the command: it becomes a task.
    let adopted: Promise<TaskRecord | null> = Promise.resolve(null);
    const adopt = () => {
      if (!this.options.tasks) return;
      const tasks = this.options.tasks;
      adopted = store
        .getScriptRunByToolCall(record.toolCall)
        // A run the person stopped never becomes a task: its result must not start another turn.
        .then(current => (current?.status === 'stopped' ? null : tasks.start(context, { kind: 'command', label, scriptRun: record.id, command }).then(started => started.task)))
        .catch(() => null);
    };
    if (signal?.aborted) adopt();
    else signal?.addEventListener('abort', adopt, { once: true });
    let result;
    try {
      await this.options.refresh?.(sandbox, context);
      marks.refresh = lap();
      result = await sandbox.exec(command, {
        cwd: this.home,
        timeoutMs: this.limits.timeoutMs,
        onOutput,
        env: { ...this.commandEnv(token), KABOO_WORKSPACE_VIEW: viewList },
      });
      marks.exec = lap();
    } finally {
      signal?.removeEventListener('abort', adopt);
      // A run the person stopped keeps saying so.
      if ((await store.getScriptRunByToolCall(record.toolCall))?.status !== 'stopped') {
        await store.updateScriptRun(record.id, { status: 'finished', tokenHash: undefined, finishedAt: new Date() });
      }
    }
    const full = [result.stdout, result.stderr].filter(text => text.trim()).join(result.stdout.endsWith('\n') ? '' : '\n');
    const task = await adopted;
    if (task) {
      // Nobody is waiting for this result any more: it becomes the task's, delivered like any other.
      const base = posix.join(this.home, 'tasks', String(task.number));
      await sandbox.exec(`mkdir -p ${quote(posix.dirname(base))}`).catch(() => undefined);
      await sandbox.writeFile(`${base}.log`, full).catch(() => undefined);
      const last = full.trimEnd().split('\n').reverse().find(line => line.trim())?.trim().slice(0, 200);
      await this.options.tasks!.finish(task.id, {
        status: result.exitCode === 0 ? 'passed' : 'failed',
        exitCode: result.exitCode,
        summary: result.exitCode === 0 ? `Finished${last ? `: ${last}` : '.'}` : `Exit ${result.exitCode}${last ? `: ${last}` : ''}`,
        result: { exitCode: result.exitCode, tail: full.trimEnd().split('\n').slice(-20).join('\n') },
      });
    }
    await sandbox.writeFile(posix.join(this.home, 'work', '.last-output'), full).catch(() => undefined);
    const { text, trimmed } = trim(full, this.limits.outputChars);
    const { pictures, notes } = await this.pictures(sandbox, viewList);
    if (trimmed) notes.push(`(output trimmed: the start and end are shown; all of it is in ~/work/.last-output)`);
    if (analysis.skills.length) await this.options.onSkillsRead?.(analysis.skills, context);
    marks.collect = lap();
    return { kind: 'done', exitCode: result.exitCode, timedOut: result.timedOut, output: text, trimmed, pictures, notes, skills: analysis.skills, label };
  }

  /**
   * `tasks start` in a computer: starts `command` as a task in the background of the computer the calling command runs
   * in, in the folder it ran from, and returns at once. The command is checked like any other: written literally, and
   * a change to the product only when the command that started it was approved for it. It gets its own token, good while
   * it runs, and reports its own end (`tasks done`), so nothing here waits on it.
   */
  async background(token: string, command: string, options: { label?: string; cwd?: string } = {}): Promise<{ task: TaskRecord } | { refused: string }> {
    const tasks = this.options.tasks;
    if (!tasks) return { refused: 'Background commands are not available here.' };
    const { store } = this.options;
    const parent = await this.liveRun(token);
    if (!parent) return { refused: 'tasks start only works inside a command the workspace runs.' };
    const context: RunContext = { chat: parent.chat, run: parent.run, toolCall: parent.toolCall, actingFor: parent.actingFor };
    const sandbox = await this.computer(context);
    const analysis = await this.analyse(sandbox, command);
    if (analysis.unresolved.length) return { refused: `Not started: every ${this.tools[0]} call must be written literally.\n${analysis.unresolved.map(line => `- ${line}`).join('\n')}` };
    const operations = [...new Set(analysis.invocations.filter(item => item.command.effect === 'change').map(item => item.command.operation))];
    if (operations.length) {
      const approved = parent.changesStore ? await this.operationsOf(sandbox, parent.command) : [];
      const outside = operations.filter(operation => !approved.includes(operation));
      if (outside.length) return { refused: `Not started: ${outside.join(', ')} changes the store, and the command that started it wasn't approved for it. Run the change as its own command.` };
    }
    const id = randomUUID();
    const childToken = newToken();
    const scriptHash = sha256(command);
    const child: ScriptRunRecord = {
      ...this.newRecord(id, { ...context, toolCall: `${parent.toolCall}:task:${id}` }, command, scriptHash, operations.length > 0, 'running'),
      tokenHash: sha256(childToken),
    };
    await store.createScriptRun(child);
    const { task } = await tasks.start(context, { kind: 'command', label: options.label?.trim() || stepLabel(analysis, this.options.labels), scriptRun: id, command });
    const dir = posix.join(this.home, 'tasks');
    const base = posix.join(dir, String(task.number));
    // The wrapper finds its files next to itself, then runs the command from the folder `tasks start` ran in.
    const wrapper = [
      `base="$(cd "$(dirname "$0")" && pwd)/${task.number}"`,
      'echo $$ > "$base.pid"',
      `cd ${quote(options.cwd || this.home)} 2>/dev/null || cd`,
      'bash -l "$base.cmd" > "$base.log" 2>&1',
      'echo $? > "$base.exit"',
      `tasks done ${task.number}`,
      '',
    ].join('\n');
    try {
      await sandbox.exec(`mkdir -p ${quote(dir)}`);
      await sandbox.writeFile(`${base}.cmd`, `${command}\n`);
      await sandbox.writeFile(`${base}.run`, wrapper);
      await this.awake(sandbox, true);
      // Its own session, with nothing attached, so it outlives the command that started it.
      const started = await sandbox.exec(`setsid bash ${quote(`${base}.run`)} > /dev/null 2>&1 < /dev/null &`, { env: this.commandEnv(childToken) });
      if (started.exitCode !== 0) throw new Error(started.stderr.trim() || `exit ${started.exitCode}`);
    } catch (error) {
      await this.endCommand(task, child.id, { status: 'couldnt', summary: `It couldn't start: ${(error as Error).message}` });
      return { refused: `Not started: ${(error as Error).message}` };
    }
    return { task };
  }

  /** `tasks done <n>`, run by a background command's wrapper with its own token when the command has ended. */
  async commandDone(token: string, number: number): Promise<TaskRecord | null> {
    const owner = await this.resolveToken(token);
    if (!owner) return null;
    const task = await this.options.tasks?.get(owner.chat, number);
    if (!task || task.scriptRun !== owner.scriptRun || task.status !== 'running') return null;
    const sandbox = await this.computer({ chat: owner.chat, run: owner.run, toolCall: owner.toolCall, actingFor: owner.actingFor });
    const base = posix.join(this.home, 'tasks', String(number));
    const exitCode = Number((await sandbox.readFile(`${base}.exit`))?.toString('utf8').trim() ?? NaN);
    const log = (await sandbox.readFile(`${base}.log`))?.toString('utf8') ?? '';
    const tail = log.trimEnd().split('\n').slice(-20).join('\n');
    const last = tail.split('\n').reverse().find(line => line.trim())?.trim().slice(0, 200);
    const passed = exitCode === 0;
    return this.endCommand(task, owner.scriptRun, {
      status: Number.isNaN(exitCode) ? 'couldnt' : passed ? 'passed' : 'failed',
      exitCode: Number.isNaN(exitCode) ? undefined : exitCode,
      summary: Number.isNaN(exitCode) ? 'It ended without an exit code.' : passed ? `Finished${last ? `: ${last}` : '.'}` : `Exit ${exitCode}${last ? `: ${last}` : ''}`,
      result: { exitCode: Number.isNaN(exitCode) ? null : exitCode, tail },
    });
  }

  /** `tasks stop <n>`: stops a background command of the calling command's chat. Server work always finishes. */
  async stopTask(token: string, number: number): Promise<{ task: TaskRecord } | { refused: string }> {
    const caller = await this.liveRun(token);
    if (!caller) return { refused: 'tasks only works inside a command the workspace runs.' };
    const task = await this.options.tasks?.get(caller.chat, number);
    if (!task) return { refused: `No task ${number} in this chat.` };
    if (task.status !== 'running') return { refused: `Task ${number} has already ended (${task.status}).` };
    if (task.kind !== 'command' || !task.scriptRun) return { refused: `Task ${number} is the workspace's own work and always finishes.` };
    const sandbox = await this.computer({ chat: caller.chat, run: caller.run, toolCall: caller.toolCall, actingFor: caller.actingFor });
    const pid = posix.join(this.home, 'tasks', `${number}.pid`);
    // The wrapper leads its own session, so the whole group ends with it, including whatever the command started.
    await sandbox.exec(`kill -TERM -- -$(cat ${quote(pid)}) 2>/dev/null; true`);
    const stopped = await this.endCommand(task, task.scriptRun, { status: 'stopped', summary: 'Stopped.' });
    return { task: stopped ?? task };
  }

  /**
   * The person stopped the chat: every task ends (commands are killed; server work, which can't stop mid-step,
   * ends its task, and what it finishes is never reported), no task's end is delivered, and every approved or
   * running command is stopped with its token revoked, so a command still under way can neither call back nor
   * become a task. A command still running in the foreground is killed too, with everything it started. Returns
   * the tasks it stopped.
   */
  async stopChat(chat: string): Promise<TaskRecord[]> {
    const running = await this.options.store.stopRuns(chat);
    const stopped = (await this.options.tasks?.stopAll(chat)) ?? [];
    const commands = stopped.filter(task => task.kind === 'command');
    if (commands.length === 0 && running.length === 0) return stopped;
    const record = await this.options.store.getComputer(chat);
    const sandbox = record ? await this.options.provider.connect(record.sandboxId) : null;
    if (sandbox) {
      for (const task of commands) {
        const pid = posix.join(this.home, 'tasks', `${task.number}.pid`);
        // The wrapper leads its own session, so the whole group ends with it, including whatever the command started.
        await sandbox.exec(`kill -TERM -- -$(cat ${quote(pid)}) 2>/dev/null; true`);
      }
      if (running.length > 0) {
        // Every process of a foreground command carries its run's view list in its environment (children inherit
        // it), so each one is found whatever it started, on any provider.
        const marks = running.map(id => `-e ${quote(`KABOO_WORKSPACE_VIEW=/tmp/kaboo-workspace-view-${id}`)}`).join(' ');
        await sandbox.exec(`grep -laF ${marks} /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3 | xargs -r kill -TERM 2>/dev/null; true`);
      }
      await this.awake(sandbox, false);
    }
    return stopped;
  }

  /** The calling command's chat's tasks, for `tasks`. */
  async tasksFor(token: string, options: { running?: boolean; number?: number } = {}): Promise<TaskRecord[] | null> {
    const caller = await this.liveRun(token);
    if (!caller || !this.options.tasks) return null;
    if (options.number !== undefined) {
      const task = await this.options.tasks.get(caller.chat, options.number);
      return task ? [task] : [];
    }
    return this.options.tasks.list(caller.chat, { running: options.running });
  }

  private async endCommand(task: TaskRecord, scriptRun: string, end: Parameters<Tasks['finish']>[1]): Promise<TaskRecord | null> {
    await this.options.store.updateScriptRun(scriptRun, { status: 'finished', tokenHash: undefined, finishedAt: new Date() });
    // The computer goes back to its idle rule before the result is delivered, unless other work still runs in it.
    if (!(await this.runsCommands(task.chat, task.id))) {
      const record = await this.options.store.getComputer(task.chat);
      const sandbox = record ? await this.options.provider.connect(record.sandboxId) : null;
      if (sandbox) await this.awake(sandbox, false);
    }
    return this.options.tasks!.finish(task.id, end);
  }

  /**
   * Keeps a computer awake while work runs in it, or hands it back to its idle rule. A provider refusing (a lifetime
   * over its limit, say) never stops the work: the computer may pause, and resumes with the work when next used.
   */
  private async awake(sandbox: Sandbox, awake: boolean): Promise<void> {
    try {
      await sandbox.keepAwake?.(awake);
    } catch (error) {
      this.options.onWarning?.(`Couldn't ${awake ? 'keep the computer awake' : 'let the computer idle'}: ${(error as Error).message}`);
    }
  }

  private async runsCommands(chat: string, except?: string): Promise<boolean> {
    return Boolean(this.options.tasks && (await this.options.tasks.list(chat, { running: true })).some(task => task.kind === 'command' && task.id !== except));
  }

  private async closeLostCommands(chat: string): Promise<void> {
    for (const task of (await this.options.tasks?.list(chat, { running: true })) ?? []) {
      if (task.kind === 'command' && task.scriptRun) await this.endCommand(task, task.scriptRun, { status: 'couldnt', summary: 'The computer it ran in stopped.' });
    }
  }

  /** The script run a live command token belongs to. */
  private async liveRun(token: string): Promise<ScriptRunRecord | null> {
    if (!token) return null;
    const record = await this.options.store.getScriptRunByTokenHash(sha256(token));
    return record && record.status === 'running' ? record : null;
  }

  private async operationsOf(sandbox: Sandbox, command: string): Promise<string[]> {
    const analysis = await this.analyse(sandbox, command);
    return [...new Set(analysis.invocations.filter(item => item.command.effect === 'change').map(item => item.command.operation))];
  }

  private commandEnv(token: string): Record<string, string> {
    return {
      KABOO_WORKSPACE_TOKEN: token,
      KABOO_WORKSPACE_API: this.options.api,
      ...(this.options.service ? { KABOO_WORKSPACE_SERVICE: this.options.service } : {}),
      ...(this.options.manifestPath ? { KABOO_WORKSPACE_MANIFEST: this.options.manifestPath } : {}),
    };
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
