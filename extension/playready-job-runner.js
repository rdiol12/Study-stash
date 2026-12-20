// PlayReady job lifecycle orchestration only.
// The callback must be supplied by a separately reviewed, authorized playback
// integration. This module does not fetch manifests, request licenses, handle
// device credentials, decrypt media, or alter the Widevine / Practicu paths.

export function createPlayReadyJobRunner({ playReadyManager, getPrdStatus }) {
  if (!playReadyManager || typeof playReadyManager.acquire !== "function" ||
      typeof playReadyManager.release !== "function") {
    throw new Error("A PlayReady manager with acquire/release is required");
  }
  if (typeof getPrdStatus !== "function") {
    throw new Error("getPrdStatus is required");
  }

  async function assertPrdMetadataPresent() {
    const status = await getPrdStatus();
    if (!status || !status.installed || status.corrupted) {
      throw new Error(status?.error || "Import a structurally valid PRD1 file first");
    }
    if (status.format !== "PRD1" || status.structurallyValidated !== true) {
      throw new Error("Stored device file has not passed PRD1 structural validation");
    }
    return Object.freeze({
      format: "PRD1",
      name: status.name,
      size: status.size,
      certificateChainBytes: status.certificateChainBytes,
      structurallyValidated: true,
      provisioned: false,
    });
  }

  async function runJob(jobId, options = {}, runAuthorizedJob) {
    if (typeof jobId !== "string" || !jobId.trim()) {
      throw new Error("jobId is required");
    }
    if (typeof runAuthorizedJob !== "function") {
      throw new Error("An authorized job callback is required");
    }

    const prd = await assertPrdMetadataPresent();
    // The manager's service adapter remains the authority for session support
    // and fails closed when no documented sessionClient is configured.
    await playReadyManager.acquire(jobId, options);
    try {
      return await runAuthorizedJob({ prd });
    } finally {
      // Do not suppress cleanup failures: callers must see a session that
      // could not be released rather than silently reporting success.
      await playReadyManager.release(jobId);
    }
  }

  return { assertPrdMetadataPresent, runJob };
}
