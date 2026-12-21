import test from "node:test";
import assert from "node:assert/strict";
import { PlayReadySessionStore } from "./playready-session-store.js";

function memoryStorage() {
  const data = {};
  return {
    data,
    async get(key) { return { [key]: data[key] }; },
    async set(value) { Object.assign(data, value); },
  };
}

test("stores only session identifiers and expiration metadata by media", async () => {
  const storage = memoryStorage();
  const store = new PlayReadySessionStore(storage);
  await store.save("asset-a", { sessionId: "session-a", expiration: Date.now() + 60000 });
  await store.save("asset-b", { sessionId: "session-b", expiration: null });
  assert.deepEqual((await store.list("asset-a")).map(x => x.sessionId), ["session-a"]);
  const raw = storage.data["playready.persistentSessions.v1"];
  assert.deepEqual(raw["asset-a"], [{ sessionId: "session-a", expiration: raw["asset-a"][0].expiration }]);
  assert.equal(JSON.stringify(raw).includes("contentKey"), false);
});

test("replaces duplicate IDs and removes expired records", async () => {
  const storage = memoryStorage();
  const store = new PlayReadySessionStore(storage);
  await store.save("asset", { sessionId: "same", expiration: null });
  await store.save("asset", { sessionId: "same", expiration: Date.now() + 30000 });
  storage.data["playready.persistentSessions.v1"].asset.push({ sessionId: "expired", expiration: Date.now() - 1 });
  const records = await store.list("asset");
  assert.equal(records.length, 1);
  assert.equal(records[0].sessionId, "same");
});

test("removes one session or clears one media without affecting other media", async () => {
  const store = new PlayReadySessionStore(memoryStorage());
  await store.save("a", { sessionId: "one" });
  await store.save("a", { sessionId: "two" });
  await store.save("b", { sessionId: "three" });
  await store.remove("a", "one");
  assert.deepEqual((await store.list("a")).map(x => x.sessionId), ["two"]);
  await store.clear("a");
  assert.deepEqual(await store.list("a"), []);
  assert.deepEqual((await store.list("b")).map(x => x.sessionId), ["three"]);
});

test("rejects malformed identifiers and session records", async () => {
  const store = new PlayReadySessionStore(memoryStorage());
  assert.throws(() => store.list(""), /mediaId/);
  assert.throws(() => store.save("a", { sessionId: "" }), /persistent session/);
  assert.throws(() => store.remove("a", ""), /sessionId/);
});
