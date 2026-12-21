/**
 * Stores only opaque PlayReady persistent-session identifiers and expiry metadata.
 * Content keys and license bytes remain inside the platform CDM.
 */
const STORAGE_KEY = "playready.persistentSessions.v1";
const MAX_MEDIA_IDS = 500;
const MAX_SESSIONS_PER_MEDIA = 32;

function validMediaId(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 1024;
}
function validSessionId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}
function normalizeRecord(value) {
  if (!value || !validSessionId(value.sessionId)) return null;
  const expiration = Number.isFinite(value.expiration) && value.expiration > 0
    ? value.expiration : null;
  if (expiration != null && expiration <= Date.now()) return null;
  return { sessionId: value.sessionId, expiration };
}

export class PlayReadySessionStore {
  constructor(storage) {
    if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
      throw new TypeError("A storage adapter with get/set is required");
    }
    this.storage = storage;
    this._chain = Promise.resolve();
  }

  _serial(task) {
    const result = this._chain.then(task, task);
    this._chain = result.catch(() => {});
    return result;
  }

  async _read() {
    const value = (await this.storage.get(STORAGE_KEY))?.[STORAGE_KEY];
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  list(mediaId) {
    if (!validMediaId(mediaId)) throw new TypeError("A valid mediaId is required");
    return this._serial(async () => {
      const all = await this._read();
      const records = Array.isArray(all[mediaId]) ? all[mediaId] : [];
      const live = records.map(normalizeRecord).filter(Boolean)
        .filter((record, index, items) => items.findIndex(x => x.sessionId === record.sessionId) === index)
        .slice(-MAX_SESSIONS_PER_MEDIA);
      if (live.length !== records.length) {
        if (live.length) all[mediaId] = live;
        else delete all[mediaId];
        await this.storage.set({ [STORAGE_KEY]: all });
      }
      return live.map(record => ({ ...record }));
    });
  }

  save(mediaId, session) {
    if (!validMediaId(mediaId)) throw new TypeError("A valid mediaId is required");
    const record = normalizeRecord(session);
    if (!record) throw new TypeError("A valid, non-expired persistent session is required");
    return this._serial(async () => {
      const all = await this._read();
      const current = Array.isArray(all[mediaId]) ? all[mediaId].map(normalizeRecord).filter(Boolean) : [];
      const next = current.filter(item => item.sessionId !== record.sessionId);
      next.push(record);
      all[mediaId] = next.slice(-MAX_SESSIONS_PER_MEDIA);
      const ids = Object.keys(all);
      for (const id of ids) if (!Array.isArray(all[id]) || !all[id].length) delete all[id];
      const remaining = Object.keys(all);
      for (const id of remaining.slice(0, Math.max(0, remaining.length - MAX_MEDIA_IDS))) delete all[id];
      await this.storage.set({ [STORAGE_KEY]: all });
      return { ...record };
    });
  }

  remove(mediaId, sessionId) {
    if (!validMediaId(mediaId) || !validSessionId(sessionId)) {
      throw new TypeError("Valid mediaId and sessionId are required");
    }
    return this._serial(async () => {
      const all = await this._read();
      const next = (Array.isArray(all[mediaId]) ? all[mediaId] : [])
        .filter(item => item?.sessionId !== sessionId).map(normalizeRecord).filter(Boolean);
      if (next.length) all[mediaId] = next;
      else delete all[mediaId];
      await this.storage.set({ [STORAGE_KEY]: all });
      return true;
    });
  }

  clear(mediaId) {
    if (!validMediaId(mediaId)) throw new TypeError("A valid mediaId is required");
    return this._serial(async () => {
      const all = await this._read();
      delete all[mediaId];
      await this.storage.set({ [STORAGE_KEY]: all });
      return true;
    });
  }
}
