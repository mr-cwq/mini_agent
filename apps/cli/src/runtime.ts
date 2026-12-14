import path from "node:path";
import process from "node:process";
import {
  ApprovalRuleStore,
  acquireRunLock,
  buildSystemPrompt,
  CheckpointManager,
  createPermissionPolicy,
  ensurePrivateDirectory,
  type LLMProvider,
  loadConfig,
  type MiniAgentConfig,
  type ModelProfile,
  type PermissionMode,
  type PermissionPolicy,
  type RunLock,
  resolveApiKey,
  resolveModelProfile,
  SessionRecorder,
} from "@mini-agent/core";
import { OpenAICompatibleProvider } from "@mini-agent/providers";
import { pruneToolOutput } from "@mini-agent/tools";

export interface RuntimeOptions {
  cwd: string;
  permissionMode?: PermissionMode;
  maxSteps?: number;
  modelProfile?: string;
  sessionDir?: string;
  persistSession: boolean;
}

export interface Runtime {
  cwd: string;
  config: MiniAgentConfig;
  profileName: string;
  profile: ModelProfile;
  provider: LLMProvider;
  permissions: PermissionPolicy;
  system: string;
  approvalRules: ApprovalRuleStore;
  checkpoints: CheckpointManager;
  recorder?: SessionRecorder;
  warnings: string[];
  release(): Promise<void>;
}

export async function loadRuntime(options: RuntimeOptions): Promise<Runtime> {
  const cwd = options.cwd;
  await ensurePrivateDirectory(path.join(cwd, ".mini-agent"));
  await pruneToolOutput(cwd).catch(() => undefined);

  const { config } = await loadConfig({
    cwd,
    env: process.env,
    overrides: {
      ...(options.permissionMode
        ? { permissionMode: options.permissionMode }
        : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    },
  });

  const { profileName, profile } = resolveModelProfile(
    config,
    options.modelProfile,
  );
  const apiKey = resolveApiKey(profile, process.env);

  const provider = new OpenAICompatibleProvider({
    baseURL: profile.baseURL,
    apiKey,
    ...(profile.headers ? { headers: profile.headers } : {}),
  });

  const permissions = createPermissionPolicy({
    mode: config.permissions,
  });
  const system = await buildSystemPrompt({
    workspaceRoot: cwd,
    permissionMode: config.permissions,
  });

  const sessionDirectory = options.sessionDir
    ? path.resolve(cwd, options.sessionDir)
    : path.join(cwd, ".mini-agent", "sessions");

  const recorder = options.persistSession
    ? await SessionRecorder.create(sessionDirectory, {
        model: profile.model,
        profile: profileName,
        permissionMode: config.permissions,
        workspaceRoot: cwd,
        cwd,
      })
    : undefined;

  const approvalRules = await ApprovalRuleStore.load(
    path.join(cwd, ".mini-agent", "permissions.json"),
  );

  const checkpoints = new CheckpointManager({ workspaceRoot: cwd });

  const runLock: RunLock | undefined =
    config.permissions === "plan" ? undefined : await acquireRunLock(cwd);

  const warnings = [...approvalRules.warnings];
  if (runLock?.warning) {
    warnings.push(runLock.warning);
  }

  return {
    cwd,
    config,
    profileName,
    profile,
    provider,
    permissions,
    system,
    approvalRules,
    checkpoints,
    recorder,
    warnings,
    async release() {
      await runLock?.release();
    },
  };
}
