// Safe identification for pyplayready device files.
// This module deliberately does not parse, expose, store, or use device credentials.
const STORAGE_KEY = "keyframe.pyplayreadyDevice";
const MAX_DEVICE_FILE_BYTES = 4 * 1024 * 1024;

function safeName(name) {
  if (typeof name !== "string") return "device.prd";
  return name.replace(/[\\/\0-\x1f\x7f]/g, "_").trim().slice(0, 255) || "device.prd";
}

function identifyPyPlayReadyPrd(input, validation) {
  let bytes;
  if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else throw new TypeError("Expected PlayReady device-file bytes");

  if (bytes.length < 1) throw new Error("Device file is empty");
  if (bytes.length > MAX_DEVICE_FILE_BYTES) throw new Error("Device file exceeds the 4 MiB metadata limit");
  if (validation?.deviceValidated !== true) {
    throw new Error("Device file has not passed pyplayready Device.load() validation");
  }
  return {
    format: "pyplayready-device",
    size: bytes.length,
    recognized: true,
    structurallyValidated: true,
    credentialsStored: false,
    provisioned: false,
  };
}

async function importPyPlayReadyPrd(input, name = "device.prd", validation) {
  const identified = identifyPyPlayReadyPrd(input, validation);
  const record = {
    version: 1,
    format: identified.format,
    name: safeName(name),
    size: identified.size,
    importedAt: Date.now(),
    credentialsStored: false,
    structurallyValidated: true,
  };
  await chrome.storage.local.set({ [STORAGE_KEY]: record });
  return publicStatus(record);
}

function publicStatus(record) {
  return {
    installed: true,
    format: record.format,
    recognized: true,
    structurallyValidated: record.structurallyValidated === true,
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
  if (record.version !== 1 || record.format !== "pyplayready-device" ||
      record.structurallyValidated !== true || record.credentialsStored !== false ||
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
