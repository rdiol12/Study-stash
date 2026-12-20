import test from "node:test";
import assert from "node:assert/strict";
import {
  identifyPyPlayReadyPrd, importPyPlayReadyPrd,
  getPyPlayReadyPrdStatus, clearPyPlayReadyPrd, STORAGE_KEY,
} from "./prd-device.js";

const records = new Map();
globalThis.chrome = {
  storage: { local: {
    async set(values) { for (const [key, value] of Object.entries(values)) records.set(key, value); },
    async get(key) { return { [key]: records.get(key) }; },
    async remove(key) { records.delete(key); },
  } },
};

function sample() {
  return new Uint8Array([0x50, 0x52, 0x44, 0x03, 0x01, 0x02, 0x03]);
}

test("recognizes pyplayready PRD version 3 by its four-byte signature", () => {
  assert.deepEqual(identifyPyPlayReadyPrd(sample()), {
    format: "pyplayready-prd", formatVersion: 3, size: 7,
    recognized: true, structurallyValidated: false,
    credentialsStored: false, provisioned: false,
  });
});

test("rejects custom PRD1 and unknown headers", () => {
  assert.throws(() => identifyPyPlayReadyPrd(new Uint8Array([0x50, 0x52, 0x44, 0x31])), /Unrecognized/);
  assert.throws(() => identifyPyPlayReadyPrd(new Uint8Array([0, 1, 2, 3])), /Unrecognized/);
});

test("records identification metadata only; does not store file bytes", async () => {
  records.clear();
  const status = await importPyPlayReadyPrd(sample(), "../private-device.prd");
  assert.equal(status.installed, true);
  assert.equal(status.name, ".._private-device.prd");
  assert.equal(status.credentialsStored, false);
  assert.equal(status.structurallyValidated, false);
  assert.equal(status.provisioned, false);
  const record = records.get(STORAGE_KEY);
  assert.equal("data" in record, false);
  assert.equal("privateKey" in record, false);
  assert.deepEqual(await getPyPlayReadyPrdStatus(), status);
});

test("clear removes only the device identification record", async () => {
  records.set("keyframe.prd", { keep: true });
  await importPyPlayReadyPrd(sample(), "device.prd");
  await clearPyPlayReadyPrd();
  assert.equal(records.has(STORAGE_KEY), false);
  assert.equal(records.has("keyframe.prd"), true);
});

test("rejects oversized files", () => {
  assert.throws(() => identifyPyPlayReadyPrd(new Uint8Array(4 * 1024 * 1024 + 1)), /4 MiB/);
});
