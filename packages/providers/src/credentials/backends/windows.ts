import type { ProviderCredentialProcessRunner } from "../process-runner.js";
import {
  type ProviderKeychainBackend,
  ProviderKeychainError,
} from "../types.js";
import { buildKeychainInvocation, runKeychainProcess } from "./shared.js";

export const WINDOWS_KEYCHAIN_COMMAND = "powershell.exe";
export const WINDOWS_KEYCHAIN_TARGET_PREFIX = "mini-agent:";
export const WINDOWS_KEYCHAIN_NOT_FOUND_EXIT_CODE = 3;
/** Credential Manager generic credential blob limit (5 * 512 bytes). */
export const MAX_WINDOWS_KEYCHAIN_CREDENTIAL_BYTES = 2_560;

export const WINDOWS_KEYCHAIN_SCRIPT = `
$ErrorActionPreference = 'Stop'
$raw = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($raw)) {
  [Console]::Error.WriteLine('Missing credential payload.')
  [Environment]::Exit(2)
}
$payload = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw)) | ConvertFrom-Json
$target = '${WINDOWS_KEYCHAIN_TARGET_PREFIX}' + [string]$payload.account
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class MiniAgentCredentialManager
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL
    {
        public uint Flags;
        public uint Type;
        [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
        [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
        [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern void CredFree(IntPtr buffer);

    public static byte[] Read(string target, out int error)
    {
        error = 0;
        IntPtr ptr;
        if (!CredRead(target, 1, 0, out ptr))
        {
            error = Marshal.GetLastWin32Error();
            return null;
        }
        try
        {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
            byte[] bytes = new byte[(int)cred.CredentialBlobSize];
            if (cred.CredentialBlobSize > 0)
            {
                Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
            }
            return bytes;
        }
        finally
        {
            CredFree(ptr);
        }
    }

    public static bool Write(string target, byte[] secret, out int error)
    {
        error = 0;
        IntPtr blob = IntPtr.Zero;
        try
        {
            if (secret.Length > 0)
            {
                blob = Marshal.AllocHGlobal(secret.Length);
                Marshal.Copy(secret, 0, blob, secret.Length);
            }
            CREDENTIAL cred = new CREDENTIAL();
            cred.Flags = 0;
            cred.Type = 1;
            cred.TargetName = target;
            cred.Comment = null;
            cred.CredentialBlobSize = (uint)secret.Length;
            cred.CredentialBlob = blob;
            cred.Persist = 2;
            cred.AttributeCount = 0;
            cred.Attributes = IntPtr.Zero;
            cred.TargetAlias = null;
            cred.UserName = "mini-agent";
            if (!CredWrite(ref cred, 0))
            {
                error = Marshal.GetLastWin32Error();
                return false;
            }
            return true;
        }
        finally
        {
            if (blob != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(blob);
            }
        }
    }

    public static bool Delete(string target, out int error)
    {
        error = 0;
        if (!CredDelete(target, 1, 0))
        {
            error = Marshal.GetLastWin32Error();
            return false;
        }
        return true;
    }
}
"@

$ERROR_NOT_FOUND = 1168

switch ([string]$payload.operation) {
  'get' {
    $err = 0
    $bytes = [MiniAgentCredentialManager]::Read($target, [ref]$err)
    if ($null -eq $bytes) {
      if ($err -eq $ERROR_NOT_FOUND) { [Environment]::Exit(3) }
      [Console]::Error.WriteLine('Windows Credential Manager read failed.')
      [Environment]::Exit(2)
    }
    [Console]::Out.Write([Convert]::ToBase64String($bytes))
    [Environment]::Exit(0)
  }
  'set' {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$payload.secret)
    $err = 0
    if (-not [MiniAgentCredentialManager]::Write($target, $bytes, [ref]$err)) {
      [Console]::Error.WriteLine('Windows Credential Manager write failed.')
      [Environment]::Exit(2)
    }
    [Environment]::Exit(0)
  }
  'delete' {
    $err = 0
    if (-not [MiniAgentCredentialManager]::Delete($target, [ref]$err)) {
      if ($err -eq $ERROR_NOT_FOUND) { [Environment]::Exit(3) }
      [Console]::Error.WriteLine('Windows Credential Manager delete failed.')
      [Environment]::Exit(2)
    }
    [Environment]::Exit(0)
  }
  default {
    [Console]::Error.WriteLine('Unknown credential operation.')
    [Environment]::Exit(2)
  }
}
`;

