import test from "node:test";
import assert from "node:assert/strict";
import { PlayReadyEmeManager } from "./playready-eme-manager.js";
function deferred() { let resolve; const promise = new Promise((res) => { resolve = res; }); return { promise, resolve }; }
test("acquires and releases one EME controller per job", async () => {
  const calls = [];
  const manager = new PlayReadyEmeManager({ attach: async (_video, options) => { calls.push(options.tag); return { close: async () => calls.push("closed") }; } });
  await manager.acquire("job-1", {}, { tag: "test" });
  assert.equal(manager.getStatus().state, "ACTIVE");
  assert.deepEqual(manager.getStatus().activeJobs, ["job-1"]);
  await manager.release("job-1");
  assert.equal(manager.getStatus().state, "INACTIVE");
  assert.deepEqual(calls, ["test", "closed"]);
});
test("coalesces concurrent acquisition for the same job", async () => {
  let attaches = 0; const gate = deferred();
  const manager = new PlayReadyEmeManager({ attach: async () => { attaches += 1; await gate.promise; return { close: async () => {} }; } });
  const first = manager.acquire("job-1", {}); const second = manager.acquire("job-1", {});
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(attaches, 1); assert.deepEqual(manager.getStatus().activeJobs, ["job-1"]);
});
test("shutdown closes every active controller and prevents new acquisitions", async () => {
  const closed = [];
  const manager = new PlayReadyEmeManager({ attach: async (_video, options) => ({ close: async () => closed.push(options.id) }) });
  await manager.acquire("a", {}, { id: "a" }); await manager.acquire("b", {}, { id: "b" });
  const status = await manager.shutdown();
  assert.equal(status.state, "STOPPED"); assert.deepEqual(closed.sort(), ["a", "b"]);
  await assert.rejects(() => manager.acquire("c", {}), /shutting down/);
});
test("shutdown racing an acquisition closes the late controller", async () => {
  const gate = deferred(); let closed = 0;
  const manager = new PlayReadyEmeManager({ attach: async () => { await gate.promise; return { close: async () => { closed += 1; } }; } });
  const acquiring = manager.acquire("late", {}).catch((error) => error);
  const stopping = manager.shutdown(); gate.resolve();
  const error = await acquiring; await stopping;
  assert.match(error.message, /shut down during acquisition/); assert.equal(closed, 1);
  assert.equal(manager.getStatus().state, "STOPPED");
});
test("release retains a controller when close fails, allowing retry", async () => {
  let attempts = 0;
  const manager = new PlayReadyEmeManager({ attach: async () => ({ close: async () => { attempts += 1; if (attempts === 1) throw new Error("temporary close failure"); } }) });
  await manager.acquire("job", {});
  await assert.rejects(() => manager.release("job"), /temporary close failure/);
  assert.deepEqual(manager.getStatus().activeJobs, ["job"]);
  await manager.release("job"); assert.deepEqual(manager.getStatus().activeJobs, []);
});


test("loads and saves per-media persistent session identifiers through the store", async () => {
  const calls = [];
  const records = new Map([["asset-1", [{ sessionId: "saved-session", expiration: null }]]]);
  const sessionStore = {
    async list(mediaId) { calls.push(["list", mediaId]); return records.get(mediaId) || []; },
    async save(mediaId, record) { calls.push(["save", mediaId, record.sessionId]); records.set(mediaId, [record]); },
  };
  let attachedOptions;
  const manager = new PlayReadyEmeManager({
    sessionStore,
    attach: async (_video, options) => {
      attachedOptions = options;
      return { close: async () => {} };
    },
  });
  await manager.acquire("job", {}, {
    persistentLicense: true,
    mediaId: "asset-1",
    onPersistentSession: async () => calls.push(["caller-callback"]),
  });
  assert.deepEqual(attachedOptions.persistentSessionIds, ["saved-session"]);
  await attachedOptions.onPersistentSession({ sessionId: "new-session", expiration: null });
  assert.deepEqual(calls, [
    ["list", "asset-1"],
    ["save", "asset-1", "new-session"],
    ["caller-callback"],
  ]);
});
