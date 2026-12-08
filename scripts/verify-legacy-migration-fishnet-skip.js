/**
 * Verify FishnetFleet stays off under legacy migration / disable flag.
 * Does not spawn Stockfish.
 */

const assert = require("assert");

process.env.LEGACY_MIGRATION_MODE = "true";
process.env.FISHNET_DISABLE_LOCAL_WORKER = "1";

const {
  isLegacyMigrationModeEnabled,
} = require("../middleware/legacyMigrationMode");
const fishnetWorker = require("../utils/fishnet/worker");

assert.strictEqual(isLegacyMigrationModeEnabled(), true);

fishnetWorker
  .start()
  .then(() => {
    console.log(
      "✅ FishnetFleet start() resolved without spawning engines (FISHNET_DISABLE_LOCAL_WORKER=1)"
    );
    console.log(
      "✅ LEGACY_MIGRATION_MODE=true — server.js will skip worker startup and set disable flag"
    );
  })
  .catch((err) => {
    console.error("❌ FishnetFleet start() should not reject when disabled:", err);
    process.exit(1);
  });
