export type ChargedStatus = "yes" | "no" | "maybe";

export type FlowMusicErrorCode =
  | "BUDGET_NO_SPEND_ENABLED"
  | "BUDGET_LIMIT_EXCEEDED"
  | "ADAPTER_NOT_IMPLEMENTED"
  | "PROVIDER_NOT_FOUND"
  | "BROWSER_NOT_FOUND"
  | "BROWSER_LAUNCH_FAILED"
  | "AUTH_REQUIRED"
  | "INVALID_CONFIG"
  | "TASK_FAILED"
  | "PROBE_FAILED";

export interface StructuredFlowMusicError {
  code: FlowMusicErrorCode;
  message: string;
  charged: ChargedStatus;
  next_action: string;
  details?: Record<string, unknown>;
}

export interface FlowMusicErrorOptions {
  code: FlowMusicErrorCode;
  message: string;
  charged: ChargedStatus;
  next_action: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class FlowMusicError extends Error {
  readonly code: FlowMusicErrorCode;
  readonly charged: ChargedStatus;
  readonly next_action: string;
  readonly details?: Record<string, unknown>;

  constructor(options: FlowMusicErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "FlowMusicError";
    this.code = options.code;
    this.charged = options.charged;
    this.next_action = options.next_action;
    this.details = options.details;
  }

  toStructuredError(): StructuredFlowMusicError {
    return {
      code: this.code,
      message: this.message,
      charged: this.charged,
      next_action: this.next_action,
      ...(this.details ? { details: this.details } : {})
    };
  }
}

export function isFlowMusicError(error: unknown): error is FlowMusicError {
  return error instanceof FlowMusicError;
}

export function toFlowMusicError(
  error: unknown,
  fallback: Omit<FlowMusicErrorOptions, "message" | "cause">
): FlowMusicError {
  if (isFlowMusicError(error)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new FlowMusicError({
    ...fallback,
    message,
    cause: error
  });
}
