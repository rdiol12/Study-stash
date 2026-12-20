import test from "node:test";
import assert from "node:assert/strict";
import { playReadyServiceStatus } from "./playready-service.js";

test("reports the pyplayready service online only for the documented ping body", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls++;
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    return { ok: true, json: async () => ({ message: "OK" }) };
  };
  try {
    const result = await playReadyServiceStatus();
    assert.equal(result.available, true);
    assert.match(result.endpoint, /^http:\/\/(127\.0\.0\.1|localhost):7723\/$/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports offline after both localhost endpoints fail", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("connection refused");
  };
  try {
    const result = await playReadyServiceStatus();
    assert.equal(result.available, false);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not treat an unrelated HTTP response as a healthy service", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ status: "running" }),
  });
  try {
    const result = await playReadyServiceStatus();
    assert.equal(result.available, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
