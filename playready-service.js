// Minimal health check for a locally installed pyplayready service.
// This deliberately checks reachability only; it does not send device material,
// create CDM sessions, relay license challenges, or expose content keys.
const ENDPOINTS = [
  "http://127.0.0.1:7723/",
  "http://localhost:7723/",
];
const TIMEOUT_MS = 2500;

export async function playReadyServiceStatus() {
  const errors = [];
  for (const endpoint of ENDPOINTS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        errors.push(`${endpoint} returned HTTP ${response.status}`);
        continue;
      }
      let payload = null;
      try { payload = await response.json(); } catch { /* empty health body */ }
      if (payload && payload.message === "OK") {
        return { available: true, endpoint, message: "pyplayready service is responding" };
      }
      errors.push(`${endpoint} returned an unexpected health response`);
    } catch (error) {
      errors.push(error && error.name === "AbortError"
        ? `${endpoint} timed out`
        : `${endpoint} is unreachable`);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    available: false,
    endpoint: ENDPOINTS[0],
    message: "pyplayready service is not responding on localhost:7723",
    error: errors.join("; "),
  };
}
