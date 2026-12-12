import { describe, expect, it } from "vitest";
import { FlowMusicError, isFlowMusicError } from "../src/core/errors.js";
import { SerialTaskQueue } from "../src/core/queue.js";

describe("SerialTaskQueue", () => {
  it("runs enqueued tasks strictly serially with a single worker", async () => {
    const queue = new SerialTaskQueue();
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const makeTask = (name: string, delayMs: number) =>
      queue.enqueue({
        label: name,
        billed: false,
        run: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          events.push(`start:${name}`);
          await new Promise((r) => setTimeout(r, delayMs));
          events.push(`end:${name}`);
          inFlight -= 1;
          return name;
        }
      });

    const results = await Promise.all([makeTask("t1", 25), makeTask("t2", 10), makeTask("t3", 5)]);

    expect(results).toEqual(["t1", "t2", "t3"]);
    expect(maxInFlight).toBe(1);
    expect(events).toEqual(["start:t1", "end:t1", "start:t2", "end:t2", "start:t3", "end:t3"]);
    expect(queue.getSnapshot().completedCount).toBe(3);
  });

  it("strictly forbids automatic retries for billed tasks even if maxRetries is set", async () => {
    const queue = new SerialTaskQueue();
    let attempts = 0;

    let caught: unknown;
    try {
      await queue.enqueue({
        label: "billed-generate",
        billed: true,
        maxRetries: 5,
        run: async () => {
          attempts += 1;
          throw new Error("network timeout after submit");
        }
      });
    } catch (err) {
      caught = err;
    }

    expect(attempts).toBe(1);
    expect(isFlowMusicError(caught)).toBe(true);
    const structured = (caught as FlowMusicError).toStructuredError();
    expect(structured.code).toBe("TASK_FAILED");
    expect(structured.charged).toBe("maybe");
    expect(structured.next_action).toMatch(/Verify/i);
    expect(queue.getSnapshot().failedCount).toBe(1);
  });

  it("allows retries for non-billed tasks", async () => {
    const queue = new SerialTaskQueue();
    let attempts = 0;

    const result = await queue.enqueue({
      label: "non-billed-download",
      billed: false,
      maxRetries: 2,
      run: async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error("transient glitch");
        }
        return "ok";
      }
    });

    expect(result).toBe("ok");
    expect(attempts).toBe(3);
  });
});
