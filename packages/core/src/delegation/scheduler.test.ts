import { describe, expect, it } from "vitest";
import type { DelegationKind } from "../delegation-scheduler.js";
import {
  type AdmissionDecision,
  type AdmissionSnapshot,
  decideAdmission,
  delegationKindFor,
} from "./scheduler.js";

const ALLOWANCE = { maxTokens: 100, timeoutMs: 60_000 };

const BASE: AdmissionSnapshot = {
  ready: [],
  inFlightReadOnly: 0,
  inFlightExclusive: 0,
  maxReadOnly: 3,
  availableTokens: 1_000,
  allowance: ALLOWANCE,
  nowMs: 0,
  deadlineMs: 1_800_000,
};

function snapshot(overrides: Partial<AdmissionSnapshot>): AdmissionSnapshot {
  return { ...BASE, ...overrides };
}

function ready(
  ...entries: [string, DelegationKind][]
): AdmissionSnapshot["ready"] {
  return entries.map(([id, kind]) => ({ id, kind }));
}

function admittedIds(decision: AdmissionDecision): readonly string[] {
  return decision.type === "admit" ? decision.nodeIds : [];
}

describe("delegationKindFor", () => {
  it("runs every reader concurrently and the implementer exclusively", () => {
    expect(delegationKindFor("explore")).toBe("read-only");
    expect(delegationKindFor("reviewer")).toBe("read-only");
    expect(delegationKindFor("planner")).toBe("read-only");
    expect(delegationKindFor("implementer")).toBe("exclusive");
  });
});

describe("decideAdmission", () => {
  it("is idle when nothing is ready", () => {
    expect(decideAdmission(snapshot({}))).toEqual({ type: "idle" });
  });

  it("admits an implementer only when it runs alone", () => {
    expect(
      decideAdmission(snapshot({ ready: ready(["change", "exclusive"]) })),
    ).toEqual({ type: "admit", kind: "exclusive", nodeIds: ["change"] });
  });

  it("holds an implementer head while read-only nodes are in flight (S8)", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["change", "exclusive"], ["later", "read-only"]),
          inFlightReadOnly: 2,
        }),
      ),
    ).toEqual({ type: "wait" });
  });

  it("admits no read-only node while an implementer is in flight (S3)", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["scan", "read-only"]),
          inFlightExclusive: 1,
        }),
      ),
    ).toEqual({ type: "wait" });
  });

  it("admits read-only nodes in plan order up to the capacity (S2/S7)", () => {
    const decision = decideAdmission(
      snapshot({
        ready: ready(
          ["a", "read-only"],
          ["b", "read-only"],
          ["c", "read-only"],
          ["d", "read-only"],
        ),
      }),
    );

    expect(decision).toEqual({
      type: "admit",
      kind: "read-only",
      nodeIds: ["a", "b", "c"],
    });
  });

  it("counts in-flight read-only nodes against the capacity", () => {
    const decision = decideAdmission(
      snapshot({
        ready: ready(["a", "read-only"], ["b", "read-only"]),
        inFlightReadOnly: 2,
      }),
    );

    expect(admittedIds(decision)).toEqual(["a"]);
  });

  it("waits at the cap instead of skipping the head", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["a", "read-only"], ["b", "read-only"]),
          inFlightReadOnly: 3,
        }),
      ),
    ).toEqual({ type: "wait" });
  });

  it("stops read-only admissions at a ready implementer (S8)", () => {
    const decision = decideAdmission(
      snapshot({
        ready: ready(
          ["a", "read-only"],
          ["change", "exclusive"],
          ["b", "read-only"],
        ),
      }),
    );

    expect(admittedIds(decision)).toEqual(["a"]);
  });

  it("never overtakes an earlier implementer with a later one", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["first", "exclusive"], ["second", "exclusive"]),
          inFlightExclusive: 1,
        }),
      ),
    ).toEqual({ type: "wait" });
  });

  it("stops the batch when the next allowance would not fit", () => {
    const decision = decideAdmission(
      snapshot({
        ready: ready(
          ["a", "read-only"],
          ["b", "read-only"],
          ["c", "read-only"],
        ),
        availableTokens: 250,
      }),
    );

    expect(admittedIds(decision)).toEqual(["a", "b"]);
  });

  it("waits on a token shortage while in-flight reservations may release", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["a", "read-only"]),
          inFlightReadOnly: 2,
          availableTokens: 50,
        }),
      ),
    ).toEqual({ type: "wait" });
  });

  it("declares token exhaustion when nothing is in flight to release (F-10)", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["a", "read-only"]),
          availableTokens: 50,
        }),
      ),
    ).toEqual({ type: "exhaust", dimension: "tokens" });
  });

  it("declares token exhaustion for an unfunded implementer head", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["change", "exclusive"]),
          availableTokens: 50,
        }),
      ),
    ).toEqual({ type: "exhaust", dimension: "tokens" });
  });

  it("declares time exhaustion immediately, even with nodes in flight (F-11)", () => {
    expect(
      decideAdmission(
        snapshot({
          ready: ready(["a", "read-only"]),
          inFlightReadOnly: 2,
          nowMs: BASE.deadlineMs - BASE.allowance.timeoutMs + 1,
        }),
      ),
    ).toEqual({ type: "exhaust", dimension: "time" });
  });

  it("admits when a full timeout still fits before the deadline", () => {
    const decision = decideAdmission(
      snapshot({
        ready: ready(["a", "read-only"]),
        nowMs: BASE.deadlineMs - BASE.allowance.timeoutMs,
      }),
    );

    expect(admittedIds(decision)).toEqual(["a"]);
  });
});

