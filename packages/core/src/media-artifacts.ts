import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { MiniAgentError } from "./errors.js";
import { MAX_MEDIA_ITEM_BYTES } from "./limits.js";
import { ensurePrivateDirectory } from "./private-dir.js";
import {
  ARTIFACT_SHA256_PATTERN,
  type ArtifactMediaSource,
  artifactMediaSourceSchema,
  base64DecodedByteLength,
  type ContentPart,
  decodeBase64Strict,
  type InlineMediaSource,
  isMediaContentPart,
  type MediaContentPart,
  type MediaSource,
  type Message,
  mediaSourceByteLength,
  mediaTypeSchema,
  messageSchema,
} from "./provider-schemas.js";

export type MediaArtifactErrorCode =
  | "invalid_path"
  | "invalid_media_type"
  | "invalid_base64"
  | "invalid_source"
  | "invalid_message"
  | "media_too_large"
  | "missing"
  | "not_regular_file"
  | "symlink"
  | "hash_mismatch"
  | "size_mismatch"
  | "io_error";

/** Fail-closed error for media artifact reads, writes, and hydration. */
export class MediaArtifactError extends MiniAgentError {
  readonly code: MediaArtifactErrorCode;

  constructor(
    code: MediaArtifactErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.code = code;
  }
}

export interface MediaArtifactStoreOptions {
  readonly workspaceRoot: string;
}

/** Hash bytes with SHA-256 and return lowercase hex. */
export function hashMediaBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function mediaArtifactRelativePath(sha256: string): string {
  assertSafeArtifactSha256(sha256);
  return `.mini-agent/artifacts/${sha256}`;
}

export function mediaArtifactDirectory(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mini-agent", "artifacts");
}

export function mediaArtifactPath(
  workspaceRoot: string,
  sha256: string,
): string {
  assertSafeArtifactSha256(sha256);
  return path.join(mediaArtifactDirectory(workspaceRoot), sha256);
}

function assertSafeArtifactSha256(sha256: string): void {
  if (sha256.length !== 64 || !ARTIFACT_SHA256_PATTERN.test(sha256)) {
    throw new MediaArtifactError(
      "invalid_path",
      `Unsafe media artifact hash: ${JSON.stringify(sha256)}.`,
    );
  }
}

function assertValidMediaType(mediaType: string): void {
  const parsed = mediaTypeSchema.safeParse(mediaType);
  if (!parsed.success) {
    throw new MediaArtifactError(
      "invalid_media_type",
      `Invalid media type: ${JSON.stringify(mediaType)}.`,
    );
  }
}

function errorCodeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function ensureSafeDirectory(
  directory: string,
  create: boolean,
): Promise<void> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(directory);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") {
      throw new MediaArtifactError(
        "io_error",
        `Unable to inspect media artifact directory ${directory}: ${
          error instanceof Error ? error.message : String(error)
        }.`,
        { cause: error },
      );
    }
    if (!create) {
      throw new MediaArtifactError(
        "missing",
        `Media artifact directory not found: ${directory}.`,
      );
    }
    await ensurePrivateDirectory(directory);
    info = await lstat(directory);
  }

  if (info.isSymbolicLink()) {
    throw new MediaArtifactError(
      "symlink",
      `Refusing symlinked media artifact directory: ${directory}.`,
    );
  }
  if (!info.isDirectory()) {
    throw new MediaArtifactError(
      "not_regular_file",
      `Media artifact path is not a directory: ${directory}.`,
    );
  }
}

async function artifactDirectory(
  workspaceRoot: string,
  create: boolean,
): Promise<string> {
  const root = path.resolve(workspaceRoot);
  const state = path.join(root, ".mini-agent");
  const artifacts = path.join(state, "artifacts");
  await ensureSafeDirectory(state, create);
  await ensureSafeDirectory(artifacts, create);
  return artifacts;
}

interface FileInspection {
  readonly kind: "missing" | "valid";
}

