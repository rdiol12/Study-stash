// PRD1 container storage and structural validation only.
// This module never exposes or uses the private-key section.
const PRD_KEY = "keyframe.prd";
const PRD_MAGIC = [0x50, 0x52, 0x44, 0x31]; // PRD1
const MAX_PRD_BYTES = 2 * 1024 * 1024;

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError("Expected PRD1 bytes");
}

function decodeBase64(value) {
  if (typeof value !== "string" || !value.length) throw new Error("No PRD1 data supplied");
  let binary;
  try { binary = atob(value); } catch { throw new Error("Invalid base64 data"); }
  if (binary.length > MAX_PRD_BYTES) throw new Error("PRD1 file exceeds the 2 MiB limit");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hasPrd1Magic(input) {
  const bytes = toBytes(input);
  return bytes.length >= 4 && PRD_MAGIC.every((v, i) => bytes[i] === v);
}

/**
 * Strictly validates the PRD1 envelope:
 * magic | uint32be metadata length | JSON metadata |
 * uint32be certificate-chain length | certificate bytes |
 * uint32be private-key length | private-key bytes
 *
 * Only metadata and section lengths are returned. Secret section bytes are
 * deliberately never returned, decoded, logged, or passed to another module.
 */
function parsePrd1Strict(input) {
  const bytes = toBytes(input);
  if (bytes.length > MAX_PRD_BYTES) throw new Error("PRD1 file exceeds the 2 MiB limit");
  if (bytes.length < 16 || !hasPrd1Magic(bytes)) throw new Error("Invalid PRD1 header");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 4;

  const readLength = (section) => {
    if (offset + 4 > bytes.length) throw new Error(`Truncated ${section} length`);
    const length = view.getUint32(offset, false);
    offset += 4;
    if (length > bytes.length - offset) throw new Error(`Truncated ${section} section`);
    const start = offset;
    offset += length;
    return { start, length };
  };

  const metadataSection = readLength("metadata");
  let meta;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(metadataSection.start, metadataSection.start + metadataSection.length)
    );
    meta = JSON.parse(json);
  } catch {
    throw new Error("PRD1 metadata is not valid UTF-8 JSON");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new Error("PRD1 metadata must be a JSON object");
  }

  const certChain = readLength("certificate chain");
  const privateKey = readLength("private-key");
  if (offset !== bytes.length) throw new Error("Unexpected trailing data in PRD1 file");
  if (!certChain.length) throw new Error("PRD1 certificate-chain section is empty");
  if (!privateKey.length) throw new Error("PRD1 private-key section is empty");

  return {
    meta,
    certificateChainBytes: certChain.length,
    privateKeyBytes: privateKey.length,
    totalBytes: bytes.length,
  };
}

function encodeBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function importPrdFile(base64, name = "device.prd") {
  const bytes = decodeBase64(base64);
  const parsed = parsePrd1Strict(bytes);
  const record = {
    version: 1,
    name: String(name).slice(0, 255) || "device.prd",
    size: bytes.length,
    importedAt: Date.now(),
    data: encodeBase64(bytes),
    meta: parsed.meta,
    certificateChainBytes: parsed.certificateChainBytes,
    privateKeyBytes: parsed.privateKeyBytes,
  };
  await chrome.storage.local.set({ [PRD_KEY]: record });
  return getPrdStatus();
}

async function getPrdStatus() {
  const stored = await chrome.storage.local.get(PRD_KEY);
  const record = stored[PRD_KEY];
  if (!record) return { installed: false };
  return {
    installed: true,
    name: record.name,
    size: record.size,
    importedAt: record.importedAt,
    meta: record.meta,
    certificateChainBytes: record.certificateChainBytes,
    privateKeyBytes: record.privateKeyBytes,
  };
}

async function getPrd() {
  // Deliberately return status only; never expose the stored binary to callers.
  return getPrdStatus();
}

async function clearPrd() {
  await chrome.storage.local.remove(PRD_KEY);
  return { installed: false };
}

export { PRD_KEY, MAX_PRD_BYTES, hasPrd1Magic, parsePrd1Strict, importPrdFile, getPrd, getPrdStatus, clearPrd };