describe("decideAdmission over random snapshots", () => {
  /** Mulberry32: deterministic seeds keep failures reproducible. */
  function randomSource(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
    };
  }

  it("never oversubscribes capacity or budget and keeps class-plan order", () => {
    const random = randomSource(0x5ca1ab1e);

    for (let caseIndex = 0; caseIndex < 300; caseIndex += 1) {
      const label = `case ${caseIndex}`;
      const maxReadOnly = 1 + Math.floor(random() * 4);
      const inFlightReadOnly = Math.floor(random() * (maxReadOnly + 2));
      const inFlightExclusive = random() < 0.1 ? 1 : 0;
      const maxTokens = 1 + Math.floor(random() * 100);
      const availableTokens = Math.floor(random() * maxTokens * 4);
      const timeoutMs = Math.floor(random() * 60_000);
      const deadlineMs = 1_000_000;
      // A fifth of the cases are already past the deadline.
      const nowMs = Math.floor(
        random() * (deadlineMs + (random() < 0.2 ? deadlineMs : 0)),
      );
      const readyNodes = Array.from(
        { length: Math.floor(random() * 7) },
        (_, index) => ({
          id: `n-${index}`,
          kind: (random() < 0.25 ? "exclusive" : "read-only") as DelegationKind,
        }),
      );
      const decision = decideAdmission({
        ready: readyNodes,
        inFlightReadOnly,
        inFlightExclusive,
        maxReadOnly,
        availableTokens,
        allowance: { maxTokens, timeoutMs },
        nowMs,
        deadlineMs,
      });

      const head = readyNodes[0];
      const timeFits = nowMs + timeoutMs <= deadlineMs;
      const nothingInFlight = inFlightReadOnly + inFlightExclusive === 0;

      switch (decision.type) {
        case "idle":
          expect(head, label).toBeUndefined();
          break;
        case "exhaust":
          if (decision.dimension === "time") {
            expect(timeFits, label).toBe(false);
          } else {
            expect(timeFits, label).toBe(true);
            expect(availableTokens, label).toBeLessThan(maxTokens);
            expect(nothingInFlight, label).toBe(true);
          }
          break;
        case "wait":
          // A wait is only legal when some gate actually blocks the head.
          if (head !== undefined && timeFits) {
            if (head.kind === "exclusive") {
              expect(
                !nothingInFlight || availableTokens < maxTokens,
                label,
              ).toBe(true);
            } else {
              expect(
                inFlightExclusive > 0 ||
                  inFlightReadOnly >= maxReadOnly ||
                  availableTokens < maxTokens,
                label,
              ).toBe(true);
            }
          }
          break;
        case "admit": {
          expect(head, label).toBeDefined();
          expect(timeFits, label).toBe(true);
          expect(decision.nodeIds.length, label).toBeGreaterThan(0);
          // Admitted ids are a plan-order prefix of the ready list.
          decision.nodeIds.forEach((id, position) => {
            expect(id, label).toBe(readyNodes[position]?.id);
            expect(readyNodes[position]?.kind, label).toBe(decision.kind);
          });
          expect(
            availableTokens - decision.nodeIds.length * maxTokens,
            label,
          ).toBeGreaterThanOrEqual(0);

          if (decision.kind === "exclusive") {
            expect(decision.nodeIds, label).toEqual([head?.id]);
            expect(nothingInFlight, label).toBe(true);
          } else {
            expect(head?.kind, label).toBe("read-only");
            expect(inFlightExclusive, label).toBe(0);
            expect(
              inFlightReadOnly + decision.nodeIds.length,
              label,
            ).toBeLessThanOrEqual(maxReadOnly);
            // Admissions stop at the first implementer, a full capacity, or a
            // next allowance the graph cannot fund.
            const next = readyNodes[decision.nodeIds.length];
            if (next !== undefined && next.kind === "read-only") {
              const capacityFull =
                inFlightReadOnly + decision.nodeIds.length === maxReadOnly;
              const fundsShort =
                availableTokens - decision.nodeIds.length * maxTokens <
                maxTokens;
              expect(capacityFull || fundsShort, label).toBe(true);
            }
          }
          break;
        }
      }

      // An otherwise admissible head is never left waiting.
      if (
        head !== undefined &&
        timeFits &&
        (decision.type === "wait" || decision.type === "idle")
      ) {
        const blocked =
          head.kind === "exclusive"
            ? !nothingInFlight || availableTokens < maxTokens
            : inFlightExclusive > 0 ||
              inFlightReadOnly >= maxReadOnly ||
              availableTokens < maxTokens;
        expect(blocked, label).toBe(true);
      }
    }
  });
});
