// Central PlayReady CDM lifecycle manager.
// State machine: INACTIVE -> STARTING -> ACTIVE -> STOPPING -> INACTIVE (plus ERROR).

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
    this._acquirePromise = null;
    this._shutdownPromise = null;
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
    if (this._shutdownPromise) await this._shutdownPromise;

    if (this.state === PlayReadyState.ACTIVE && this.sessionId) {
      this.jobs.add(jobId);
      await this._saveOwner();
      return this.getStatus();
    }

    if (this._acquirePromise) {
      await this._acquirePromise;
      if (this.state === PlayReadyState.ACTIVE && this.sessionId) {
        this.jobs.add(jobId);
        await this._saveOwner();
        return this.getStatus();
      }
    }

    this.state = PlayReadyState.STARTING;
    this.lastError = null;

    this._acquirePromise = (async () => {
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
      } finally {
        this._acquirePromise = null;
      }
    })();

    return this._acquirePromise;
  }

  async release(jobId) {
    // A release can arrive while connect/createSession is still pending. Wait
    // for acquisition to settle before deciding whether the session is idle.
    const pendingAcquire = this._acquirePromise;
    if (pendingAcquire) {
      try { await pendingAcquire; } catch { /* preserve the acquisition error */ }
    }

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
    return this.shutdown();
  }

  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;

    // shutdown during STARTING must not return early and leave a newly-created
    // session running after the caller believes it has stopped.
    const pendingAcquire = this._acquirePromise;
    this._shutdownPromise = (async () => {
      try {
        if (pendingAcquire) {
          try { await pendingAcquire; } catch { /* nothing was acquired */ }
        }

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
        throw err;
      } finally {
        this._shutdownPromise = null;
      }
    })();

    return this._shutdownPromise;
  }

  async recover() {
    const saved = this.storage && typeof this.storage.get === "function"
      ? (await this.storage.get(OWNER_KEY))?.[OWNER_KEY]
      : null;
    if (!saved || !saved.sessionId) {
      this.sessionId = null;
      this.jobs.clear();
      this.state = PlayReadyState.INACTIVE;
      this.lastError = null;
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
      // A transient status-check failure is not proof that the remote session
      // disappeared. Keep its identity and owners so a later recovery can retry.
      this.sessionId = saved.sessionId;
      this.jobs = new Set(Array.isArray(saved.jobs) ? saved.jobs : []);
      this.state = PlayReadyState.ERROR;
      this.lastError = err && err.message ? err.message : String(err);
    }
    return this.getStatus();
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
