/**
 * Browser-native PlayReady EME controller lifecycle.
 *
 * Owns EME controllers attached to video elements in the page context. It does
 * not start a local CDM service, read device files, or expose keys.
 */
import { attachPlayReadyEme } from "./playready-eme.js";

export class PlayReadyEmeManager {
  constructor({ attach = attachPlayReadyEme, sessionStore = null } = {}) {
    if (typeof attach !== "function") throw new TypeError("attach must be a function");
    if (sessionStore != null && (typeof sessionStore.list !== "function" || typeof sessionStore.save !== "function")) {
      throw new TypeError("sessionStore must provide list/save methods");
    }
    this.attach = attach;
    this.sessionStore = sessionStore;
    this.controllers = new Map();
    this.pending = new Map();
    this.closing = false;
    this.lastError = null;
  }

  async acquire(jobId, video, options = {}) {
    if (typeof jobId !== "string" || !jobId.trim()) throw new TypeError("jobId is required");
    if (this.closing) throw new Error("PlayReady EME manager is shutting down");
    if (this.controllers.has(jobId)) return this.getStatus();
    if (this.pending.has(jobId)) { await this.pending.get(jobId); return this.getStatus(); }
    const task = (async () => {
      let controller;
      try {
        let attachOptions = options;
        if (options.persistentLicense && options.mediaId && this.sessionStore) {
          const saved = await this.sessionStore.list(options.mediaId);
          const onPersistentSession = options.onPersistentSession;
          attachOptions = {
            ...options,
            persistentSessionIds: saved.map((record) => record.sessionId),
            onPersistentSession: async (record) => {
              await this.sessionStore.save(options.mediaId, record);
              if (typeof onPersistentSession === "function") await onPersistentSession(record);
            },
          };
        }
        controller = await this.attach(video, attachOptions);
        if (!controller || typeof controller.close !== "function") throw new Error("EME adapter returned an invalid controller");
        if (this.closing) { await controller.close(); throw new Error("PlayReady EME manager shut down during acquisition"); }
        this.controllers.set(jobId, controller);
        this.lastError = null;
        return this.getStatus();
      } catch (error) {
        this.lastError = error?.message || String(error);
        throw error;
      } finally { this.pending.delete(jobId); }
    })();
    this.pending.set(jobId, task);
    return task;
  }

  async release(jobId) {
    if (typeof jobId !== "string" || !jobId.trim()) throw new TypeError("jobId is required");
    const pending = this.pending.get(jobId);
    if (pending) { try { await pending; } catch { /* acquisition error remains in status */ } }
    const controller = this.controllers.get(jobId);
    if (!controller) return this.getStatus();
    try {
      await controller.close();
      this.controllers.delete(jobId);
      this.lastError = null;
    } catch (error) {
      this.lastError = error?.message || String(error);
      throw error;
    }
    return this.getStatus();
  }

  async shutdown() {
    if (this.closing && this.pending.size === 0 && this.controllers.size === 0) return this.getStatus();
    this.closing = true;
    await Promise.allSettled([...this.pending.values()]);
    const entries = [...this.controllers.entries()];
    const results = await Promise.allSettled(entries.map(([, controller]) => controller.close()));
    results.forEach((result, index) => {
      if (result.status === "fulfilled") this.controllers.delete(entries[index][0]);
      else this.lastError = result.reason?.message || String(result.reason);
    });
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "One or more PlayReady EME controllers failed to close");
    return this.getStatus();
  }

  getStatus() {
    return {
      state: this.closing ? (this.controllers.size || this.pending.size ? "STOPPING" : "STOPPED") : (this.controllers.size || this.pending.size ? "ACTIVE" : "INACTIVE"),
      activeJobs: [...this.controllers.keys()],
      pendingJobs: [...this.pending.keys()],
      lastError: this.lastError,
      backend: "browser-native-eme",
    };
  }
}
