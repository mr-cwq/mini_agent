import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { MAX_PROVIDER_CREDENTIAL_BYTES } from "@mini-agent/providers";
import { describe, expect, it } from "vitest";
import {
  createProcessProviderCliInput,
  ProviderBoundedInputError,
  ProviderCredentialInputError,
} from "./provider-input.js";

class FakeTtyStream extends EventEmitter {
  readonly isTTY = true;
  readonly rawModes: boolean[] = [];
  resumed = 0;
  paused = 0;

  setRawMode(mode: boolean): void {
    this.rawModes.push(mode);
  }

  resume(): this {
    this.resumed += 1;
    return this;
  }

  pause(): this {
    this.paused += 1;
    return this;
  }
}

function pipeInput(): PassThrough & { isTTY?: boolean } {
  const stream = new PassThrough();
  Object.defineProperty(stream, "isTTY", {
    value: false,
    configurable: true,
  });
  return stream as PassThrough & { isTTY?: boolean };
}

describe("process provider CLI input", () => {
  it("reads piped stdin without prompting and enforces the byte bound", async () => {
    const prompts: string[] = [];
    const stream = pipeInput();
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: (text) => prompts.push(text),
    });
    expect(input.isTTY).toBe(false);

    const pending = input.readSecret("prompt: ");
    stream.write("secret-value\n");
    stream.end();
    await expect(pending).resolves.toBe("secret-value\n");
    expect(prompts).toEqual([]);

    const oversized = pipeInput();
    const bounded = createProcessProviderCliInput({
      stdin: oversized as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const failed = bounded.readSecret("prompt: ");
    oversized.write(Buffer.alloc(MAX_PROVIDER_CREDENTIAL_BYTES + 1, "x"));
    const error = await failed.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderCredentialInputError);
    expect((error as ProviderCredentialInputError).code).toBe("too_long");
  });

  it("reads bounded UTF-8 stdin for batch-style text input", async () => {
    const stream = pipeInput();
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const pending = input.readStdin(32);
    const bytes = Buffer.from("秘密", "utf8");
    stream.write(bytes.subarray(0, 2));
    stream.write(bytes.subarray(2));
    stream.end();
    await expect(pending).resolves.toBe("秘密");

    const exactlyBounded = pipeInput();
    const boundedInput = createProcessProviderCliInput({
      stdin: exactlyBounded as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const exact = boundedInput.readStdin(5);
    exactlyBounded.end("hello");
    await expect(exact).resolves.toBe("hello");

    const empty = pipeInput();
    const emptyInput = createProcessProviderCliInput({
      stdin: empty as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const emptyPending = emptyInput.readStdin(5);
    empty.end();
    await expect(emptyPending).resolves.toBe("");
  });

  it("fails closed on oversized, invalid UTF-8, or closed stdin", async () => {
    const oversized = pipeInput();
    const oversizedInput = createProcessProviderCliInput({
      stdin: oversized as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const tooLong = oversizedInput.readStdin(4);
    oversized.write(Buffer.alloc(5, "x"));
    const overflow = await tooLong.catch((error: unknown) => error);
    expect(overflow).toBeInstanceOf(ProviderBoundedInputError);
    expect(overflow).toMatchObject({ code: "too_long", maxBytes: 4 });

    const invalid = pipeInput();
    const invalidInput = createProcessProviderCliInput({
      stdin: invalid as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const invalidPending = invalidInput.readStdin(8);
    invalid.end(Buffer.from([0xff, 0xfe]));
    const encoding = await invalidPending.catch((error: unknown) => error);
    expect(encoding).toBeInstanceOf(ProviderBoundedInputError);
    expect(encoding).toMatchObject({ code: "invalid_utf8" });

    const closed = pipeInput();
    const closedInput = createProcessProviderCliInput({
      stdin: closed as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const closedPending = closedInput.readStdin(8);
    closed.destroy(new Error("broken pipe"));
    const failure = await closedPending.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderBoundedInputError);
    expect(failure).toMatchObject({ code: "closed" });
  });

  it("reports closed piped input clearly", async () => {
    const stream = pipeInput();
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const pending = input.readSecret("prompt: ");
    stream.destroy(new Error("broken pipe"));
    await expect(pending).rejects.toMatchObject({ code: "closed" });
  });

  it("reads hidden TTY input, supports editing, and restores raw mode", async () => {
    const stream = new FakeTtyStream();
    const prompts: string[] = [];
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: (text) => prompts.push(text),
    });
    expect(input.isTTY).toBe(true);

    const pending = input.readSecret('Enter credential for "main": ');
    expect(prompts).toEqual(['Enter credential for "main": ']);
    expect(stream.rawModes).toEqual([true]);

    stream.emit("data", Buffer.from("secr"));
    stream.emit("data", Buffer.from("etx"));
    stream.emit("data", Buffer.from("\u007f"));
    stream.emit("data", Buffer.from("-value\r"));
    await expect(pending).resolves.toBe("secret-value");

    expect(stream.rawModes).toEqual([true, false]);
    expect(prompts.join("")).not.toContain("secret-value");
    expect(prompts).toContain("\n");
    expect(stream.paused).toBeGreaterThan(0);
  });

  it("cancels TTY input on Ctrl+C and Ctrl+D, and bounds TTY input", async () => {
    const cancelStream = new FakeTtyStream();
    const cancelInput = createProcessProviderCliInput({
      stdin: cancelStream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const cancelled = cancelInput.readSecret("prompt: ");
    cancelStream.emit("data", Buffer.from("\u0003"));
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    expect(cancelStream.rawModes).toEqual([true, false]);

    const eofStream = new FakeTtyStream();
    const eofInput = createProcessProviderCliInput({
      stdin: eofStream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const eof = eofInput.readSecret("prompt: ");
    eofStream.emit("data", Buffer.from("\u0004"));
    await expect(eof).rejects.toMatchObject({ code: "cancelled" });

    const longStream = new FakeTtyStream();
    const longInput = createProcessProviderCliInput({
      stdin: longStream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const tooLong = longInput.readSecret("prompt: ");
    longStream.emit(
      "data",
      Buffer.alloc(MAX_PROVIDER_CREDENTIAL_BYTES + 1, "x"),
    );
    await expect(tooLong).rejects.toMatchObject({ code: "too_long" });
    expect(longStream.rawModes).toEqual([true, false]);
  });

  it("decodes split multibyte TTY input and preserves control characters for validation", async () => {
    const stream = new FakeTtyStream();
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const pending = input.readSecret("prompt: ");
    const bytes = Buffer.from("秘密", "utf8");
    stream.emit("data", bytes.subarray(0, 1));
    stream.emit("data", bytes.subarray(1, 2));
    stream.emit(
      "data",
      Buffer.concat([bytes.subarray(2), Buffer.from("\t\r", "utf8")]),
    );
    await expect(pending).resolves.toBe("秘密\t");
  });

  it("reports closed TTY input without leaking the entered buffer", async () => {
    const stream = new FakeTtyStream();
    const input = createProcessProviderCliInput({
      stdin: stream as unknown as NodeJS.ReadStream,
      writePrompt: () => undefined,
    });
    const pending = input.readSecret("prompt: ");
    stream.emit("data", Buffer.from("part"));
    stream.emit("end");
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "closed" });
    expect((error as Error).message).not.toContain("part");
  });
});
