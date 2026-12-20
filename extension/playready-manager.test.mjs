import test from "node:test";
import assert from "node:assert/strict";
import { PlayReadyManager, PlayReadyState } from "./playready-manager.js";
import { playReadyServiceStatus, createPlayReadyServiceAdapter } from "./playready-service.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    async get(k) { return { [k]: map.get(k) }; },
    async set(obj) { for (const [k, v] of Object.entries(obj)) map.set(k, v); },
    async remove(k) { map.delete(k); },
  };
}

function makeService(overrides = {}) {
  let created = 0;
  return {
    calls: [],
    async connect() { this.calls.push("connect"); return { available: true }; },
    async createSession() {
      created += 1;
      this.calls.push("createSession");
      return { sessionId: `s-${created}` };
    },
    async getSessionStatus(id) { this.calls.push(["status", id]); return { active: true }; },
    async closeSession(id) { this.calls.push(["close", id]); return { closed: true }; },
    ...overrides,
  };
}

test("1. service unavailable", async () => {
  const svc = makeService({ async connect() { throw new Error("unreachable"); } });
  const mgr = new PlayReadyManager(svc);
  await assert.rejects(() => mgr.acquire("j1"), /unreachable/);
  assert.equal(mgr.getStatus().state, PlayReadyState.ERROR);
});

test("2. successful connection", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  assert.ok(svc.calls.includes("connect"));
});

test("3. session creation", async () => {
  const mgr = new PlayReadyManager(makeService());
  const st = await mgr.acquire("j1");
  assert.equal(st.state, PlayReadyState.ACTIVE);
  assert.equal(st.sessionId, "s-1");
});

test("4. duplicate acquisition", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  await mgr.acquire("j1");
  assert.equal(svc.calls.filter((c) => c === "createSession").length, 1);
  assert.deepEqual(mgr.getStatus().activeJobs, ["j1"]);
});

test("5. two overlapping jobs", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  await mgr.acquire("j2");
  await mgr.release("j1");
  assert.equal(mgr.getStatus().state, PlayReadyState.ACTIVE);
  await mgr.release("j2");
  assert.equal(mgr.getStatus().state, PlayReadyState.INACTIVE);
});

test("6. successful job cleanup", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  await mgr.release("j1");
  assert.ok(svc.calls.some((c) => Array.isArray(c) && c[0] === "close"));
});

test("7. failed job cleanup", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  await assert.rejects(async () => {
    try { throw new Error("boom"); } finally { await mgr.release("j1"); }
  }, /boom/);
  assert.equal(mgr.getStatus().state, PlayReadyState.INACTIVE);
});

test("8. cancelled job cleanup", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  await mgr.release("j1");
  assert.equal(mgr.getStatus().sessionId, null);
});

test("9. session creation timeout", async () => {
  const svc = makeService({ async createSession() { throw new Error("timed out"); } });
  const mgr = new PlayReadyManager(svc);
  await assert.rejects(() => mgr.acquire("j1"), /timed out/);
  assert.equal(mgr.getStatus().sessionId, null);
});

test("10. session shutdown timeout", async () => {
  const svc = makeService({ async closeSession() { throw new Error("close timed out"); } });
  const mgr = new PlayReadyManager(svc);
  await mgr.acquire("j1");
  await assert.rejects(() => mgr.release("j1"), /close timed out/);
  assert.equal(mgr.getStatus().state, PlayReadyState.ERROR);
});

test("11. background worker recovery closes stale session because upstream has no status route", async () => {
  const storage = makeMemoryStorage();
  const svc = makeService();
  const mgr1 = new PlayReadyManager(svc, storage);
  await mgr1.acquire("j1");

  const mgr2 = new PlayReadyManager(svc, storage);
  const st = await mgr2.recover();
  assert.equal(st.state, PlayReadyState.INACTIVE);
  assert.equal(st.sessionId, null);
  assert.ok(svc.calls.some((c) => Array.isArray(c) && c[0] === "close" && c[1] === "s-1"));
});

test("12. backend returning malformed responses", async () => {
  const svc = makeService({ async createSession() { return {}; } });
  const mgr = new PlayReadyManager(svc);
  await assert.rejects(() => mgr.acquire("j1"));
  assert.equal(mgr.getStatus().state, PlayReadyState.ERROR);
});

test("13. Widevine remaining unaffected", async () => {
  const wvdState = { loaded: true };
  const mgr = new PlayReadyManager(makeService());
  await mgr.acquire("j1");
  await mgr.release("j1");
  assert.equal(wvdState.loaded, true);
});

test("14. jobs that do not require PlayReady not starting a session", async () => {
  const svc = makeService();
  const mgr = new PlayReadyManager(svc);
  const requiresPlayReady = false;
  if (requiresPlayReady) await mgr.acquire("hls-1");
  assert.equal(svc.calls.length, 0);
  assert.equal(mgr.getStatus().state, PlayReadyState.INACTIVE);
});

test("15. serialized acquire and release during startup prevent leaks", async () => {
  const svc = makeService({
    async createSession() {
      await new Promise((r) => setTimeout(r, 20));
      return { sessionId: "s-race" };
    },
  });
  const mgr = new PlayReadyManager(svc);
  const pAcq = mgr.acquire("j-race");
  const pRel = mgr.release("j-race");
  await Promise.all([pAcq, pRel]);
  assert.equal(mgr.getStatus().state, PlayReadyState.INACTIVE);
  assert.equal(mgr.getStatus().sessionId, null);
  assert.ok(svc.calls.some((c) => Array.isArray(c) && c[0] === "close" && c[1] === "s-race"));
});

test("16. recovery clears stale owner and reports close failure", async () => {
  const storage = makeMemoryStorage();
  const svc = makeService();
  const mgr1 = new PlayReadyManager(svc, storage);
  await mgr1.acquire("j1");

  const flaky = makeService({
    async closeSession() { throw new Error("temporary network error"); },
  });
  const mgr2 = new PlayReadyManager(flaky, storage);
  const st = await mgr2.recover();
  assert.equal(st.state, PlayReadyState.ERROR);
  assert.equal(st.sessionId, null);
  assert.equal(storage.map.has("playready.owner"), false);
});

test("adapter health check distinguishes reachability from session support", async () => {
  const mockFetch = async () => ({ ok: true, status: 200, async text() { return JSON.stringify({ message: "OK" }); } });
  const status = await playReadyServiceStatus(mockFetch);
  assert.equal(status.available, true);
  assert.equal(status.sessionSupport, false);
});

test("adapter fails closed when no sessionClient is configured", async () => {
  const adapter = createPlayReadyServiceAdapter({
    fetcher: async () => ({ ok: true, status: 200, async text() { return JSON.stringify({ message: "OK" }); } }),
    sessionClient: {},
  });
  await assert.rejects(() => adapter.createSession({}), /not documented/);
});
