// Central PlayReady CDM lifecycle manager.
// State machine: INACTIVE -> STARTING -> ACTIVE -> STOPPING -> INACTIVE (plus ERROR).
// Concurrency-hardened: all lifecycle operations are serialized through _opChain.

export const PlayReadyState = Object.freeze({
  INACTIVE: "INACTIVE",
  STARTING: "STARTING",
  ACTIVE: "ACTIVE",
  STOPPING: "STOPPING",
  ERROR: "ERROR",
});

const OWNER_KEY = "playready.owner";

export class PlayReadyManager {
  constructor(service, storage = null) {
    if (!service) throw new Error("PlayReady service adapter is required");
    this.service = service;
    this.storage = storage;
    this.state = PlayReadyState.INACTIVE;
    this.sessionId = null;
    this.jobs = new Set();
    this.lastError = null;
    this._opChain = Promise.resolve();
  }

  _enqueue(fn) {
    const run = () => fn();
    const next = this._opChain.then(run, run);
    this._opChain = next.catch(() => {});
    return next;
  }

  async _saveOwner() {
    if (!this.storage || typeof this.storage.set !== "function") return;
    if (!this.sessionId || this.jobs.size === 0) {
      if (typeof this.storage.remove === "function") {
        await this.storage.remove(OWNER_KEY);
      }
      return;
    }
    await this.storage.set({
      [OWNER_KEY]: {
        sessionId: this.sessionId,
        jobs: [...this.jobs],
      },
    });
  }

  async acquire(jobId, options = {}) {
    if (typeof jobId !== "string" || !jobId.trim()) {
      throw new Error("jobId is required");
    }
    return this._enqueue(async () => {
      if (this.state === PlayReadyState.ACTIVE && this.sessionId) {
        this.jobs.add(jobId);
        await this._saveOwner();
        return this.getStatus();
      }

      this.state = PlayReadyState.STARTING;
      this.lastError = null;

      try {
        await this.service.connect();
        const created = await this.service.createSession(options);
        if (!created || typeof created.sessionId !== "string" || !created.sessionId.trim()) {
          throw new Error("Malformed createSession response");
        }
        this.sessionId = created.sessionId;
        this.jobs.add(jobId);
        this.state = PlayReadyState.ACTIVE;
        await this._saveOwner();
        return this.getStatus();
      } catch (err) {
        this.sessionId = null;
        this.jobs.clear();
        this.state = PlayReadyState.ERROR;
        this.lastError = err && err.message ? err.message : String(err);
        await this._saveOwner();
        throw err;
      }
    });
  }

  async release(jobId) {
    return this._enqueue(async () => {
      this.jobs.delete(jobId);
      if (!this.sessionId) {
        if (this.jobs.size === 0 && this.state !== PlayReadyState.ERROR) {
          this.state = PlayReadyState.INACTIVE;
        }
        await this._saveOwner();
        return this.getStatus();
      }
      if (this.jobs.size > 0) {
        await this._saveOwner();
        return this.getStatus();
      }
      return this._shutdownInternal();
    });
  }

  async shutdown() {
    return this._enqueue(() => this._shutdownInternal());
  }

  async _shutdownInternal() {
    if (!this.sessionId) {
      this.jobs.clear();
      if (this.state !== PlayReadyState.ERROR) {
        this.state = PlayReadyState.INACTIVE;
      }
      await this._saveOwner();
      return this.getStatus();
    }

    const targetSessionId = this.sessionId;
    this.state = PlayReadyState.STOPPING;

    try {
      await this.service.closeSession(targetSessionId);
      this.sessionId = null;
      this.jobs.clear();
      this.lastError = null;
      this.state = PlayReadyState.INACTIVE;
      await this._saveOwner();
      return this.getStatus();
    } catch (err) {
      this.state = PlayReadyState.ERROR;
      this.lastError = err && err.message ? err.message : String(err);
      // Preserve owner record so recovery can retry or inspect the session.
      await this._saveOwner();
      throw err;
    }
  }

  async recover() {
    return this._enqueue(async () => {
      const saved = this.storage && typeof this.storage.get === "function"
        ? (await this.storage.get(OWNER_KEY))?.[OWNER_KEY]
        : null;
      if (!saved || !saved.sessionId) {
        this.sessionId = null;
        this.jobs.clear();
        this.state = PlayReadyState.INACTIVE;
        return this.getStatus();
      }
      try {
        const status = await this.service.getSessionStatus(saved.sessionId);
        if (status && status.active) {
          this.sessionId = saved.sessionId;
          this.jobs = new Set(Array.isArray(saved.jobs) ? saved.jobs : []);
          this.state = PlayReadyState.ACTIVE;
          this.lastError = null;
        } else {
          this.sessionId = null;
          this.jobs.clear();
          this.state = PlayReadyState.INACTIVE;
          this.lastError = null;
          await this._saveOwner();
        }
      } catch (err) {
        // Keep the saved owner record intact on transient lookup errors.
        this.sessionId = saved.sessionId;
        this.jobs = new Set(Array.isArray(saved.jobs) ? saved.jobs : []);
        this.state = PlayReadyState.ERROR;
        this.lastError = err && err.message ? err.message : String(err);
      }
      return this.getStatus();
    });
  }

  getStatus() {
    return {
      state: this.state,
      sessionId: this.sessionId,
      activeJobs: [...this.jobs],
      error: this.lastError,
    };
  }
}
