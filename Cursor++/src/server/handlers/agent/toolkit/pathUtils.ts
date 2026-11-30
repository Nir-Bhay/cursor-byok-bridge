const WINDOWS_UNC_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

export function isUncPath(value: string): boolean {
  return WINDOWS_UNC_RE.test(value);
}

/**
 * Minimal server-side path validation only.
 *
 * Official Cursor client/agent-exec performs the real path/cwd interpretation
 * relative to workspace and shell state. The BYOK server must not re-invent
 * that logic using its own process.platform / process.cwd() / homedir().
 */
export function resolveToolPath(rawPath: unknown, _workspacePath?: string): string {
  if (typeof rawPath !== 'string') return '';
  if (rawPath.includes('\0')) throw new Error('Path contains null bytes');
  return rawPath;
}

/**
 * Shell working directory parameter - the same principle as resolveToolPath: transparently transmitted as is and parsed by the client agent-exec.

 *
 * The Shell schema of the three providers declares snake_case `working_directory`; official agent-exec (3.27.22)

 * Also reads `"working_directory" in args ? args.working_directory : undefined` as workingDirectory.

 * camelCase `workingDirectory` / `cwd` compatible with historical input.

 */
export function shellWorkingDirectoryArg(input: Record<string, unknown>): string {
  const value = input.working_directory ?? input.workingDirectory ?? input.cwd;
  return typeof value === 'string' ? value : '';
}

/**
 * Server-side preflight reads must not touch UNC paths. On Windows, stat/read on
 * an attacker-controlled UNC host may trigger SMB/NTLM authentication. Tools
 * that need server-side content computation should fail closed.
 */
export function assertSafeForServerFs(filePath: string, operation: string): void {
  if (isUncPath(filePath)) {
    throw new Error(`${operation} refused to access UNC path during server-side preflight: ${filePath}`);
  }
}
