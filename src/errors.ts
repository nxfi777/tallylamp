export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const Err = {
  unauthenticated: (m = "authentication required") => new AppError("unauthenticated", m, 401),
  unauthorized: (m = "not authorized") => new AppError("unauthorized", m, 403),
  notFound: (m = "not found") => new AppError("not_found", m, 404),
  invalidMetadata: (m: string) => new AppError("invalid_metadata", m, 400),
  browserUnavailable: (m = "browser unavailable") => new AppError("browser_unavailable", m, 409, true),
  browserStarting: (m = "browser is starting") => new AppError("browser_starting", m, 409, true),
  fleetFull: (m = "browser fleet is full") => new AppError("fleet_full", m, 429, true),
  humanControlling: (m = "browser is controlled by a human; retry later") =>
    new AppError("human_controlling_browser", m, 409, true),
  humanControllingDevice: (m = "android device is controlled by a human; retry later") =>
    new AppError("human_controlling_device", m, 409, true),
  deviceUnavailable: (m = "android device unavailable") =>
    new AppError("device_unavailable", m, 409, true),
  deviceRpcTimeout: (m = "android device timed out") =>
    new AppError("device_rpc_timeout", m, 504, true),
  alreadyControlled: (m = "browser already has a controller") => new AppError("already_controlled", m, 409),
  /** Another agent has that tab. Not retryable: waiting is the slow answer, and its own tab is the right one. */
  tabInUse: (m: string) => new AppError("tab_in_use", m, 409),
  /** The call would reach past this agent's own tab while another agent is working in the browser. */
  othersAtWork: (m: string) => new AppError("others_at_work", m, 409, true),
  credentialRevoked: (m = "credential revoked") => new AppError("credential_revoked", m, 401),
  rateLimited: (m = "rate limited") => new AppError("rate_limited", m, 429, true),
  /**
   * Asking for a browser too often. Deliberately NOT retryable: the whole point is to stop a
   * daemon that cannot sleep from turning its retry loop into the operator's inbox, and a
   * retryable flag is an invitation to do exactly that. The message carries when to come back.
   */
  lendThrottled: (m: string) => new AppError("lend_request_throttled", m, 429, false),
  /**
   * The caller holds a grant, but at a level below what this tool needs. Not retryable: no
   * amount of waiting turns a read grant into a control grant -- only a new request does, and
   * the message says so.
   */
  grantLevel: (m: string) => new AppError("grant_level_insufficient", m, 403, false),
  conflict: (m: string) => new AppError("conflict", m, 409),
  invalid: (m: string) => new AppError("invalid_request", m, 400),
};

export function errorBody(err: unknown): { error: { code: string; message: string; retryable: boolean } } {
  if (err instanceof AppError) {
    return { error: { code: err.code, message: err.message, retryable: err.retryable } };
  }
  return { error: { code: "internal", message: "internal error", retryable: false } };
}

export function statusOf(err: unknown): number {
  return err instanceof AppError ? err.status : 500;
}
