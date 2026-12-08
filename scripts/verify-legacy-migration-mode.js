/**
 * Local verification for Render legacy migration middleware (no deploy, no Mongo).
 *
 * Usage:
 *   LEGACY_MIGRATION_MODE=true node scripts/verify-legacy-migration-mode.js
 *   LEGACY_MIGRATION_MODE=false node scripts/verify-legacy-migration-mode.js
 */

const assert = require("assert");
const {
  isLegacyMigrationModeEnabled,
  legacyMigrationPayload,
  LEGACY_MIGRATION_MESSAGE,
  legacyMigrationHttpMiddleware,
} = require("../middleware/legacyMigrationMode");

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function runCase(label, req, expectNext, expectStatus, expectMessage) {
  let nextCalled = false;
  const res = mockRes();
  legacyMigrationHttpMiddleware(req, res, () => {
    nextCalled = true;
  });

  if (expectNext) {
    assert.strictEqual(nextCalled, true, `${label}: expected next()`);
  } else {
    assert.strictEqual(nextCalled, false, `${label}: expected blocked`);
    assert.strictEqual(res.statusCode, expectStatus, `${label}: status`);
    assert.deepStrictEqual(res.body, { message: expectMessage }, `${label}: body`);
  }
  console.log(`✅ ${label}`);
}

console.log("LEGACY_MIGRATION_MODE enabled?", isLegacyMigrationModeEnabled());
console.log("payload:", legacyMigrationPayload());

if (isLegacyMigrationModeEnabled()) {
  assert.strictEqual(
    legacyMigrationPayload().message,
    LEGACY_MIGRATION_MESSAGE
  );

  const blocked = [
    ["/api/auth/login", "/login"],
    ["/api/auth/signup", "/signup"],
    ["/api/auth/google", "/google"],
    ["/api/auth/apple", "/apple"],
    ["/api/users/me", "/me"],
    ["/api/friends", "/"],
    ["/api/games", "/"],
    ["/api/stats/overview", "/overview"],
  ];

  for (const [originalUrl, path] of blocked) {
    runCase(
      `401 blocks ${originalUrl}`,
      { path, originalUrl, method: "GET" },
      false,
      401,
      LEGACY_MIGRATION_MESSAGE
    );
  }

  runCase(
    "allows /api/health",
    { path: "/api/health", originalUrl: "/api/health", method: "GET" },
    true
  );
  runCase(
    "allows /health",
    { path: "/health", originalUrl: "/health", method: "GET" },
    true
  );
  runCase(
    "allows non-api",
    { path: "/join/x", originalUrl: "/join/x", method: "GET" },
    true
  );
} else {
  runCase(
    "passthrough when mode off",
    { path: "/login", originalUrl: "/api/auth/login", method: "POST" },
    true
  );
}

console.log("All legacy migration middleware checks passed.");
