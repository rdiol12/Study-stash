import test from "node:test";
import assert from "node:assert/strict";
import { createPlayReadyJobRunner } from "./playready-job-runner.js";

const validPrd = {
  installed: true,
  format: "PRD1",
  structurallyValidated: true,
  name: "device.prd1",
  size: 512,
  certificateChainBytes: 128,
  provisioned: false,
};

function makeRunner({ status = validPrd, overrides = {} } = {}) {
  const calls = [];
  const manager = {
    async acquire(id, options) { calls.push(["acquire", id, options]); },
    async release(id) { calls.push(["release", id]); },
    ...overrides,
  };
  const runner = createPlayReadyJobRunner({
    playReadyManager: manager,
    getPrdStatus: async () => status,
  });
  return { runner, calls };
}

test("validates PRD1 metadata without returning device key material", async () => {
  const { runner } = makeRunner();
  const meta = await runner.assertPrdMetadataPresent();
  assert.deepEqual(meta, {
    format: "PRD1",
    name: "device.prd1",
    size: 512,
    certificateChainBytes: 128,
    structurallyValidated: true,
    provisioned: false,
  });
  assert.equal("privateKeyBytes" in meta, false);
  assert.equal("data" in meta, false);
});

test("rejects missing or corrupted PRD1 before acquiring a session", async () => {
  for (const status of [{ installed: false }, { installed: false, corrupted: true }]) {
    const { runner, calls } = makeRunner({ status });
    await assert.rejects(() => runner.runJob("job-1", {}, async () => "unused"));
    assert.deepEqual(calls, []);
  }
});

test("acquires, runs callback, and releases after success", async () => {
  const { runner, calls } = makeRunner();
  const result = await runner.runJob("job-2", { purpose: "authorized-playback" }, async ({ prd }) => {
    calls.push(["run", prd.provisioned]);
    return "complete";
  });
  assert.equal(result, "complete");
  assert.deepEqual(calls, [
    ["acquire", "job-2", { purpose: "authorized-playback" }],
    ["run", false],
    ["release", "job-2"],
  ]);
});

test("releases after callback failure and preserves the callback error", async () => {
  const { runner, calls } = makeRunner();
  await assert.rejects(
    () => runner.runJob("job-3", {}, async () => {
      calls.push(["run"]);
      throw new Error("authorized handler failed");
    }),
    /authorized handler failed/
  );
  assert.deepEqual(calls.map((c) => c[0]), ["acquire", "run", "release"]);
});

test("surfaces release failures instead of hiding leaked sessions", async () => {
  const { runner } = makeRunner({
    overrides: { async release() { throw new Error("session close failed"); } },
  });
  await assert.rejects(
    () => runner.runJob("job-4", {}, async () => "done"),
    /session close failed/
  );
});

test("rejects an absent job callback", async () => {
  const { runner, calls } = makeRunner();
  await assert.rejects(() => runner.runJob("job-5"), /authorized job callback/);
  assert.deepEqual(calls, []);
});
