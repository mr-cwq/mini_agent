import { describe, expect, it } from "vitest";
import {
  createManualProviderClock,
  ManualProviderClock,
} from "./manual-clock.js";

describe("ManualProviderClock", () => {
  it("moves time only through advance calls and fires timers in due/insertion order", () => {
    const clock = new ManualProviderClock({ now: 10 });
    const fired: string[] = [];
    clock.setTimer(() => fired.push("later"), 20);
    clock.setTimer(() => fired.push("first"), 5);
    clock.setTimer(() => fired.push("same-1"), 5);
    clock.setTimer(() => fired.push("same-2"), 5);

    expect(clock.now()).toBe(10);
    expect(clock.pendingTimerCount()).toBe(4);
    expect(clock.advanceBy(4)).toBe(0);
    expect(clock.now()).toBe(14);
    expect(fired).toEqual([]);

    expect(clock.advanceBy(1)).toBe(3);
    expect(clock.now()).toBe(15);
    expect(fired).toEqual(["first", "same-1", "same-2"]);
    expect(clock.pendingTimerCount()).toBe(1);

    expect(clock.advanceBy(20)).toBe(1);
    expect(fired).toEqual(["first", "same-1", "same-2", "later"]);
    expect(clock.now()).toBe(35);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("fires timers scheduled during a callback within the same advance window", () => {
    const clock = createManualProviderClock();
    const fired: string[] = [];
    clock.setTimer(() => {
      fired.push("outer");
      clock.setTimer(() => fired.push("nested"), 0);
    }, 10);

    expect(clock.advanceBy(10)).toBe(2);
    expect(fired).toEqual(["outer", "nested"]);
    expect(clock.now()).toBe(10);
  });

  it("cancels timers through clearTimer and handle.cancel", () => {
    const clock = new ManualProviderClock();
    const fired: string[] = [];
    const first = clock.setTimer(() => fired.push("first"), 10);
    const second = clock.setTimer(() => fired.push("second"), 10);
    clock.clearTimer(first);
    second.cancel?.();

    expect(clock.pendingTimerCount()).toBe(0);
    expect(clock.advanceBy(20)).toBe(0);
    expect(fired).toEqual([]);
  });

  it("returns queued random values then the fallback value", () => {
    const clock = new ManualProviderClock({
      random: 0.25,
      randomSequence: [0.5, 0.75],
    });

    expect(clock.random()).toBe(0.5);
    expect(clock.random()).toBe(0.75);
    expect(clock.random()).toBe(0.25);
    clock.queueRandom(1);
    expect(clock.random()).toBe(1);
    clock.setRandom(0.1);
    expect(clock.random()).toBe(0.1);
  });

  it("rejects backwards or non-finite advances", () => {
    const clock = new ManualProviderClock({ now: 100 });
    expect(() => clock.advanceBy(-1)).toThrow(RangeError);
    expect(() => clock.advanceBy(Number.NaN)).toThrow(RangeError);
    expect(() => clock.advanceTo(99)).toThrow(RangeError);
    expect(() =>
      clock.setTimer(() => undefined, Number.POSITIVE_INFINITY),
    ).toThrow(RangeError);
  });
});
