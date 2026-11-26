/** Errors that the task runner must NOT retry (retrying cannot help). */
export class NonRetryableError extends Error {
  readonly retryable = false;
}

export class EmergencyStopError extends NonRetryableError {
  constructor() {
    super("Emergency stop is active — all agent activity is halted.");
  }
}

export class AgentPausedError extends NonRetryableError {
  constructor(agentId: string) {
    super(`Agent "${agentId}" is paused or disabled.`);
  }
}

export class BudgetExceededError extends NonRetryableError {
  constructor(message: string) {
    super(message);
  }
}

export class PermissionDeniedError extends NonRetryableError {
  constructor(message: string) {
    super(message);
  }
}

export class ValidationError extends NonRetryableError {
  constructor(message: string) {
    super(message);
  }
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${Math.round(ms / 1000)}s`);
  }
}

export function isRetryable(err: unknown): boolean {
  return !(err instanceof NonRetryableError);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
