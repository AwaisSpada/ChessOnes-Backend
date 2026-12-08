/**
 * Render-only legacy migration gate.
 *
 * Enable with LEGACY_MIGRATION_MODE=true on the Render service only.
 * Do NOT enable on AWS.
 *
 * Returns HTTP 401 JSON so the existing mobile Axios interceptor can clear
 * local session (it only clears on 401, not 503):
 *   { "message": "..." }
 *
 * Soft-fail paths in the mobile client (/users/me, /auth/me, /preferences)
 * intentionally do NOT clear session on 401. Session clear still happens when
 * any other /api call returns 401 (friends, games, stats, etc.).
 *
 * Auth endpoints also return 401 with the same message so login/signup/social
 * cannot succeed and parseApiError/getLoginErrorMessage can show the text.
 *
 * Rotate JWT_SECRET in Render env to invalidate all previously issued JWTs.
 */

const LEGACY_MIGRATION_MESSAGE =
  "Your ChessOnes app is outdated. Please update to the latest version to continue playing.";

function isLegacyMigrationModeEnabled() {
  const raw = String(process.env.LEGACY_MIGRATION_MODE || "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function isHealthPath(req) {
  const path = String(req.path || "");
  const original = String(req.originalUrl || "").split("?")[0];
  const candidates = [path, original];
  return candidates.some(
    (p) =>
      p === "/health" ||
      p === "/api/health" ||
      p === "/healthz" ||
      p === "/api/healthz" ||
      p === "/ready" ||
      p === "/api/ready"
  );
}

function legacyMigrationPayload() {
  return {
    message: LEGACY_MIGRATION_MESSAGE,
  };
}

/**
 * Express middleware: block all /api traffic (except health) with 401 JSON.
 * Mount early, before API routes.
 */
function legacyMigrationHttpMiddleware(req, res, next) {
  if (!isLegacyMigrationModeEnabled()) {
    return next();
  }

  if (isHealthPath(req)) {
    return next();
  }

  // Only gate API traffic; leave non-API (redirects, static) alone if any.
  const original = String(req.originalUrl || "");
  if (!original.startsWith("/api")) {
    return next();
  }

  res.set("Cache-Control", "no-store");
  return res.status(401).json(legacyMigrationPayload());
}

/**
 * Force-disconnect Socket.IO clients while migration mode is on.
 * Call once after server listen, and from the connection handler.
 */
function disconnectAllSocketsForLegacyMigration(io) {
  if (!isLegacyMigrationModeEnabled() || !io) return;

  try {
    io.emit("LEGACY_MIGRATION", legacyMigrationPayload());
  } catch (_) {
    // ignore emit failures during teardown
  }

  try {
    io.disconnectSockets(true);
  } catch (err) {
    console.error(
      "[LEGACY_MIGRATION] disconnectSockets failed:",
      err && err.message ? err.message : err
    );
  }
}

/**
 * Reject new Socket.IO connections immediately in migration mode.
 */
function attachLegacyMigrationSocketGuard(io) {
  if (!isLegacyMigrationModeEnabled() || !io) return;

  io.on("connection", (socket) => {
    try {
      socket.emit("LEGACY_MIGRATION", legacyMigrationPayload());
    } catch (_) {
      // ignore
    }
    socket.disconnect(true);
  });
}

function logLegacyMigrationStartup() {
  if (!isLegacyMigrationModeEnabled()) return;

  console.warn(
    "[LEGACY_MIGRATION] Mode ON — API returns 401 JSON (session-clear compatible); sockets are disconnected."
  );
  console.warn(
    "[LEGACY_MIGRATION] FishnetFleet / Stockfish review workers are skipped on this temporary deploy."
  );
  console.warn(
    "[LEGACY_MIGRATION] Rotate JWT_SECRET in Render Environment Variables to invalidate all existing Render JWTs."
  );
}

module.exports = {
  LEGACY_MIGRATION_MESSAGE,
  isLegacyMigrationModeEnabled,
  legacyMigrationPayload,
  legacyMigrationHttpMiddleware,
  disconnectAllSocketsForLegacyMigration,
  attachLegacyMigrationSocketGuard,
  logLegacyMigrationStartup,
};
