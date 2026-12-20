// Safe identification for pyplayready device files.
// This module deliberately does not parse, expose, store, or use device credentials.
const STORAGE_KEY = "keyframe.pyplayreadyDevice";
const MAGIC = [0x50, 0x52, 0x44, 0x03]; // "PRD" + format version 3
const MAX_DEVICE_FILE_BYTES = 4 * 1024 * 1024;

function safeName(name) {
  if (typeof name !== "string") return "device.prd";
  return name.replace(/[\\/\0-\x1f\x7f]/g, "_").trim().slice(0, 255) || "device.prd";
}

function identifyPyPlayReadyPrd(input) {
  let bytes;
  if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else throw new TypeError("Expected PRD device-file bytes");

  if (bytes.length < 4) throw new Error("File is too short to contain a device-file header");
  if (bytes.length > MAX_DEVICE_FILE_BYTES) throw new Error("Device file exceeds the 4 MiB identification limit");
  if (!MAGIC.every((value, index) => bytes[index] === value)) {
    throw new Error("Unrecognized device file. Expected pyplayready PRD format (PRD\\x03) or the custom PRD1 container.");
  }
  return {
    format: "pyplayready-prd",
    formatVersion: 3,
    size: bytes.length,
    recognized: true,
    structurallyValidated: false,
    credentialsStored: false,
    provisioned: false,
  };
}

async function importPyPlayReadyPrd(input, name = "device.prd") {
  const identified = identifyPyPlayReadyPrd(input);
  const record = {
    version: 1,
    format: identified.format,
    formatVersion: identified.formatVersion,
    name: safeName(name),
    size: identified.size,
    importedAt: Date.now(),
    credentialsStored: false,
  };
  await chrome.storage.local.set({ [STORAGE_KEY]: record });
  return publicStatus(record);
}

function publicStatus(record) {
  return {
    installed: true,
    format: record.format,
    formatVersion: record.formatVersion,
    recognized: true,
    structurallyValidated: false,
    credentialsStored: false,
    provisioned: false,
    name: record.name,
    size: record.size,
    importedAt: record.importedAt,
  };
}

async function getPyPlayReadyPrdStatus() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const record = stored[STORAGE_KEY];
  if (!record) return { installed: false };
  if (record.version !== 1 || record.format !== "pyplayready-prd" ||
      record.formatVersion !== 3 || record.credentialsStored !== false ||
      !Number.isSafeInteger(record.size) || record.size < 4 ||
      typeof record.name !== "string") {
    return { installed: false, corrupted: true, error: "Stored device-file identification record is invalid. Clear it and identify the original file again." };
  }
  return publicStatus(record);
}

async function clearPyPlayReadyPrd() {
  await chrome.storage.local.remove(STORAGE_KEY);
  return { installed: false };
}

export {
  STORAGE_KEY,
  identifyPyPlayReadyPrd,
  importPyPlayReadyPrd,
  getPyPlayReadyPrdStatus,
  clearPyPlayReadyPrd,
};
