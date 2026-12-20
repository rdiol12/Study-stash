// PlayReady service adapter. The Native Messaging host reads the per-user
// secret and calls only the documented pyplayready open/close HTTP routes.
import { nativePlayReadyOpen, nativePlayReadyClose } from "./native.js";
//
// Important:
// - The documented pyplayready HTTP interface in extension/cdm/README.md only
//   provides a root health-check endpoint (GET / returning { message: "OK" }).
// - This adapter deliberately does NOT invent backend session endpoints.
// - Session operations (createSession, getSessionStatus, closeSession) require
//   an authorized, documented sessionClient injected via createPlayReadyServiceAdapter.

const ENDPOINTS = [
  "http://127.0.0.1:7723/",
  "http://localhost:7723/",
];
const DEFAULT_TIMEOUT_MS = 2500;

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS, fetcher = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...init,
      signal: controller.signal,
    });
    if (!response || !response.ok) {
      throw new Error(`HTTP ${response ? response.status : "error"}`);
    }
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("malformed JSON response");
    }
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error(`timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks reachability of the local pyplayready HTTP service.
 * Never reports an active CDM session merely because HTTP responds.
 */
export async function playReadyServiceStatus(fetcher = fetch, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const errors = [];
  for (const endpoint of ENDPOINTS) {
    try {
      const payload = await fetchJsonWithTimeout(
        endpoint,
        { method: "GET", headers: { Accept: "application/json" } },
        timeoutMs,
        fetcher
      );
      if (payload && typeof payload === "object" && payload.message === "OK") {
        return {
          available: true,
          endpoint,
          message: "pyplayready service is responding",
          sessionSupport: false,
        };
      }
      errors.push(`${endpoint} returned an unexpected health response`);
    } catch (error) {
      const msg = error && error.message ? error.message : "unreachable";
      errors.push(`${endpoint} ${msg}`);
    }
  }
  return {
    available: false,
    endpoint: ENDPOINTS[0],
    message: "pyplayready service is not responding on localhost:7723",
    sessionSupport: false,
    error: errors.join("; "),
  };
}

/**
 * Creates a full PlayReady service adapter.
 * When sessionClient is omitted, session lifecycle calls fail closed instead
 * of inventing undocumented backend endpoints.
 */
export function createPlayReadyServiceAdapter(config = {}) {
  const fetcher = config.fetcher || fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sessionClient = config.sessionClient || {
    async createSession() {
      const result = await nativePlayReadyOpen();
      return { sessionId: result.sessionId, state: "ACTIVE" };
    },
    async closeSession(sessionId) {
      const result = await nativePlayReadyClose(sessionId);
      return { closed: result.closed === true };
    },
  };

  return {
    async checkHealth() {
      return playReadyServiceStatus(fetcher, timeoutMs);
    },

    async connect() {
      const health = await this.checkHealth();
      if (!health.available) {
        throw new Error(health.error || health.message);
      }
      return health;
    },

    async createSession(options = {}) {
      if (!sessionClient || typeof sessionClient.createSession !== "function") {
        throw new Error("PlayReady session API is not documented in extension/cdm/README.md");
      }
      const res = await sessionClient.createSession(options);
      if (!res || typeof res.sessionId !== "string" || !res.sessionId.trim()) {
        throw new Error("Malformed createSession response: missing sessionId");
      }
      return { sessionId: res.sessionId, state: res.state || "ACTIVE" };
    },

    async getSessionStatus(sessionId) {
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        throw new Error("sessionId is required");
      }
      if (!sessionClient || typeof sessionClient.getSessionStatus !== "function") {
        throw new Error("PlayReady session status API is not documented in extension/cdm/README.md");
      }
      const res = await sessionClient.getSessionStatus(sessionId);
      if (!res || typeof res.active !== "boolean") {
        throw new Error("Malformed getSessionStatus response");
      }
      return { sessionId, active: res.active };
    },

    async closeSession(sessionId) {
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        throw new Error("sessionId is required");
      }
      if (!sessionClient || typeof sessionClient.closeSession !== "function") {
        throw new Error("PlayReady session close API is not documented in extension/cdm/README.md");
      }
      const res = await sessionClient.closeSession(sessionId);
      if (!res || res.closed !== true) {
        throw new Error("Backend did not confirm session closure");
      }
      return { sessionId, closed: true };
    },

    async disconnect() {
      if (sessionClient && typeof sessionClient.disconnect === "function") {
        await sessionClient.disconnect();
      }
    },
  };
}
