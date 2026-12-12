import crypto from "node:crypto";
import { toFlowMusicError } from "./errors.js";
import type { QueueSnapshot, QueueTaskRecord } from "./types.js";

export interface QueueTaskInput<T> {
  id?: string;
  label: string;
  /**
   * 标记该任务是否可能消耗积分。
   * 安全不变量：billed === true 时严格禁止任何自动重试（强制最多执行 1 次）。
   */
  billed: boolean;
  /**
   * 仅对 billed === false 的非计费任务生效；billed === true 时会被强制忽略。
   */
  maxRetries?: number;
  run: (attempt: number) => Promise<T>;
}

interface InternalQueueEntry<T> {
  input: QueueTaskInput<T>;
  record: QueueTaskRecord;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

const MAX_HISTORY_SIZE = 50;

/**
 * 单 Worker 串行任务队列。
 *
 * 设计目标：
 * 1. 同一时刻仅执行 1 个任务，防止多个浏览器动作并发操作同一持久化 Chrome Profile。
 * 2. 对 billed: true 的计费任务严禁自动重试，失败时将未知异常包装为 charged: "maybe"，
 *    由调用方核实后再人工决定是否重发，避免重复扣费。
 */
export class SerialTaskQueue {
  private readonly pending: Array<InternalQueueEntry<unknown>> = [];
  private readonly history: QueueTaskRecord[] = [];
  private active: QueueTaskRecord | null = null;
  private isDraining = false;
  private completedCount = 0;
  private failedCount = 0;

  enqueue<T>(input: QueueTaskInput<T>): Promise<T> {
    const id = input.id ?? crypto.randomUUID();
    const record: QueueTaskRecord = {
      id,
      label: input.label,
      billed: input.billed,
      state: "queued",
      attempts: 0,
      enqueuedAt: new Date().toISOString()
    };

    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        input: input as QueueTaskInput<unknown>,
        record,
        resolve: resolve as (value: unknown) => void,
        reject
      });
      void this.drain();
    });
  }

  getSnapshot(): QueueSnapshot {
    return {
      running: this.active ? { ...this.active } : null,
      pendingCount: this.pending.length,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      recentHistory: this.history.map((item) => ({ ...item }))
    };
  }

  private async drain(): Promise<void> {
    if (this.isDraining) {
      return;
    }
    this.isDraining = true;

    try {
      while (this.pending.length > 0) {
        const entry = this.pending.shift()!;
        await this.executeEntry(entry);
      }
    } finally {
      this.isDraining = false;
    }
  }

  private async executeEntry(entry: InternalQueueEntry<unknown>): Promise<void> {
    const { input, record } = entry;
    // 核心安全不变量：计费任务（billed: true）绝不允许自动重试。
    let allowedAttempts = 1;
    if (!input.billed) {
      allowedAttempts = 1 + Math.max(0, Math.floor(input.maxRetries ?? 0));
    }

    record.state = "running";
    record.startedAt = new Date().toISOString();
    this.active = record;

    let lastError: unknown;
    for (let attempt = 1; attempt <= allowedAttempts; attempt += 1) {
      record.attempts = attempt;
      try {
        const result = await input.run(attempt);
        record.state = "succeeded";
        record.finishedAt = new Date().toISOString();
        this.completedCount += 1;
        this.archive(record);
        this.active = null;
        entry.resolve(result);
        return;
      } catch (err) {
        lastError = err;
        if (input.billed) {
          // 即使循环条件已限定 allowedAttempts === 1，这里仍显式跳出作为双重保险。
          break;
        }
      }
    }

    let fallbackCharged: "maybe" | "no" = "no";
    let fallbackNextAction = "Inspect the error details and retry the operation.";
    if (input.billed) {
      fallbackCharged = "maybe";
      fallbackNextAction =
        "Verify whether credits were deducted in your Flow Music / Gemini Music history before retrying manually.";
    }

    const structuredError = toFlowMusicError(lastError, {
      code: "TASK_FAILED",
      charged: fallbackCharged,
      next_action: fallbackNextAction,
      details: {
        taskId: record.id,
        label: record.label,
        attempts: record.attempts
      }
    });

    record.state = "failed";
    record.finishedAt = new Date().toISOString();
    record.errorCode = structuredError.code;
    this.failedCount += 1;
    this.archive(record);
    this.active = null;
    entry.reject(structuredError);
  }

  private archive(record: QueueTaskRecord): void {
    this.history.push({ ...record });
    if (this.history.length > MAX_HISTORY_SIZE) {
      this.history.shift();
    }
  }
}
