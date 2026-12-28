import { describe, expect, it } from "vitest";
import { KeyedQueue } from "../KeyedQueue.ts";

describe("KeyedQueue", () => {
  it("runs one key's tasks in turn, past one that failed, and other keys at once", async () => {
    const queue = new KeyedQueue();
    const order: string[] = [];
    let openGate = () => {};
    const gate = new Promise<void>((resolve) => (openGate = resolve));

    const first = queue.run("a", async () => {
      await gate;
      order.push("a1");
      throw new Error("a1 failed");
    });
    const second = queue.run("a", async () => order.push("a2"));
    await queue.run("b", async () => order.push("b1"));
    openGate();

    await expect(first).rejects.toThrow("a1 failed");
    await second;
    expect(order).toEqual(["b1", "a1", "a2"]);
  });
});
