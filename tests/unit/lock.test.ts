import { describe, it, expect, spyOn, beforeEach, afterEach } from "bun:test";
import { createRunLock, deferDeadlineStart } from "../../src/lib/utils";

describe("deferDeadlineStart", () => {
  it("fires when the task starts, not when it is enqueued, and only once", async () => {
    const lock = createRunLock("test-defer", "test-defer-tail");
    let release!: () => void;
    const first = lock(() => new Promise<void>((r) => (release = r)));
    let starts = 0;
    const ctl = new AbortController();
    deferDeadlineStart(ctl.signal, () => starts++);

    const second = lock(async () => "x", ctl.signal);
    await new Promise((r) => setTimeout(r, 10));
    expect(starts).toBe(0); // still queued behind `first`

    release();
    await first;
    await second;
    expect(starts).toBe(1);
    await lock(async () => "y", ctl.signal);
    expect(starts).toBe(1); // later tasks on the same signal do not re-fire
  });
});

describe("createRunLock promise serialization & dead-letter handling", () => {
  let errSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    errSpy = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errSpy.mockRestore();
  });
  it("executes tasks sequentially in FIFO order", async () => {
    const lock = createRunLock("test-fifo");
    const order: number[] = [];

    const p1 = lock(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
      return "one";
    });

    const p2 = lock(async () => {
      order.push(2);
      return "two";
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe("one");
    expect(r2).toBe("two");
    expect(order).toEqual([1, 2]);
  });

  it("dead-letter isolation: failure in one task does not break the chain or swallow error", async () => {
    const lock = createRunLock("test-dead-letter");

    const p1 = lock(async () => {
      throw new Error("task 1 exploded");
    });

    const p2 = lock(async () => {
      return "task 2 ok";
    });

    // p1 must reject with its own error for caller to catch
    await expect(p1).rejects.toThrow("task 1 exploded");

    // p2 must still succeed and not be poisoned or broken
    const r2 = await p2;
    expect(r2).toBe("task 2 ok");
    expect(lock.getDeadLetterCount()).toBe(1);
  });

  it("handles multiple consecutive rejections without breaking later tasks", async () => {
    const lock = createRunLock("test-consecutive-fails");

    const p1 = lock(async () => {
      throw new Error("fail 1");
    });
    const p2 = lock(async () => {
      throw new Error("fail 2");
    });
    const p3 = lock(async () => {
      return "recovered";
    });

    await expect(p1).rejects.toThrow("fail 1");
    await expect(p2).rejects.toThrow("fail 2");
    const r3 = await p3;
    expect(r3).toBe("recovered");
    expect(lock.getDeadLetterCount()).toBe(2);
  });

  it("reset clears dead letter count", () => {
    const lock = createRunLock("test-reset");
    lock.reset();
    expect(lock.getDeadLetterCount()).toBe(0);
  });

  it("serializes different subsystems by default (shared inference tail)", async () => {
    // ORT's WebGPU backend is global: page B's detection overlapping page A's
    // OCR threw "Session already started" live once pages ran in parallel.
    const detection = createRunLock("test-shared-detection", "test-shared");
    const ocr = createRunLock("test-shared-ocr", "test-shared");
    const order: string[] = [];

    const det = detection(async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push("detect");
    });
    const ocrJob = ocr(async () => {
      order.push("ocr");
    });

    await Promise.all([det, ocrJob]);
    expect(order).toEqual(["detect", "ocr"]);
  });

  it("an explicit separate tail key runs concurrently (session-create lock)", async () => {
    const inference = createRunLock("test-infer", "test-tail-infer");
    const create = createRunLock("test-create", "test-tail-create");
    const order: string[] = [];

    // A create called from inside an inference task must not wait behind it.
    await inference(async () => {
      await create(async () => order.push("create"));
      order.push("infer");
    });
    expect(order).toEqual(["create", "infer"]);
  });

  it("still serializes two runs of the same subsystem", async () => {
    const lock = createRunLock("test-same-subsystem-serial");
    const order: number[] = [];

    const p1 = lock(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
    });
    const p2 = lock(async () => {
      order.push(2);
    });

    await Promise.all([p1, p2]);
    expect(order).toEqual([1, 2]);
  });

  it("reset on one tail does not clear another tail", async () => {
    const a = createRunLock("test-reset-a", "test-reset-tail-a");
    const b = createRunLock("test-reset-b", "test-reset-tail-b");
    const order: string[] = [];

    const aRun = a(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("a");
    });
    b.reset(); // must not disturb a's in-flight tail
    const bRun = b(async () => {
      order.push("b");
    });

    await Promise.all([aRun, bRun]);
    expect(order).toContain("a");
    expect(order).toContain("b");
  });
});

describe("createRunLock hold watchdog", () => {
  let errSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    errSpy = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errSpy.mockRestore());

  it("a hung task stops blocking the tail after the hold limit; caller still gets its real result", async () => {
    const lock = createRunLock("test-hung", "test-hung-tail", 30);
    const hung = lock(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return "late";
    });
    const t0 = Date.now();
    const next = await lock(async () => "next");
    expect(next).toBe("next");
    expect(Date.now() - t0).toBeLessThan(150);
    expect(lock.getStuckCount()).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain("[lock:test-hung]");
    expect(await hung).toBe("late");
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("a task finishing before the limit does not trip the watchdog and FIFO holds", async () => {
    const lock = createRunLock("test-fast", "test-fast-tail", 30);
    const order: number[] = [];
    const p1 = lock(async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(1);
    });
    const p2 = lock(async () => void order.push(2));
    await Promise.all([p1, p2]);
    await new Promise((r) => setTimeout(r, 60));
    expect(order).toEqual([1, 2]);
    expect(lock.getStuckCount()).toBe(0);
    expect(errSpy).not.toHaveBeenCalled();
  });
});