export interface WindowsKeychainBackendOptions {
  readonly runner: ProviderCredentialProcessRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
}

type WindowsOperation = "get" | "set" | "delete";

function encodeScript(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function encodePayload(payload: {
  operation: WindowsOperation;
  account: string;
  secret?: string;
}): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

function buildInvocation(
  options: WindowsKeychainBackendOptions,
  payload: { operation: WindowsOperation; account: string; secret?: string },
) {
  return buildKeychainInvocation({
    command: WINDOWS_KEYCHAIN_COMMAND,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodeScript(WINDOWS_KEYCHAIN_SCRIPT),
    ],
    stdin: encodePayload(payload),
    platform: "win32",
    env: options.env,
  });
}

function label(): string {
  return "Windows Credential Manager";
}

function decodeSecret(stdout: string): string {
  const trimmed = stdout.trim();
  if (trimmed === "") {
    throw new ProviderKeychainError(
      "not_found",
      "No credential found in Windows Credential Manager.",
    );
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
    throw new ProviderKeychainError(
      "failed",
      "Windows Credential Manager returned malformed credential data.",
    );
  }
  return Buffer.from(trimmed, "base64").toString("utf8");
}

export function createWindowsKeychainBackend(
  options: WindowsKeychainBackendOptions,
): ProviderKeychainBackend {
  return {
    id: "windows",
    async get(account: string): Promise<string> {
      const result = await runKeychainProcess(
        options.runner,
        buildInvocation(options, { operation: "get", account }),
        label(),
      );
      if (result.exitCode === WINDOWS_KEYCHAIN_NOT_FOUND_EXIT_CODE) {
        throw new ProviderKeychainError(
          "not_found",
          "No credential found in Windows Credential Manager.",
        );
      }
      if (result.exitCode !== 0) {
        throw new ProviderKeychainError(
          "failed",
          `Windows Credential Manager read failed (exit code ${result.exitCode ?? "none"}).`,
        );
      }
      return decodeSecret(result.stdout);
    },
    async set(account: string, secret: string): Promise<void> {
      if (
        Buffer.byteLength(secret, "utf8") >
        MAX_WINDOWS_KEYCHAIN_CREDENTIAL_BYTES
      ) {
        throw new ProviderKeychainError(
          "failed",
          `Windows Credential Manager supports credentials up to ${MAX_WINDOWS_KEYCHAIN_CREDENTIAL_BYTES} bytes.`,
        );
      }
      const result = await runKeychainProcess(
        options.runner,
        buildInvocation(options, { operation: "set", account, secret }),
        label(),
      );
      if (result.exitCode !== 0) {
        throw new ProviderKeychainError(
          "failed",
          `Windows Credential Manager write failed (exit code ${result.exitCode ?? "none"}).`,
        );
      }
    },
    async delete(account: string): Promise<boolean> {
      const result = await runKeychainProcess(
        options.runner,
        buildInvocation(options, { operation: "delete", account }),
        label(),
      );
      if (result.exitCode === WINDOWS_KEYCHAIN_NOT_FOUND_EXIT_CODE) {
        return false;
      }
      if (result.exitCode !== 0) {
        throw new ProviderKeychainError(
          "failed",
          `Windows Credential Manager delete failed (exit code ${result.exitCode ?? "none"}).`,
        );
      }
      return true;
    },
  };
}
