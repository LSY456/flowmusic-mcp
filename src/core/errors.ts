export type ChargedStatus = "yes" | "no" | "maybe";

export type FlowMusicErrorCode =
  | "BUDGET_NO_SPEND_ENABLED"
  | "BUDGET_LIMIT_EXCEEDED"
  | "ADAPTER_NOT_IMPLEMENTED"
  | "PROVIDER_NOT_FOUND"
  | "BROWSER_NOT_FOUND"
  | "BROWSER_LAUNCH_FAILED"
  | "AUTH_REQUIRED"
  | "SITE_DRIFT"
  | "NETWORK_ERROR"
  | "RATE_LIMITED"
  | "INSUFFICIENT_CREDITS"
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

const NETWORK_ERROR_PATTERN =
  /net::ERR_|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_PROXY|ERR_TUNNEL|socket hang up|proxy connection/i;

/**
 * 判断错误消息是否属于网络 / 代理层故障（而非站点改版或登录过期）。
 */
export function isNetworkErrorMessage(message: string): boolean {
  return NETWORK_ERROR_PATTERN.test(message);
}

export const NETWORK_ERROR_NEXT_ACTION =
  "Run `flowmusic doctor` to check the proxy (FLOW_MUSIC_PROXY) and network connectivity, then retry.";

/**
 * 按 HTTP 状态码把失败归类为登录过期 / 接口漂移 / 限流 / 普通失败，
 * 让调用方能根据 code 给出精准的修复指引。
 *
 * 404 / 410 表示已验证过的私有接口路径已不存在，很可能是站点改版。
 */
export function buildHttpFailureError(options: {
  status: number;
  what: string;
  charged: ChargedStatus;
  loginCommand: string;
  fallbackNextAction: string;
}): FlowMusicError {
  const message = `${options.what} (HTTP ${options.status}).`;

  if (options.status === 401 || options.status === 403) {
    return new FlowMusicError({
      code: "AUTH_REQUIRED",
      message,
      charged: options.charged,
      next_action: `Run \`${options.loginCommand}\` to refresh your session.`
    });
  }

  if (options.status === 404 || options.status === 410) {
    return new FlowMusicError({
      code: "SITE_DRIFT",
      message,
      charged: options.charged,
      next_action:
        "The site endpoint appears to have changed. Run `flowmusic doctor --deep` to confirm, then upgrade flowmusic-mcp or open an issue."
    });
  }

  if (options.status === 429) {
    return new FlowMusicError({
      code: "RATE_LIMITED",
      message,
      charged: options.charged,
      next_action: "Wait a few minutes and retry manually; do not loop on billed requests."
    });
  }

  return new FlowMusicError({
    code: "TASK_FAILED",
    message,
    charged: options.charged,
    next_action: options.fallbackNextAction
  });
}

export function toFlowMusicError(
  error: unknown,
  fallback: Omit<FlowMusicErrorOptions, "message" | "cause">
): FlowMusicError {
  if (isFlowMusicError(error)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);

  // 底层网络 / 代理故障统一归类为 NETWORK_ERROR，保留调用方传入的 charged 语义。
  // 已可能扣费时保留原有的找回指引，避免用户错过已生成的音轨。
  if (fallback.code === "TASK_FAILED" && isNetworkErrorMessage(message)) {
    let networkNextAction = NETWORK_ERROR_NEXT_ACTION;
    if (fallback.charged !== "no") {
      networkNextAction = `${fallback.next_action} Network issue detected: ${NETWORK_ERROR_NEXT_ACTION}`;
    }
    return new FlowMusicError({
      ...fallback,
      code: "NETWORK_ERROR",
      next_action: networkNextAction,
      message,
      cause: error
    });
  }

  return new FlowMusicError({
    ...fallback,
    message,
    cause: error
  });
}
