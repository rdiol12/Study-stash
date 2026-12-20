import test from "node:test";
import assert from "node:assert/strict";
import {
  hasPrd1Magic, parsePrd1Strict, importPrdFile, getPrdStatus, clearPrd,
} from "./prd-store.js";

const storage = new Map();
globalThis.chrome = {
  storage: {
    local: {
      async set(values) { for (const [key, value] of Object.entries(values)) storage.set(key, value); },
      async get(key) { return { [key]: storage.get(key) }; },
      async remove(key) { storage.delete(key); },
    },
  },
};

function makePrd({ magic = [0x50, 0x52, 0x44, 0x31], trailing = [], metadata = '{"format":"PRD1"}' } = {}) {
  const meta = new TextEncoder().encode(metadata);
  const cert = new Uint8Array([1, 2, 3]);
  const key = new Uint8Array([4, 5, 6, 7]);
  const total = 4 + 4 + meta.length + 4 + cert.length + 4 + key.length + trailing.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(magic, 0);
  let offset = 4;
  view.setUint32(offset, meta.length, false); offset += 4;
  out.set(meta, offset); offset += meta.length;
  view.setUint32(offset, cert.length, false); offset += 4;
  out.set(cert, offset); offset += cert.length;
  view.setUint32(offset, key.length, false); offset += 4;
  out.set(key, offset); offset += key.length;
  out.set(trailing, offset);
  return out;
}

test("recognizes PRD1 magic", () => {
  assert.equal(hasPrd1Magic(makePrd()), true);
  assert.equal(hasPrd1Magic(new Uint8Array([0, 1, 2, 3])), false);
});

test("parses metadata and section lengths without returning secret bytes", () => {
  const parsed = parsePrd1Strict(makePrd());
  assert.deepEqual(parsed.meta, { format: "PRD1" });
  assert.equal(parsed.certificateChainBytes, 3);
  assert.equal(parsed.privateKeyBytes, 4);
  assert.equal("privateKey" in parsed, false);
  assert.equal("certChain" in parsed, false);
});

test("rejects invalid magic", () => {
  assert.throws(() => parsePrd1Strict(makePrd({ magic: [0, 0, 0, 0] })), /header/);
});

test("rejects malformed metadata JSON", () => {
  assert.throws(() => parsePrd1Strict(makePrd({ metadata: "not-json" })), /metadata/);
});

test("rejects truncated sections", () => {
  const valid = makePrd();
  assert.throws(() => parsePrd1Strict(valid.subarray(0, valid.length - 2)), /Truncated/);
});

test("rejects trailing bytes", () => {
  assert.throws(() => parsePrd1Strict(makePrd({ trailing: [0] })), /trailing/);
});

test("rejects files over 2 MiB", () => {
  assert.throws(() => parsePrd1Strict(new Uint8Array(2 * 1024 * 1024 + 1)), /2 MiB/);
});

test("imports, reports status, and clears the stored record", async () => {
  storage.clear();
  const bytes = makePrd();
  const status = await importPrdFile(Buffer.from(bytes).toString("base64"), "test-device.prd");
  assert.equal(status.installed, true);
  assert.equal(status.name, "test-device.prd");
  assert.equal((await getPrdStatus()).installed, true);
  assert.deepEqual(await clearPrd(), { installed: false });
  assert.equal((await getPrdStatus()).installed, false);
});