async function inspectExistingArtifact(
  target: string,
  expectedSha256: string,
  expectedBytes: number,
): Promise<FileInspection> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(target);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return { kind: "missing" };
    }
    throw new MediaArtifactError(
      "io_error",
      `Unable to inspect media artifact ${target}: ${
        error instanceof Error ? error.message : String(error)
      }.`,
      { cause: error },
    );
  }
  if (info.isSymbolicLink()) {
    throw new MediaArtifactError(
      "symlink",
      `Refusing symlinked media artifact: ${target}.`,
    );
  }
  if (!info.isFile()) {
    throw new MediaArtifactError(
      "not_regular_file",
      `Media artifact is not a regular file: ${target}.`,
    );
  }
  if (info.size > MAX_MEDIA_ITEM_BYTES) {
    throw new MediaArtifactError(
      "media_too_large",
      `Media artifact exceeds ${MAX_MEDIA_ITEM_BYTES} bytes: ${target}.`,
    );
  }
  const bytes = await readFile(target);
  if (bytes.byteLength > MAX_MEDIA_ITEM_BYTES) {
    throw new MediaArtifactError(
      "media_too_large",
      `Media artifact exceeds ${MAX_MEDIA_ITEM_BYTES} bytes: ${target}.`,
    );
  }
  if (hashMediaBytes(bytes) !== expectedSha256) {
    throw new MediaArtifactError(
      "hash_mismatch",
      `Existing media artifact does not match its content hash: ${target}.`,
    );
  }
  if (bytes.byteLength !== expectedBytes) {
    throw new MediaArtifactError(
      "size_mismatch",
      `Existing media artifact has ${bytes.byteLength} bytes, expected ${expectedBytes}: ${target}.`,
    );
  }
  return { kind: "valid" };
}

const pendingArtifactWrites = new Map<string, Promise<void>>();

async function withArtifactWriteLock<T>(
  target: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = pendingArtifactWrites.get(target) ?? Promise.resolve();
  const run = previous.then(operation);
  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  pendingArtifactWrites.set(target, tracked);
  try {
    return await run;
  } finally {
    if (pendingArtifactWrites.get(target) === tracked) {
      pendingArtifactWrites.delete(target);
    }
  }
}

/**
 * Content-addressed private artifact store rooted at
 * `<workspaceRoot>/.mini-agent/artifacts/<sha256>`. Writes are atomic,
 * deduplicated, hash-verified, and private; reads fail closed on unsafe paths,
 * symlinks, non-regular files, missing/corrupt content, and cap overflow.
 */
export class MediaArtifactStore {
  readonly workspaceRoot: string;
  readonly directory: string;

  constructor(options: MediaArtifactStoreOptions | string) {
    const root = typeof options === "string" ? options : options.workspaceRoot;
    if (typeof root !== "string" || root.trim() === "") {
      throw new MediaArtifactError(
        "invalid_path",
        "Media artifact store requires a workspace root.",
      );
    }
    this.workspaceRoot = path.resolve(root);
    this.directory = mediaArtifactDirectory(this.workspaceRoot);
  }

  static forWorkspace(workspaceRoot: string): MediaArtifactStore {
    return new MediaArtifactStore(workspaceRoot);
  }

  artifactPath(sha256: string): string {
    return mediaArtifactPath(this.workspaceRoot, sha256);
  }

  async put(
    input: string | Uint8Array,
    mediaType: string,
  ): Promise<ArtifactMediaSource> {
    if (input instanceof Uint8Array) {
      return this.putBytes(input, mediaType);
    }
    assertValidMediaType(mediaType);
    const decodedLength = base64DecodedByteLength(input);
    if (decodedLength === undefined) {
      throw new MediaArtifactError(
        "invalid_base64",
        "Inline media payload is not valid base64.",
      );
    }
    if (decodedLength > MAX_MEDIA_ITEM_BYTES) {
      throw new MediaArtifactError(
        "media_too_large",
        `Media item exceeds ${MAX_MEDIA_ITEM_BYTES} bytes.`,
      );
    }
    const bytes = decodeBase64Strict(input);
    if (bytes === undefined) {
      throw new MediaArtifactError(
        "invalid_base64",
        "Inline media payload is not valid base64.",
      );
    }
    return this.putBytes(bytes, mediaType);
  }

