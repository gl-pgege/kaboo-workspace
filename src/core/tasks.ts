import { randomUUID } from 'node:crypto';
import type { TaskEnd, TaskKind, TaskRecord, WorkspaceStore } from './store';

/** Who a task works for: the chat, the assistant run and tool call that started it, and the person. */
export interface TaskOwner {
  chat: string;
  run: string;
  toolCall: string;
  actingFor: string;
}

/** What a task is. */
export interface TaskSpec {
  kind: TaskKind;
  label: string;
  /** While the task runs, a second start with the same key joins it instead of starting another. */
  key?: string;
  subject?: Record<string, string>;
  scriptRun?: string;
  command?: string;
}

/** How the work of a task ended; a thrown error ends it as `couldnt`. */
export type TaskOutcome = { status: 'passed' | 'failed' | 'couldnt'; summary?: string; result?: unknown; exitCode?: number };

export interface TasksOptions {
  store: WorkspaceStore;
  /** A task started (not when a start joined a running one). */
  onStarted?: (task: TaskRecord) => Promise<void> | void;
  /**
   * A task ended. The task counts as delivered once this returns; until then a restart calls it again
   * ({@link Tasks.recover}), so make it idempotent (the task's id is a good key).
   */
  onFinished?: (task: TaskRecord) => Promise<void> | void;
  /** Reports a hook that threw. */
  onError?: (error: unknown, context: { task: string; op: string }) => void;
}

/**
 * Work that runs without anyone waiting on it. Each task ends exactly once (`finish` of an ended task does nothing),
 * and the product hears about each end through `onFinished`, again after a restart if it didn't return. Nothing here
 * waits or polls: work reports its own end, either by returning (server work) or by calling `finish` (a command in a
 * computer that reports through the toolkit).
 */
export class Tasks {
  constructor(private readonly options: TasksOptions) {}

  /**
   * Starts a task. With `work`, the task runs it now and ends with its outcome; without, the caller ends it with
   * {@link Tasks.finish}. A start whose `key` a running task holds joins that task and runs nothing.
   */
  async start(owner: TaskOwner, spec: TaskSpec, work?: (task: TaskRecord) => Promise<TaskOutcome>): Promise<{ task: TaskRecord; joined: boolean }> {
    const started = await this.options.store.startTask({ id: randomUUID(), ...owner, ...spec, status: 'running', createdAt: new Date() });
    if (started.joined) return started;
    await this.hook('started', () => this.options.onStarted?.(started.task), started.task.id);
    if (work) void this.perform(started.task, work);
    return started;
  }

  /** Runs a task's work and ends the task with its outcome. */
  async perform(task: TaskRecord, work: (task: TaskRecord) => Promise<TaskOutcome>): Promise<TaskRecord | null> {
    let end: TaskEnd;
    try {
      end = await work(task);
    } catch (error) {
      end = { status: 'couldnt', summary: `It couldn't run: ${(error as Error).message}` };
    }
    return this.finish(task.id, end);
  }

  /** Ends a running task and tells the product; `null` when it had already ended. */
  async finish(id: string, end: TaskEnd): Promise<TaskRecord | null> {
    const finished = await this.options.store.finishTask(id, end);
    if (finished) await this.deliver(finished);
    return finished;
  }

  /**
   * The person stopped the chat: every running task ends as stopped, and none of those ends is delivered, so
   * nothing starts another turn (the chat knows it stopped them). Work still under way finds its task ended when
   * it reports, so it delivers nothing either. Returns the tasks it stopped, for the caller to end their work.
   */
  async stopAll(chat: string, summary = 'Stopped by the person.'): Promise<TaskRecord[]> {
    const stopped: TaskRecord[] = [];
    for (const task of await this.options.store.tasks(chat, { running: true })) {
      const finished = await this.options.store.finishTask(task.id, { status: 'stopped', summary });
      if (!finished) continue;
      await this.options.store.markTaskDelivered(finished.id);
      stopped.push(finished);
    }
    return stopped;
  }

  /**
   * After a restart: tells the product about tasks that ended but weren't delivered, and hands every running task to
   * `resume`, which returns the work to run it again (server work whose results are kept, such as checks) or `null`
   * to leave it (a command in a computer reports its own end).
   */
  async recover(resume: (task: TaskRecord) => ((task: TaskRecord) => Promise<TaskOutcome>) | null): Promise<void> {
    for (const task of await this.options.store.undeliveredTasks()) await this.deliver(task);
    for (const task of await this.options.store.runningTasks()) {
      const work = resume(task);
      if (work) void this.perform(task, work);
    }
  }

  list(chat: string, options?: { running?: boolean; limit?: number }): Promise<TaskRecord[]> {
    return this.options.store.tasks(chat, options);
  }

  get(chat: string, number: number): Promise<TaskRecord | null> {
    return this.options.store.getTask(chat, number);
  }

  /**
   * Tells the product a task ended. A delivery that fails is tried again by the next one that succeeds (the product
   * is reachable again) and at the next start-up, so no result is lost and nothing retries on a timer.
   */
  private async deliver(task: TaskRecord): Promise<void> {
    const delivered = await this.hook('finished', () => this.options.onFinished?.(task), task.id);
    if (!delivered) return;
    await this.options.store.markTaskDelivered(task.id);
    if (this.catchingUp) return;
    this.catchingUp = true;
    try {
      for (const waiting of await this.options.store.undeliveredTasks()) {
        if (!(await this.hook('finished', () => this.options.onFinished?.(waiting), waiting.id))) break;
        await this.options.store.markTaskDelivered(waiting.id);
      }
    } finally {
      this.catchingUp = false;
    }
  }

  private catchingUp = false;

  private async hook(op: string, call: () => Promise<void> | void, task: string): Promise<boolean> {
    try {
      await call();
      return true;
    } catch (error) {
      if (this.options.onError) this.options.onError(error, { task, op });
      else console.error(`[kaboo-workspace] task ${op} hook failed for ${task}:`, error);
      return false;
    }
  }
}
