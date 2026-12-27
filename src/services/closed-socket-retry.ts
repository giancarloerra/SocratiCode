// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Giancarlo Erra - Altaire Limited
import { logger } from "./logger.js";

/** The closed-socket code undici or Node left in the error's cause chain, or undefined when there is none. */
function closedSocketCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    const code = (current as { code?: unknown }).code;
    if (code === "UND_ERR_SOCKET" || code === "EPIPE" || code === "ECONNRESET") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Run a Qdrant request, and run it once more if it failed on a connection the
 * server had already closed. Every other failure, and a second failure,
 * propagate unchanged. `beforeRetry` receives the first error ahead of the
 * second attempt; if it throws, its error propagates and nothing is resent.
 */
export async function retryOnClosedSocket<T>(
  operation: string,
  request: () => Promise<T>,
  beforeRetry?: (err: unknown) => Promise<void>,
): Promise<T> {
  try {
    return await request();
  } catch (err) {
    const code = closedSocketCode(err);
    if (!code) throw err;
    await beforeRetry?.(err);
    logger.warn("Qdrant request hit a connection the server had closed; retrying once", { operation, code });
    return request();
  }
}
