import { MiniAgentError } from "../errors.js";
import {
  type GraphRecord,
  type GraphRecordBody,
  type GraphRecordSink,
  RECORD_VERSION,
} from "./records.js";
import { truncateCodePoints } from "./text.js";

const MAX_ERROR_CODE_POINTS = 1_000;

/**
 * Raised when a durable graph record could not be appended. The session is
 * non-durable from this point on: the graph stops admitting work, appends
 * nothing further, and surfaces this error instead of a Graph result.
 */
export class SessionNotDurableError extends MiniAgentError {
  readonly code = "session_not_durable" as const;
  readonly planId: string;

  constructor(message: string, planId: string, options?: { cause?: unknown }) {
    super(message, options);
    this.planId = planId;
  }
}

/** The clock a recorder needs; ordering uses `graphSeq`, not timestamps. */
export interface RecordClock {
  nowIso(): string;
}

export interface GraphRecorderOptions {
  planId: string;
  clock: RecordClock;
  sink?: GraphRecordSink;
  /** 1 for the original graph run; resume passes the new attempt number. */
  graphAttempt?: number;
  /** The next `graphSeq`; resume continues after the last durable record. */
  nextGraphSeq?: number;
}

/**
 * Durable per-plan recorder: stamps and awaits every record in commit order.
 * One failed append is sticky — the session is non-durable, so no later record
 * is attempted and every call rejects with the same error.
 */
export class GraphRecorder {
  readonly planId: string;
  readonly graphAttempt: number;
  private readonly clock: RecordClock;
  private readonly sink: GraphRecordSink | undefined;
  private seq: number;
  private chain: Promise<void> = Promise.resolve();
  private failure: SessionNotDurableError | undefined;

  constructor(options: GraphRecorderOptions) {
    const graphAttempt = options.graphAttempt ?? 1;
    const nextGraphSeq = options.nextGraphSeq ?? 1;
    if (!Number.isInteger(graphAttempt) || graphAttempt < 1) {
      throw new RangeError("graphAttempt must be a positive integer.");
    }
    if (!Number.isInteger(nextGraphSeq) || nextGraphSeq < 1) {
      throw new RangeError("nextGraphSeq must be a positive integer.");
    }
    this.planId = options.planId;
    this.graphAttempt = graphAttempt;
    this.clock = options.clock;
    this.sink = options.sink;
    this.seq = nextGraphSeq;
  }

  /**
   * Stamps one record in commit order and returns it. With a sink the promise
   * resolves only after the durable append succeeds; without a sink the
   * in-memory sequencer still assigns contiguous `graphSeq` and `at`.
   */
  record(body: GraphRecordBody): Promise<GraphRecord> {
    const run = async (): Promise<GraphRecord> => {
      if (this.failure) {
        throw this.failure;
      }

      const graphSeq = this.seq;
      const record: GraphRecord = {
        recordVersion: RECORD_VERSION,
        planId: this.planId,
        graphAttempt: this.graphAttempt,
        graphSeq,
        at: this.clock.nowIso(),
        ...body,
      } as GraphRecord;

      if (this.sink) {
        try {
          await this.sink(record);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          this.failure = new SessionNotDurableError(
            truncateCodePoints(
              `Recording delegation graph ${this.planId} failed; the session is not durable: ${detail}`,
              MAX_ERROR_CODE_POINTS,
            ),
            this.planId,
            { cause: error },
          );
          throw this.failure;
        }
      }
      this.seq = graphSeq + 1;
      return record;
    };

    const result = this.chain.then(run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
