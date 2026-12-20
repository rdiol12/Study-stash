import test from "node:test";
import assert from "node:assert/strict";
import { playReadyServiceStatus } from "./playready-service.js";

const okResponse = () => ({
  ok: true,
  status: 200,
  async text() { return JSON.stringify({ message: "OK" }); },
});

test("reports the pyplayready service online only for the documented ping body", async () => {
  let calls = 0;
  const result = await playReadyServiceStatus(async (url, options) => {
    calls++;
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    return okResponse();
  });
  assert.equal(result.available, true);
  assert.equal(result.sessionSupport, false);
  assert.match(result.endpoint, /^http:\/\/(127\.0\.0\.1|localhost):7723\/$/);
  assert.equal(calls, 1);
});

test("reports offline after both localhost endpoints fail", async () => {
  let calls = 0;
  const result = await playReadyServiceStatus(async () => {
    calls++;
    throw new Error("connection refused");
  });
  assert.equal(result.available, false);
  assert.equal(calls, 2);
});

test("does not treat an unrelated HTTP response as a healthy service", async () => {
  const result = await playReadyServiceStatus(async () => ({
    ok: true, status: 200, async text() { return JSON.stringify({ status: "running" }); },
  }));
  assert.equal(result.available, false);
});
