// PRD1 container storage and structural validation only.
// This module never exposes or uses the private-key section.
const PRD_KEY = "keyframe.prd";
const PRD_MAGIC = [0x50, 0x52, 0x44, 0x31]; // PRD1
const MAX_PRD_BYTES = 2 * 1024 * 1024;
const DEFAULT_STORAGE_QUOTA = 10 * 1024 * 1024;

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError("Expected PRD1 bytes");
}

function decodeBase64(value) {
  if (typeof value !== "string" || !value.length) throw new Error("No PRD1 data supplied");
  // Reject oversized payloads before allocating the decoded buffer.
  if (value.length > Math.ceil(MAX_PRD_BYTES / 3) * 4 + 4) {
    throw new Error("PRD1 file exceeds the 2 MiB limit");
  }
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Invalid base64 data");
  }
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
 * Validates the PRD1 envelope:
 * magic | uint32be metadata length | JSON metadata |
 * uint32be certificate-chain length | certificate bytes |
 * uint32be private-key length | private-key bytes
 *
 * Only metadata and section lengths are returned. Secret section bytes are
 * deliberately never returned, logged, or passed to another module.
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

function safeFileName(name) {
  if (typeof name !== "string") return "device.prd";
  const cleaned = name.replace(/[\\/\0-\x1f\x7f]/g, "_").trim().slice(0, 255);
  return cleaned || "device.prd";
}

function publicStatus(record) {
  return {
    installed: true,
    format: "PRD1",
    structurallyValidated: true,
    provisioned: false,
    provisioningStatus: "not-provisioned",
    name: record.name,
    size: record.size,
    importedAt: record.importedAt,
    meta: record.meta,
    certificateChainBytes: record.certificateChainBytes,
  };
}

async function importPrdFile(base64, name = "device.prd") {
  const bytes = decodeBase64(base64);
  const parsed = parsePrd1Strict(bytes);
  const record = {
    version: 1,
    name: safeFileName(name),
    size: bytes.length,
    importedAt: Date.now(),
    data: encodeBase64(bytes),
    meta: parsed.meta,
    certificateChainBytes: parsed.certificateChainBytes,
    privateKeyBytes: parsed.privateKeyBytes,
  };

  // Preflight the extension storage quota. The actual set is still guarded
  // because other extension contexts can write between this check and set().
  const storage = chrome.storage.local;
  const quota = Number(storage.QUOTA_BYTES) || DEFAULT_STORAGE_QUOTA;
  if (typeof storage.getBytesInUse === "function") {
    const [used, oldRecordBytes] = await Promise.all([
      storage.getBytesInUse(),
      storage.getBytesInUse(PRD_KEY),
    ]);
    const estimated = new TextEncoder().encode(JSON.stringify({ [PRD_KEY]: record })).byteLength;
    if (used - oldRecordBytes + estimated > quota) {
      throw new Error("Not enough extension storage space for this PRD1 file. Clear unused extension data and try again.");
    }
  }

  try {
    await storage.set({ [PRD_KEY]: record });
  } catch (err) {
    const message = String(err?.message || err || "");
    if (/quota|bytes|exceed/i.test(message)) {
      throw new Error("Chrome extension storage is full. Clear unused extension data and try again.");
    }
    throw new Error(`Could not save PRD1 file: ${message || "storage error"}`);
  }
  return getPrdStatus();
}

async function getPrdStatus() {
  const stored = await chrome.storage.local.get(PRD_KEY);
  const record = stored[PRD_KEY];
  if (!record) return { installed: false };

  // Detect old, partial, or externally corrupted records before presenting
  // them as a healthy import. Never return the binary to the UI.
  try {
    if (!record || record.version !== 1 || typeof record.data !== "string") throw new Error();
    const bytes = decodeBase64(record.data);
    const parsed = parsePrd1Strict(bytes);
    if (record.size !== bytes.length ||
        record.certificateChainBytes !== parsed.certificateChainBytes ||
        record.privateKeyBytes !== parsed.privateKeyBytes ||
        JSON.stringify(record.meta) !== JSON.stringify(parsed.meta)) throw new Error();
    return publicStatus(record);
  } catch {
    return { installed: false, corrupted: true, error: "Stored PRD1 record is invalid. Clear it and import the original file again." };
  }
}

async function clearPrd() {
  await chrome.storage.local.remove(PRD_KEY);
  return { installed: false };
}

export { PRD_KEY, MAX_PRD_BYTES, hasPrd1Magic, parsePrd1Strict, importPrdFile, getPrdStatus, clearPrd };