  async write(
    input: string | Uint8Array,
    mediaType: string,
  ): Promise<ArtifactMediaSource> {
    return this.put(input, mediaType);
  }

  async writeBytes(
    bytes: Uint8Array,
    mediaType: string,
  ): Promise<ArtifactMediaSource> {
    return this.putBytes(bytes, mediaType);
  }

  async putBytes(
    bytes: Uint8Array,
    mediaType: string,
  ): Promise<ArtifactMediaSource> {
    assertValidMediaType(mediaType);
    if (bytes.byteLength > MAX_MEDIA_ITEM_BYTES) {
      throw new MediaArtifactError(
        "media_too_large",
        `Media item exceeds ${MAX_MEDIA_ITEM_BYTES} bytes.`,
      );
    }
    const sha256 = hashMediaBytes(bytes);
    const directory = await artifactDirectory(this.workspaceRoot, true);
    const target = path.join(directory, sha256);

    return withArtifactWriteLock(target, async () => {
      const existing = await inspectExistingArtifact(
        target,
        sha256,
        bytes.byteLength,
      );
      if (existing.kind === "valid") {
        return {
          type: "artifact",
          sha256,
          mediaType,
          bytes: bytes.byteLength,
        };
      }

      const temporary = path.join(directory, `.${sha256}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
        await chmod(temporary, 0o600).catch(() => undefined);
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        const raced = await inspectExistingArtifact(
          target,
          sha256,
          bytes.byteLength,
        ).catch(() => undefined);
        if (raced?.kind === "valid") {
          return {
            type: "artifact",
            sha256,
            mediaType,
            bytes: bytes.byteLength,
          };
        }
        throw new MediaArtifactError(
          "io_error",
          `Unable to write media artifact ${target}: ${
            error instanceof Error ? error.message : String(error)
          }.`,
          { cause: error },
        );
      }

      return {
        type: "artifact",
        sha256,
        mediaType,
        bytes: bytes.byteLength,
      };
    });
  }

  async read(sha256: string): Promise<Buffer> {
    assertSafeArtifactSha256(sha256);
    const directory = await artifactDirectory(this.workspaceRoot, false);
    return readArtifactFile(path.join(directory, sha256), sha256);
  }

  async readBytes(sha256: string): Promise<Buffer> {
    return this.read(sha256);
  }

  async get(sha256: string): Promise<Buffer> {
    return this.read(sha256);
  }

  async readInline(source: ArtifactMediaSource): Promise<InlineMediaSource> {
    const parsed = artifactMediaSourceSchema.safeParse(source);
    if (!parsed.success) {
      throw new MediaArtifactError(
        "invalid_source",
        `Invalid artifact media source: ${describeSchemaIssues(parsed.error.issues)}.`,
      );
    }
    const bytes = await this.read(parsed.data.sha256);
    if (bytes.byteLength !== parsed.data.bytes) {
      throw new MediaArtifactError(
        "size_mismatch",
        `Media artifact ${parsed.data.sha256} has ${bytes.byteLength} bytes, expected ${parsed.data.bytes}.`,
      );
    }
    return {
      type: "inline",
      base64: bytes.toString("base64"),
      mediaType: parsed.data.mediaType,
      bytes: bytes.byteLength,
    };
  }

  async hydrateSource(source: MediaSource): Promise<MediaSource> {
    if (source.type === "artifact") {
      return this.readInline(source);
    }
    return source;
  }

  async hydrate(source: MediaSource): Promise<MediaSource> {
    return this.hydrateSource(source);
  }

  async resolve(source: MediaSource): Promise<MediaSource> {
    return this.hydrateSource(source);
  }

  async externalize(message: Message): Promise<Message> {
    return this.externalizeMessage(message);
  }

  async externalizeMessage(message: Message): Promise<Message> {
    assertValidMessage(message);
    const parts = await Promise.all(
      message.parts.map((part) => this.externalizePart(part)),
    );
    const changed = parts.some((part, index) => part !== message.parts[index]);
    return changed ? { ...message, parts } : message;
  }

  async externalizeMessages(messages: Message[]): Promise<Message[]> {
    return Promise.all(
      messages.map((message) => this.externalizeMessage(message)),
    );
  }

  async hydrateMessage(message: Message): Promise<Message> {
    assertValidMessage(message);
    const parts = await Promise.all(
      message.parts.map((part) => this.hydratePart(part)),
    );
    const changed = parts.some((part, index) => part !== message.parts[index]);
    return changed ? { ...message, parts } : message;
  }

  async hydrateMessages(messages: Message[]): Promise<Message[]> {
    return Promise.all(messages.map((message) => this.hydrateMessage(message)));
  }

  async materializeMessage(message: Message): Promise<Message> {
    return this.hydrateMessage(message);
  }

  async materializeMessages(messages: Message[]): Promise<Message[]> {
    return this.hydrateMessages(messages);
  }

  private async externalizePart(part: ContentPart): Promise<ContentPart> {
    if (isMediaContentPart(part)) {
      if (part.source.type !== "inline") {
        return part;
      }
      const inlinePayload =
        part.source.base64 ?? (part.source as { data?: string }).data;
      if (inlinePayload === undefined) {
        throw new MediaArtifactError(
          "invalid_source",
          "Inline media source is missing its base64 payload.",
        );
      }
      const ref = await this.put(inlinePayload, part.source.mediaType);
      if (ref.bytes !== part.source.bytes) {
        throw new MediaArtifactError(
          "size_mismatch",
          "Inline media byte count changed while externalizing.",
        );
      }
      return { ...part, source: ref };
    }
    if (part.type === "tool_result" && part.attachments !== undefined) {
      const attachments = await Promise.all(
        part.attachments.map((attachment) => this.externalizePart(attachment)),
      );
      const changed = attachments.some(
        (attachment, index) => attachment !== part.attachments?.[index],
      );
      return changed
        ? { ...part, attachments: attachments as MediaContentPart[] }
        : part;
    }
    return part;
  }

  private async hydratePart(part: ContentPart): Promise<ContentPart> {
    if (isMediaContentPart(part)) {
      if (part.source.type !== "artifact") {
        return part;
      }
      const inline = await this.readInline(part.source);
      return { ...part, source: inline };
    }
    if (part.type === "tool_result" && part.attachments !== undefined) {
      const attachments = await Promise.all(
        part.attachments.map((attachment) => this.hydratePart(attachment)),
      );
      const changed = attachments.some(
        (attachment, index) => attachment !== part.attachments?.[index],
      );
      return changed
        ? { ...part, attachments: attachments as MediaContentPart[] }
        : part;
    }
    return part;
  }
}

async function readArtifactFile(
  target: string,
  expectedSha256: string,
): Promise<Buffer> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(target);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      throw new MediaArtifactError(
        "missing",
        `Media artifact not found: ${expectedSha256}.`,
      );
    }
    throw new MediaArtifactError(
      "io_error",
      `Unable to inspect media artifact ${target}: ${
        error instanceof Error ? error.message : String(error)
      }.`,
      { cause: error },
    );
  }
  if (info.isSymbolicLink()) {
    throw new MediaArtifactError(
      "symlink",
      `Refusing symlinked media artifact: ${target}.`,
    );
  }
  if (!info.isFile()) {
    throw new MediaArtifactError(
      "not_regular_file",
      `Media artifact is not a regular file: ${target}.`,
    );
  }
  if (info.size > MAX_MEDIA_ITEM_BYTES) {
    throw new MediaArtifactError(
      "media_too_large",
      `Media artifact exceeds ${MAX_MEDIA_ITEM_BYTES} bytes: ${expectedSha256}.`,
    );
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(target);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      throw new MediaArtifactError(
        "missing",
        `Media artifact not found: ${expectedSha256}.`,
      );
    }
    throw new MediaArtifactError(
      "io_error",
      `Unable to read media artifact ${target}: ${
        error instanceof Error ? error.message : String(error)
      }.`,
      { cause: error },
    );
  }
  if (bytes.byteLength > MAX_MEDIA_ITEM_BYTES) {
    throw new MediaArtifactError(
      "media_too_large",
      `Media artifact exceeds ${MAX_MEDIA_ITEM_BYTES} bytes: ${expectedSha256}.`,
    );
  }
  if (hashMediaBytes(bytes) !== expectedSha256) {
    throw new MediaArtifactError(
      "hash_mismatch",
      `Media artifact does not match its content hash: ${expectedSha256}.`,
    );
  }
  return bytes;
}

function assertValidMessage(message: Message): void {
  const parsed = messageSchema.safeParse(message);
  if (!parsed.success) {
    throw new MediaArtifactError(
      "invalid_message",
      `Invalid media message: ${describeSchemaIssues(parsed.error.issues)}.`,
    );
  }
}

function describeSchemaIssues(
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>,
): string {
  return issues
    .map((issue) => {
      const location = issue.path.map(String).join(".");
      return `${location === "" ? "(root)" : location}: ${issue.message}`;
    })
    .join("; ");
}

/** Safe plain-text placeholder for a media part; never includes raw bytes or URLs. */
export function describeMediaPart(part: MediaContentPart): string {
  const mediaType = part.source.mediaType;
  const bytes =
    part.source.type === "inline" || part.source.type === "artifact"
      ? part.source.bytes
      : undefined;
  const pieces: string[] = [part.type];
  if (mediaType !== undefined && mediaType !== "") {
    pieces.push(mediaType);
  }
  if (bytes !== undefined) {
    pieces.push(`${bytes} bytes`);
  }
  return `[${pieces.join(" ")}]`;
}

export const mediaPartPlaceholder = describeMediaPart;

export function createMediaArtifactStore(
  workspaceRoot: string,
): MediaArtifactStore {
  return new MediaArtifactStore(workspaceRoot);
}

export async function writeMediaArtifact(
  workspaceRoot: string,
  input: string | Uint8Array,
  mediaType: string,
): Promise<ArtifactMediaSource> {
  return new MediaArtifactStore(workspaceRoot).put(input, mediaType);
}

export const putMediaArtifact = writeMediaArtifact;
export const storeMediaArtifact = writeMediaArtifact;

export async function writeMediaArtifactBytes(
  workspaceRoot: string,
  bytes: Uint8Array,
  mediaType: string,
): Promise<ArtifactMediaSource> {
  return new MediaArtifactStore(workspaceRoot).putBytes(bytes, mediaType);
}

export async function readMediaArtifact(
  workspaceRoot: string,
  sha256: string,
): Promise<Buffer> {
  return new MediaArtifactStore(workspaceRoot).read(sha256);
}

export const loadMediaArtifact = readMediaArtifact;

export async function externalizeMessageMedia(
  workspaceRoot: string,
  message: Message,
): Promise<Message> {
  return new MediaArtifactStore(workspaceRoot).externalizeMessage(message);
}

export async function hydrateMessageMedia(
  workspaceRoot: string,
  message: Message,
): Promise<Message> {
  return new MediaArtifactStore(workspaceRoot).hydrateMessage(message);
}

export const materializeMessageMedia = hydrateMessageMedia;

export function isMediaPart(part: ContentPart): part is MediaContentPart {
  return isMediaContentPart(part);
}

export { mediaSourceByteLength };
