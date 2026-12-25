import process from "node:process";
import { StringDecoder } from "node:string_decoder";
import { MAX_PROVIDER_CREDENTIAL_BYTES } from "@mini-agent/providers";

export type ProviderCredentialInputErrorCode =
  "too_long" | "cancelled" | "closed";

/** Typed local input failure; messages never include entered bytes. */
export class ProviderCredentialInputError extends Error {
  readonly code: ProviderCredentialInputErrorCode;

  constructor(code: ProviderCredentialInputErrorCode, message: string) {
    super(message);
    this.name = "ProviderCredentialInputError";
    this.code = code;
  }
}

export type ProviderTextInputErrorCode =
  "too_large" | "invalid_utf8" | "closed";

/** Typed local failure from bounded non-secret stdin text reads. */
export class ProviderTextInputError extends Error {
  readonly code: ProviderTextInputErrorCode;

  constructor(code: ProviderTextInputErrorCode, message: string) {
    super(message);
    this.name = "ProviderTextInputError";
    this.code = code;
  }
}

/** Input port used by provider CLI commands that read stdin. */
export interface ProviderCliInput {
  readonly isTTY: boolean;
  /**
   * Reads one credential value. Piped stdin ends at EOF; TTY input is hidden,
   * prompts on the configured writer, and ends on Enter. Does not trim.
   */
  readSecret(prompt: string): Promise<string>;
  /**
   * Reads UTF-8 text from stdin up to `maxBytes`, ending at EOF. Oversized and
   * invalid UTF-8 input fail without returning partial content.
   */
  readText(maxBytes: number): Promise<string>;
}

export interface CreateProcessProviderCliInputOptions {
  stdin?: NodeJS.ReadStream;
  /** Writes the TTY prompt (defaults to process.stderr). */
  writePrompt?: (text: string) => void;
  isTTY?: boolean;
}

function readPipedSecret(stdin: NodeJS.ReadStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onClose);
      stdin.removeListener("error", onError);
    };
    const fail = (error: ProviderCredentialInputError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      stdin.pause();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes + buffer.length > MAX_PROVIDER_CREDENTIAL_BYTES) {
        fail(
          new ProviderCredentialInputError(
            "too_long",
            `Credential input exceeds the ${MAX_PROVIDER_CREDENTIAL_BYTES}-byte limit.`,
          ),
        );
        return;
      }
      chunks.push(buffer);
      totalBytes += buffer.length;
    };
    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onClose = (): void => {
      fail(
        new ProviderCredentialInputError(
          "closed",
          "Credential input closed before a value was received.",
        ),
      );
    };
    const onError = (): void => {
      fail(
        new ProviderCredentialInputError(
          "closed",
          "Failed to read credential input.",
        ),
      );
    };

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("close", onClose);
    stdin.once("error", onError);
    stdin.resume();
  });
}

function readBoundedText(
  stdin: NodeJS.ReadStream,
  maxBytes: number,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return Promise.reject(
      new RangeError("Bounded read limit must be a non-negative safe integer."),
    );
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onClose);
      stdin.removeListener("error", onError);
    };
    const fail = (error: ProviderTextInputError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      stdin.pause();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes + buffer.length > maxBytes) {
        fail(
          new ProviderTextInputError(
            "too_large",
            `Input exceeds the ${maxBytes}-byte limit.`,
          ),
        );
        return;
      }
      chunks.push(buffer);
      totalBytes += buffer.length;
    };
    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(chunks),
        );
        resolve(text);
      } catch {
        reject(
          new ProviderTextInputError(
            "invalid_utf8",
            "Input is not valid UTF-8.",
          ),
        );
      }
    };
    const onClose = (): void => {
      fail(
        new ProviderTextInputError(
          "closed",
          "Input closed before it was fully read.",
        ),
      );
    };
    const onError = (): void => {
      fail(new ProviderTextInputError("closed", "Failed to read text input."));
    };

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("close", onClose);
    stdin.once("error", onError);
    stdin.resume();
  });
}

function readHiddenTtySecret(
  stdin: NodeJS.ReadStream,
  writePrompt: (text: string) => void,
  prompt: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    writePrompt(prompt);
    const characters: string[] = [];
    let totalBytes = 0;
    let settled = false;
    const decoder = new StringDecoder("utf8");
    const hadRawMode = typeof stdin.setRawMode === "function";

    const cleanup = (): void => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onEnd);
      stdin.removeListener("error", onError);
      if (hadRawMode) {
        try {
          stdin.setRawMode?.(false);
        } catch {
          // Restoring terminal mode is best effort during teardown.
        }
      }
      stdin.pause();
    };
    const fail = (
      code: ProviderCredentialInputErrorCode,
      message: string,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new ProviderCredentialInputError(code, message));
    };
    const finish = (value: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      writePrompt("\n");
      resolve(value);
    };
    const pushCharacter = (character: string): boolean => {
      const size = Buffer.byteLength(character, "utf8");
      if (totalBytes + size > MAX_PROVIDER_CREDENTIAL_BYTES) {
        fail(
          "too_long",
          `Credential input exceeds the ${MAX_PROVIDER_CREDENTIAL_BYTES}-byte limit.`,
        );
        return false;
      }
      characters.push(character);
      totalBytes += size;
      return true;
    };
    const processText = (text: string): boolean => {
      for (const character of text) {
        if (character === "\u0003") {
          fail("cancelled", "Credential input cancelled.");
          return true;
        }
        if (character === "\u0004") {
          if (characters.length === 0) {
            fail("cancelled", "Credential input cancelled.");
            return true;
          }
          finish(characters.join(""));
          return true;
        }
        if (character === "\r" || character === "\n") {
          const pending = decoder.end();
          for (const tail of pending) {
            if (!pushCharacter(tail)) {
              return true;
            }
          }
          finish(characters.join(""));
          return true;
        }
        if (character === "\u007f" || character === "\b") {
          const removed = characters.pop();
          if (removed !== undefined) {
            totalBytes -= Buffer.byteLength(removed, "utf8");
          }
          continue;
        }
        if (!pushCharacter(character)) {
          return true;
        }
      }
      return false;
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      processText(decoder.write(buffer));
    };
    const onEnd = (): void => {
      fail("closed", "Credential input closed before a value was received.");
    };
    const onError = (): void => {
      fail("closed", "Failed to read credential input.");
    };

    if (hadRawMode) {
      try {
        stdin.setRawMode?.(true);
      } catch {
        fail("closed", "Unable to read hidden terminal input.");
        return;
      }
    }
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("close", onEnd);
    stdin.once("error", onError);
    stdin.resume();
  });
}

/** Builds the Node process input port with optional test seams. */
export function createProcessProviderCliInput(
  options: CreateProcessProviderCliInputOptions = {},
): ProviderCliInput {
  const stdin = options.stdin ?? process.stdin;
  const writePrompt =
    options.writePrompt ??
    ((text: string): void => {
      process.stderr.write(text);
    });
  const isTTY = options.isTTY ?? Boolean(stdin.isTTY);
  return {
    isTTY,
    readSecret(prompt: string): Promise<string> {
      return isTTY
        ? readHiddenTtySecret(stdin, writePrompt, prompt)
        : readPipedSecret(stdin);
    },
    readText(maxBytes: number): Promise<string> {
      return readBoundedText(stdin, maxBytes);
    },
  };
}
