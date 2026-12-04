/** An error that carries the process exit code the CLI should end with. */
export interface ExitError extends Error {
  readonly exitCode: number;
}

export function fail(message: string, exitCode = 2): never {
  const error = new Error(message) as Error & { exitCode: number };
  error.exitCode = exitCode;
  throw error;
}

export function isExitError(error: unknown): error is ExitError {
  return error instanceof Error && typeof (error as ExitError).exitCode === 'number';
}
