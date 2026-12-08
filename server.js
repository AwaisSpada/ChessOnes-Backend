

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { createServer } = require("http");
const { Server } = require("socket.io");
const User = require("./models/User");
const Game = require("./models/Game");
const GameInvitation = require("./models/GameInvitation");
const Stats = require("./models/Stats");
const { appendArenaChatMessage } = require("./utils/arenaChat");
require("dotenv").config();
const { initFirebaseAdmin } = require("./utils/firebaseAdmin");
initFirebaseAdmin();
const {
  isLegacyMigrationModeEnabled,
  legacyMigrationHttpMiddleware,
  legacyMigrationPayload,
  disconnectAllSocketsForLegacyMigration,
  logLegacyMigrationStartup,
} = require("./middleware/legacyMigrationMode");

// Temporary Render migration deploy: no Stockfish / FishnetFleet needed.
// Also covers any later require("./utils/fishnet/worker").start() calls.
if (isLegacyMigrationModeEnabled()) {
  process.env.FISHNET_DISABLE_LOCAL_WORKER = "1";
}

const app = express();

// ✅ Fix: trust proxy so express-rate-limit works on Render
app.set("trust proxy", 1);

const server = createServer(app);
const io = new Server(server, {
  // Live Wi‑Fi/cellular: 1.5s/2s was too aggressive → drop → miss move-made (false "premoves").
  // Defaults (~25s/20s) are too slow for dead sockets; 10s/20s is a practical middle.
  pingInterval: 10000,
  pingTimeout: 20000,
  cors: {
    origin: [
      process.env.FRONTEND_URL || "https://www.chessones.com",
      "https://chessones-frontend-v2.vercel.app", // Current production frontend
      "https://chessones.com",
      "https://www.chessones.com",
      "http://localhost:3000", // allow local dev
      "http://localhost:3001",
      "http://localhost:3002",
      "http://localhost:3003",
      "http://localhost:3004",
      "http://localhost:3005", // allow local dev
    ],
    methods: ["GET", "POST"],
    credentials: true,
  },
});

app.set("io", io);

console.log("Allowed origin (Socket.io):", process.env.FRONTEND_URL);

// CORS configuration - must be before helmet to work properly
const allowedOrigins = [
  process.env.FRONTEND_URL || "https://www.chessones.com",
  "https://chessones-frontend-v2.vercel.app",
  "https://chessones.com",
  "https://www.chessones.com",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:3002",
  "http://localhost:3003",
  "http://localhost:3004",
  "http://localhost:3005",
];

console.log("Allowed CORS origins:", allowedOrigins);

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) return callback(null, true);
      
      // Check if origin is in allowed list
      if (allowedOrigins.indexOf(origin) !== -1) {
        callback(null, true);
      } else {
        // Log rejected origin for debugging
        console.log("CORS rejected origin:", origin);
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "X-App-Platform",
      "X-App-Version",
      "X-App-Build",
    ],
    exposedHeaders: ["Content-Type", "Authorization"],
  })
);

// Security middleware (after CORS)
// Configure helmet to allow CORS - disable crossOriginEmbedderPolicy only
app.use(helmet({
  crossOriginEmbedderPolicy: false,
}));

// Rate limiting
// NOTE:
// - The original limit (100 requests / 15min per IP) was too low for active chess games
//   and could trigger "Too many requests, please try again later." during normal play.
// - We relax this limit so gameplay (moves, bot calls, stats updates) does not trip it.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Allow much higher throughput per IP; can be overridden via env if needed
  max: parseInt(process.env.RATE_LIMIT_MAX || "1000", 10),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api/", limiter);

// Body parsing middleware
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Render health probes (kept open even during legacy migration mode).
app.get(["/health", "/api/health", "/healthz", "/api/healthz"], (req, res) => {
  res.status(200).json({
    ok: true,
    legacyMigrationMode: isLegacyMigrationModeEnabled(),
  });
});

// Render-only legacy migration: 401 JSON for all other /api routes (incl. auth).
// 401 matches mobile Axios session-clear interceptor (503 does not).
// Enable with LEGACY_MIGRATION_MODE=true on Render only — never on AWS.
app.use(legacyMigrationHttpMiddleware);

// MongoDB connection
const mongoUriRaw = process.env.MONGODB_URI || "mongodb://localhost:27017/chessones";
function rewriteSrvUriWithDig(mongoUri) {
  if (!mongoUri.startsWith("mongodb+srv://")) return mongoUri;
  try {
    const { execFileSync } = require("child_process");
    const withoutProtocol = mongoUri.slice("mongodb+srv://".length);
    const at = withoutProtocol.lastIndexOf("@");
    if (at < 0) return mongoUri;
    const creds = withoutProtocol.slice(0, at);
    const rest = withoutProtocol.slice(at + 1);
    const slash = rest.indexOf("/");
    const hostPort = slash >= 0 ? rest.slice(0, slash) : rest;
    const pathAndQuery = slash >= 0 ? rest.slice(slash) : "/";
    const host = hostPort.split(":")[0].split("?")[0];
    const out = execFileSync("dig", ["+short", "SRV", `_mongodb._tcp.${host}`], {
      encoding: "utf8",
      timeout: 8000,
    });
    const seeds = out
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        return `${parts[3].replace(/\.$/, "")}:${parts[2]}`;
      });
    if (!seeds.length) return mongoUri;
    const qIdx = pathAndQuery.indexOf("?");
    const dbPath =
      (qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery.split("?")[0]) || "/chessones";
    return `mongodb://${creds}@${seeds.join(",")}${dbPath}?tls=true&authSource=admin&retryWrites=true&w=majority`;
  } catch (err) {
    console.warn("Mongo SRV dig fallback skipped:", err.message);
    return mongoUri;
  }
}
const mongoUri =
  process.env.NODE_ENV === "development" ? rewriteSrvUriWithDig(mongoUriRaw) : mongoUriRaw;
console.log("🔌 Connecting to MongoDB:", mongoUri.replace(/\/\/.*@/, "//***:***@")); // Hide credentials
mongoose
  .connect(mongoUri, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
    family: 4,
    serverSelectionTimeoutMS: 20000,
  })
  .then(() => {
    console.log("✅ MongoDB connected successfully");
    // Verify puzzle counts on connection
    const Puzzle = require("./models/Puzzle");
    const DailyPuzzle = require("./models/DailyPuzzle");
    Promise.all([
      Puzzle.countDocuments(),
      DailyPuzzle.countDocuments(),
      DailyPuzzle.countDocuments({ usedOnDateKey: null }),
    ])
      .then(([puzzleCount, dailyCount, dailyUnused]) => {
        console.log(`📊 Puzzles in database: ${puzzleCount}`);
        console.log(
          `📊 Daily puzzles in database: ${dailyCount} (${dailyUnused} unused in pool)`,
        );
      })
      .catch((err) => {
        console.error("Error counting puzzles:", err);
      });

    const { ensureClientGameIdIndex } = require("./utils/ensureClientGameIdIndex");
    void ensureClientGameIdIndex(Game).catch((err) => {
      console.error("[Game] clientGameId index repair failed:", err);
    });

    // A restart drops every socket, so any "online"/"in-game" row is stale and
    // would otherwise show friends as online forever.
    void User.updateMany(
      { status: { $in: ["online", "in-game"] } },
      { $set: { status: "offline" } }
    )
      .then(({ modifiedCount }) => {
        if (modifiedCount) {
          console.log(`👥 Reset ${modifiedCount} stale presence rows to offline`);
        }
      })
      .catch((err) => {
        console.error("[Presence] stale status reset failed:", err.message);
      });

    const { startDailyPuzzleMidnightScheduler } = require("./utils/daily-puzzle-cron");
    startDailyPuzzleMidnightScheduler().catch((err) => {
      console.error("[Daily Puzzle] scheduler startup failed:", err);
    });

    const { syncCustomArenaStatuses } = require("./utils/customArenaLifecycle");
    const FIVE_MINUTES_MS = 5 * 60 * 1000;
    void syncCustomArenaStatuses(io).catch((err) => {
      console.error("[Custom Arena] initial lifecycle sync failed:", err);
    });
    setInterval(() => {
      void syncCustomArenaStatuses(io).catch((err) => {
        console.error("[Custom Arena] lifecycle sync failed:", err);
      });
    }, FIVE_MINUTES_MS);
  })
  .catch((err) => console.error("MongoDB connection error:", err));

// Routes
app.use("/api/auth", require("./routes/auth"));
app.use("/api/users", require("./routes/users"));
app.use("/api/games", require("./routes/games"));
app.use("/api/friends", require("./routes/friends"));
app.use("/api/messenger", require("./routes/messenger"));
app.use("/api/stats", require("./routes/stats"));
app.use("/api/bot", require("./routes/bot")); // legacy simple bot endpoints
app.use("/api/bots", require("./routes/bots")); // new Bot definitions for Bot Battles
app.use("/api/bot-games", require("./routes/bot-games")); // Bot game creation
app.use("/api/bot-stats", require("./routes/bot-stats")); // Bot training record (new)
app.use("/api/pass-play", require("./routes/pass-play")); // Pass-and-play import for review
app.use("/api/invitations", require("./routes/invitations"));
app.use("/api/game-review", require("./routes/game-review")); // Game review analysis
app.use("/fishnet", require("./routes/fishnet")); // Lichess Fishnet protocol (local + rust clients)
app.use("/api/puzzles", require("./routes/puzzles")); // Puzzles endpoints
app.use("/api/daily-puzzle", require("./routes/daily-puzzle")); // Daily puzzle (isolated)
app.use("/api/puzzle-rush", require("./routes/puzzle-rush")); // Puzzle Rush (3/5 min)
app.use("/api/puzzle-wars", require("./routes/puzzle-wars")); // Puzzle Wars (isolated 1v1)
app.use("/api/tournaments", require("./routes/tournaments"));
app.use("/api/learn", require("./routes/learn")); // Learn SRS progress sync
app.use("/api/admin", require("./routes/admin")); // Admin panel routes
app.use("/api/achievements", require("./routes/achievements")); // Catalog achievements
app.use("/api/public", require("./routes/public")); // Contact + newsletter (public, uses sendMail)

// Legacy API /join/:token → brand-domain landing (OG + masked share URL).
const { getPublicFrontendUrl } = require("./utils/frontendUrl");
app.get("/join/arena/:code", (req, res) => {
  const code = String(req.params.code || "").trim();
  if (!code) {
    return res.redirect(302, `${getPublicFrontendUrl()}/home`);
  }
  return res.redirect(
    302,
    `${getPublicFrontendUrl()}/join/arena/${encodeURIComponent(code)}`
  );
});
app.get("/join/:token", (req, res) => {
  const token = String(req.params.token || "").trim();
  if (!token) {
    return res.redirect(302, `${getPublicFrontendUrl()}/home`);
  }
  if (token.toLowerCase() === "arena") {
    return res.redirect(302, `${getPublicFrontendUrl()}/home`);
  }
  return res.redirect(
    302,
    `${getPublicFrontendUrl()}/join/${encodeURIComponent(token)}`
  );
});

// Socket.io for real-time features
// Shared with HTTP routes so presence answers come from live sockets, not DB status.
const {
  onlineUsers,
  isUserOnline,
  visiblePresenceStatus,
  visiblePresenceMap,
} = require("./utils/presence");
// Track which sockets have joined each game room to avoid resetting ready state on duplicate joins
const gameRoomSockets = new Map(); // gameId -> Set of socket IDs
// Track which users (by userId) are in each game room for presence sync
const gameRoomUsers = new Map(); // gameId -> Set of userIds
/** socketId:gameId -> last game:sync time (blocks snapshot storms). */
const lastGameSyncAt = new Map();

function occupantsPayload(gameId) {
  const userSet = gameRoomUsers.get(gameId);
  return {
    gameId,
    userIds: userSet ? Array.from(userSet) : [],
    waiterUserIds: FindRivalJoinWait.getWaiterUserIds(gameId),
  };
}

function emitGameRoomOccupants(socket, gameId) {
  const payload = occupantsPayload(gameId);
  socket.emit("game-room-occupants", payload);
  socket.to(gameId).emit("game-room-occupants", payload);
}

function broadcastGameRoomOccupants(io, gameId) {
  io.to(gameId).emit("game-room-occupants", occupantsPayload(gameId));
}
// Track per-game ready state in memory: Map<gameId, { [userId]: boolean }>
const gameReadyState = new Map();

// Phase 0: flags loaded (all default false; unused for branching until later phases).
const liveFlags = require("./services/live/flags");
void liveFlags;

// ADR-006 GameTransport + ADR-007 Domain Events boot (before reconnect emits)
{
  const {
    createGameTransport,
    setGameTransport,
  } = require("./services/live/transport");
  const {
    LIVE_TRANSPORT,
    LIVE_DOMAIN_EVENTS,
  } = require("./services/live/flags");
  const transport = createGameTransport({ io, mode: LIVE_TRANSPORT });
  setGameTransport(transport);
  const { initLiveDomainEvents } = require("./services/live/events");
  initLiveDomainEvents();
  console.log(
    `[live] GameTransport=${transport.kind} LIVE_DOMAIN_EVENTS=${LIVE_DOMAIN_EVENTS}`
  );
}

const {
  init: initReconnectManager,
  cancelPendingDisconnectGameEnd,
  cancelPendingDisconnectEndsForUser,
  emitPlayerReconnected,
  emitPlayerDisconnected,
  clearGameHeartbeat,
  touchGameHeartbeat,
  beginDisconnectGrace,
} = require("./services/live/ReconnectManager");

initReconnectManager(io);

const FindRivalJoinWait = require("./services/live/FindRivalJoinWait");

FindRivalJoinWait.init({
  io,
  getGameRoomUsers: (gameId) => gameRoomUsers.get(String(gameId)),
});

// Phase 3: wire Socket.IO into server-authoritative end helpers (flag/abandon).
require("./services/live/liveGameEnd").init(io);

// Puzzle Wars — isolated matchmaking / scoring (does not touch chess pool)
require("./services/puzzleWars").init(io);

function readyFlagForPlayer(state, playerId) {
  if (!playerId) return false;
  const pid = String(playerId);
  if (state[pid] === true) return true;
  return Object.entries(state || {}).some(
    ([key, value]) => key.toString() === pid && value === true
  );
}

function buildCanonicalReadyState(rawState, whiteId, blackId) {
  const w = whiteId ? String(whiteId) : null;
  const b = blackId ? String(blackId) : null;
  if (!w || !b) return rawState || {};
  return {
    [w]: readyFlagForPlayer(rawState, w),
    [b]: readyFlagForPlayer(rawState, b),
  };
}

/** Full presence list of a user's friends, computed from live sockets + privacy. */
async function emitPresenceSnapshot(socket, userId) {
  if (!socket || !userId) return;
  try {
    const doc = await User.findById(userId).select("friends").lean();
    const friendIds = (doc?.friends || []).map((id) => String(id));
    const map = await visiblePresenceMap(friendIds);
    const users = friendIds.map((friendId) => ({
      userId: friendId,
      status: map[friendId] || "offline",
    }));
    socket.emit("presence:snapshot", { users });
  } catch (err) {
    console.error("Presence snapshot error:", err.message);
  }
}

/** Tell a user's friends that their presence changed (honors showOnlineStatus). */
async function broadcastPresence(userId, status) {
  if (!userId) return;
  try {
    let visible = status;
    if (status === "online") {
      visible = await visiblePresenceStatus(userId);
    }
    const doc = await User.findById(userId).select("friends").lean();
    (doc?.friends || []).forEach((friendId) => {
      io.to(`user:${friendId.toString()}`).emit("presence:update", {
        userId: String(userId),
        status: visible,
      });
    });
  } catch (err) {
    console.error("Presence broadcast error:", err.message);
  }
}

// ========== MATCHMAKING SYSTEM ==========
// Matchmaking pool: Array of { userId, socketId, category, rating, timeControl: { initialTime, increment }, joinedAt, initialRating, timeoutSent }
const matchmakingPool = [];
// Map userId -> socketId for quick lookup
const matchmakingSockets = new Map(); // userId -> socketId

/**
 * Get dynamic rating range based on time in queue
 * Tiered scaling:
 * - 0-15 seconds: ±100 rating points
 * - 15-30 seconds: ±200 rating points
 * - 30-45 seconds: ±500 rating points
 */
function getDynamicRange(timeInQueueMs) {
  const elapsedSeconds = timeInQueueMs / 1000;
  
  if (elapsedSeconds < 15) {
    return 100;
  } else if (elapsedSeconds < 30) {
    return 200;
  } else if (elapsedSeconds < 45) {
    return 500;
  } else {
    // After 45 seconds, still return 500 (timeout will be handled separately)
    return 500;
  }
}

/**
 * Check if two players can be matched based on rating, category, and exact time control
 */
function canMatch(player1, player2) {
  // Must have same category
  if (player1.category !== player2.category) return false;

  const matchType1 = player1.matchType || "rated";
  const matchType2 = player2.matchType || "rated";
  if (matchType1 !== matchType2) return false;
  
  // Must have EXACT same time control (initialTime and increment)
  if (!player1.timeControl || !player2.timeControl) {
    console.warn(`[Matchmaking] Missing timeControl for matching:`, {
      player1: !!player1.timeControl,
      player2: !!player2.timeControl,
    });
    return false;
  }
  
  if (player1.timeControl.initialTime !== player2.timeControl.initialTime) {
    return false;
  }
  
  if (player1.timeControl.increment !== player2.timeControl.increment) {
    return false;
  }
  
  // Check rating within dynamic range
  const timeInQueue1 = Date.now() - player1.joinedAt;
  const timeInQueue2 = Date.now() - player2.joinedAt;
  
  const range1 = getDynamicRange(timeInQueue1);
  const range2 = getDynamicRange(timeInQueue2);
  const maxRange = Math.max(range1, range2);
  
  const ratingDiff = Math.abs(player1.rating - player2.rating);
  return ratingDiff <= maxRange;
}

async function ensurePoliciesAcceptedForUser(userId) {
  if (!userId) return false;
  const user = await User.findById(userId).select("hasAcceptedPolicies").lean();
  return !!(user && user.hasAcceptedPolicies === true);
}

/**
 * Create a rated multiplayer game for two matched players
 * Uses the exact time control selected by the players
 */
function normalizePreferredColor(raw) {
  const v = String(raw || "random")
    .toLowerCase()
    .trim();
  if (v === "white" || v === "black" || v === "random") return v;
  return "random";
}

/** Assign seats for online matchmaking from both players' preferredColor. */
function resolveMatchmakingSeats(player1, player2) {
  const c1 = normalizePreferredColor(player1.preferredColor);
  const c2 = normalizePreferredColor(player2.preferredColor);
  let player1IsWhite;
  if (c1 === "white" && c2 !== "white") player1IsWhite = true;
  else if (c1 === "black" && c2 !== "black") player1IsWhite = false;
  else if (c2 === "white" && c1 !== "white") player1IsWhite = false;
  else if (c2 === "black" && c1 !== "black") player1IsWhite = true;
  else player1IsWhite = Math.random() < 0.5;

  return {
    white: player1IsWhite ? player1.userId : player2.userId,
    black: player1IsWhite ? player2.userId : player1.userId,
  };
}

/** Challenger preferredColor → inviter/invitee seats. */
function resolveInviteSeats(senderId, opponentId, preferredColor) {
  const pref = normalizePreferredColor(preferredColor);
  const inviterSide =
    pref === "white" || pref === "black"
      ? pref
      : Math.random() < 0.5
        ? "white"
        : "black";
  return {
    white: inviterSide === "white" ? senderId : opponentId,
    black: inviterSide === "black" ? senderId : opponentId,
    inviterSide,
    inviteeSide: inviterSide === "white" ? "black" : "white",
  };
}

async function createMatchmakingGame(player1, player2, category) {
  try {
    const Game = require("./models/Game");
    const User = require("./models/User");
    const { setGameCategory } = require("./services/ratingEngine");
    
    const player1Allowed = await ensurePoliciesAcceptedForUser(player1.userId);
    const player2Allowed = await ensurePoliciesAcceptedForUser(player2.userId);
    if (!player1Allowed || !player2Allowed) {
      throw new Error("Policy acknowledgment required for both players");
    }

    // Use the time control from the matched players (they should have the same one)
    const timeControl = player1.timeControl || player2.timeControl;
    
    if (!timeControl || !timeControl.initialTime) {
      throw new Error("Time control missing from player data");
    }
    
    // Generate unique game ID
    const gameId = Math.random().toString(36).substr(2, 9);
    const seats = resolveMatchmakingSeats(player1, player2);
    
    // Create game with the selected time control
    const game = new Game({
      gameId: gameId,
      type: "multiplayer", // Rated multiplayer game
      isRated: (player1.matchType || "rated") !== "unrated",
      players: {
        white: seats.white,
        black: seats.black,
      },
      timeControl: {
        initial: timeControl.initialTime, // in milliseconds
        increment: timeControl.increment || 0, // in milliseconds
      },
      timeRemaining: {
        white: timeControl.initialTime,
        black: timeControl.initialTime,
      },
      currentTurn: "white",
      status: "active",
      boardOpenWaitStartedAt: new Date(),
    });
    
    // Set category based on time control
    setGameCategory(game);
    await game.save();
    FindRivalJoinWait.schedule(game);
    
    // Update user statuses
    await User.findByIdAndUpdate(player1.userId, { status: "in-game" });
    await User.findByIdAndUpdate(player2.userId, { status: "in-game" });
    
    console.log(`[Matchmaking] Created game ${gameId} for players ${player1.userId} and ${player2.userId}`, {
      timeControl: game.timeControl,
      category: game.category,
    });
    
    return game;
  } catch (error) {
    console.error("[Matchmaking] Error creating game:", error);
    throw error;
  }
}

/**
 * Matchmaking loop - runs every 2 seconds
 */
setInterval(() => {
  // Always check for timeouts, even if pool has < 2 players
  const now = Date.now();
  const playersToRemove = [];
  
  matchmakingPool.forEach((player) => {
    const timeInQueue = now - player.joinedAt;
    const elapsedSeconds = timeInQueue / 1000;
    const currentRange = getDynamicRange(timeInQueue);
    
    // Log every 5 seconds for debugging
    if (Math.floor(elapsedSeconds) % 5 === 0 && elapsedSeconds < 45) {
      console.log(`[Matchmaking] User ${player.userId} waiting for ${elapsedSeconds.toFixed(1)}s. Current Range: ±${currentRange}`);
    }
    
    // After 45 seconds, trigger timeout and remove from pool
    if (elapsedSeconds >= 45) {
      // Check if timeout event already sent (prevent duplicates)
      if (!player.timeoutSent) {
        player.timeoutSent = true;
        
        // Try to emit to socket directly
        const socket = io.sockets.sockets.get(player.socketId);
        if (socket) {
          socket.emit("MATCHMAKING_TIMEOUT", {
            category: player.category,
            rating: player.rating,
            timeInQueue: timeInQueue,
          });
          console.log(`[Matchmaking] ⏰ Timeout sent to player ${player.userId} via socket ${player.socketId} after ${elapsedSeconds.toFixed(1)}s`);
        } else {
          console.warn(`[Matchmaking] ⚠️ Socket ${player.socketId} not found for player ${player.userId}, trying user room...`);
        }
        
        // Fallback: Also emit to user room
        io.to(`user:${player.userId}`).emit("MATCHMAKING_TIMEOUT", {
          category: player.category,
          rating: player.rating,
          timeInQueue: timeInQueue,
        });
        console.log(`[Matchmaking] ⏰ Timeout also sent to user room user:${player.userId} after ${elapsedSeconds.toFixed(1)}s`);
        
        // Mark for removal from pool
        playersToRemove.push(player.userId);
      }
    }
  });
  
  // Remove players who have timed out
  playersToRemove.forEach((userId) => {
    const index = matchmakingPool.findIndex(p => p.userId === userId);
    if (index !== -1) {
      matchmakingPool.splice(index, 1);
      matchmakingSockets.delete(userId);
      console.log(`[Matchmaking] Removed player ${userId} from pool after timeout`);
    }
  });
  if (playersToRemove.length > 0) {
    broadcastMatchmakingPool();
  }
  
  // Only try to match if we have at least 2 players
  if (matchmakingPool.length < 2) return;
  
  // Sort by joinedAt (oldest first) for fair matching
  const sortedPool = [...matchmakingPool].sort((a, b) => a.joinedAt - b.joinedAt);
  
  // Try to match players
  for (let i = 0; i < sortedPool.length; i++) {
    const player1 = sortedPool[i];
    
    // Skip if player1 is already matched (removed from pool)
    if (!matchmakingPool.find(p => p.userId === player1.userId)) continue;
    
    for (let j = i + 1; j < sortedPool.length; j++) {
      const player2 = sortedPool[j];
      
      // Skip if player2 is already matched
      if (!matchmakingPool.find(p => p.userId === player2.userId)) continue;
      
      // Check if they can be matched
      if (canMatch(player1, player2)) {
        // Remove both from pool
        const index1 = matchmakingPool.findIndex(p => p.userId === player1.userId);
        const index2 = matchmakingPool.findIndex(p => p.userId === player2.userId);
        
        if (index1 !== -1) matchmakingPool.splice(index1, 1);
        if (index2 !== -1 && index2 !== index1) matchmakingPool.splice(index2 > index1 ? index2 - 1 : index2, 1);
        
        matchmakingSockets.delete(player1.userId);
        matchmakingSockets.delete(player2.userId);
        broadcastMatchmakingPool();
        
        // Create game
        createMatchmakingGame(player1, player2, player1.category)
          .then((game) => {
            // Emit MATCH_FOUND to both players
            emitMatchFoundToPlayer(player1, {
              gameId: game.gameId,
              opponent: {
                userId: player2.userId,
                rating: player2.rating,
                category: player2.category,
                username: player2.username,
              },
            });
            emitMatchFoundToPlayer(player2, {
              gameId: game.gameId,
              opponent: {
                userId: player1.userId,
                rating: player1.rating,
                category: player1.category,
                username: player1.username,
              },
            });
            
            console.log(`[Matchmaking] Matched players ${player1.userId} and ${player2.userId} - Game ${game.gameId}`);
          })
          .catch((error) => {
            console.error("[Matchmaking] Failed to create game:", error);
            // Re-add players to pool on error
            if (!matchmakingPool.find(p => p.userId === player1.userId)) {
              matchmakingPool.push(player1);
              matchmakingSockets.set(player1.userId, player1.socketId);
            }
            if (!matchmakingPool.find(p => p.userId === player2.userId)) {
              matchmakingPool.push(player2);
              matchmakingSockets.set(player2.userId, player2.socketId);
            }
          });
        
        // Break inner loop after finding a match
        break;
      }
    }
  }
}, 2000); // Run every 2 seconds for more responsive updates

/**
 * Helper function to remove player from matchmaking pool
 */
function removeFromMatchmaking(userId, { broadcast = true } = {}) {
  const index = matchmakingPool.findIndex(p => p.userId === userId);
  if (index !== -1) {
    matchmakingPool.splice(index, 1);
    matchmakingSockets.delete(userId);
    console.log(`[Matchmaking] Player ${userId} left queue. Pool size: ${matchmakingPool.length}`);
    if (broadcast) broadcastMatchmakingPool();
  }
}

function formatMatchmakingTimeLabel(tc) {
  if (!tc || typeof tc.initialTime !== "number") return "?";
  const mins = Math.round(tc.initialTime / 60000);
  const inc = Math.round((tc.increment || 0) / 1000);
  if (inc > 0) return `${mins}+${inc}`;
  if (mins >= 10) return `${mins} min`;
  return `${mins}+0`;
}

/** Public lobby cards for Play → Online → Open Challenges. */
function serializeMatchmakingPool() {
  return matchmakingPool.map((p) => ({
    userId: String(p.userId),
    username: p.username || "Player",
    avatar: p.avatar || null,
    rating: typeof p.rating === "number" ? p.rating : 1500,
    category: p.category,
    matchType: p.matchType === "unrated" ? "unrated" : "rated",
    timeControlLabel: formatMatchmakingTimeLabel(p.timeControl),
    timeControl: p.timeControl
      ? {
          initialTime: p.timeControl.initialTime,
          increment: p.timeControl.increment || 0,
        }
      : null,
    joinedAt: p.joinedAt,
  }));
}

function broadcastMatchmakingPool() {
  try {
    io.to("matchmaking:lobby").emit("MATCHMAKING_POOL", {
      challenges: serializeMatchmakingPool(),
    });
  } catch (err) {
    console.error("[Matchmaking] broadcast pool error:", err);
  }
}

function emitMatchFoundToPlayer(player, payload) {
  const sock = io.sockets.sockets.get(player.socketId);
  if (sock) sock.emit("MATCH_FOUND", payload);
  io.to(`user:${player.userId}`).emit("MATCH_FOUND", payload);
}

// ========== END MATCHMAKING SYSTEM ==========

io.on("connection", (socket) => {
  // Render legacy migration: drop sockets immediately (existing + new).
  if (isLegacyMigrationModeEnabled()) {
    try {
      socket.emit("LEGACY_MIGRATION", legacyMigrationPayload());
    } catch (_) {
      // ignore
    }
    socket.disconnect(true);
    return;
  }

  console.log("User connected:", socket.id);
  socket.emit("server-time", { serverNow: Date.now() });

  socket.on("register-user", async (userId) => {
    if (!userId) return;
    if (socket.data.userId && String(socket.data.userId) === String(userId)) {
      return;
    }

    // Check if user is suspended
    try {
      const user = await User.findById(userId).select("isSuspended").lean();
      if (user && user.isSuspended) {
        socket.emit("ACCOUNT_SUSPENDED", {
          message: "Your account has been suspended by an administrator",
        });
        socket.disconnect(true);
        return;
      }
    } catch (err) {
      console.error("Error checking user suspension:", err);
    }
    
    socket.data.userId = userId;
    socket.join(`user:${userId}`);

    const sockets = onlineUsers.get(userId) || new Set();
    sockets.add(socket.id);
    onlineUsers.set(userId, sockets);
    const resumedGameIds = cancelPendingDisconnectEndsForUser(userId.toString());
    console.log(`✅ User ${userId} registered socket ${socket.id}`);
    console.log(`   - Joined room: user:${userId}`);

    // join-game can race ahead of register-user on mobile — attach userId to
    // any game rooms this socket already joined, and notify opponents.
    const uid = userId.toString();
    for (const [gameId, socketSet] of gameRoomSockets.entries()) {
      if (!socketSet.has(socket.id)) continue;
      if (!gameRoomUsers.has(gameId)) {
        gameRoomUsers.set(gameId, new Set());
      }
      const userSet = gameRoomUsers.get(gameId);
      const wasTracked = userSet.has(uid);
      if (!wasTracked) {
        userSet.add(uid);
        socket.to(gameId).emit("player-joined", {
          gameId,
          userId: uid,
        });
        Array.from(userSet)
          .filter((id) => id !== uid)
          .forEach((existingUserId) => {
            socket.emit("player-joined", {
              gameId,
              userId: existingUserId,
            });
          });
      }
      FindRivalJoinWait.onJoined(gameId, uid);
      emitGameRoomOccupants(socket, gameId);
      if (resumedGameIds.includes(String(gameId))) {
        emitPlayerReconnected(io, gameId, uid);
        console.log(
          `🔄 User ${uid} reconnected to game ${gameId} after register-user`
        );
      }
    }

    // Update DB status (honors showOnlineStatus), notify friends, snapshot.
    try {
      const visible = await visiblePresenceStatus(userId);
      await User.findByIdAndUpdate(userId, {
        status: visible,
        lastActive: new Date(),
      }).exec();

      await broadcastPresence(userId, "online");
      await emitPresenceSnapshot(socket, userId);
    } catch (err) {
      console.error("Presence register-user error:", err);
    }
    socket.emit("server-time", { serverNow: Date.now() });
  });

  // Client asks for the current online state of its friends (app foreground, reconnect).
  socket.on("presence:subscribe", async () => {
    const userId = socket.data.userId;
    if (!userId) return;
    await emitPresenceSnapshot(socket, userId);
  });

  socket.on("join-game", (gameId) => {
    if (!gameId) return;

    // Track which sockets have joined this game
    if (!gameRoomSockets.has(gameId)) {
      gameRoomSockets.set(gameId, new Set());
    }
    if (!gameRoomUsers.has(gameId)) {
      gameRoomUsers.set(gameId, new Set());
    }

    const socketSet = gameRoomSockets.get(gameId);
    const userSet = gameRoomUsers.get(gameId);
    const isNewJoin = !socketSet.has(socket.id);

    socket.join(gameId);
    socketSet.add(socket.id);

    console.log(
      `User ${socket.id} joined game ${gameId} (new join: ${isNewJoin})`
    );

    // If we have a userId, track it and sync presence
    if (socket.data.userId) {
      const userId = socket.data.userId.toString();
      const resumedAfterDisconnect = cancelPendingDisconnectGameEnd(
        userId,
        gameId
      );
      const wasUserAlreadyTracked = userSet.has(userId);

      if (!wasUserAlreadyTracked) {
        userSet.add(userId);
      }
      FindRivalJoinWait.onJoined(gameId, userId);

      // Occupant list for THIS socket: first user-tracked join, including
      // join-game that ran before register-user (isNewJoin already false).
      if (isNewJoin || !wasUserAlreadyTracked) {
        const existingUserIds = Array.from(userSet).filter(
          (uid) => uid !== userId
        );
        if (existingUserIds.length > 0) {
          console.log(
            `📢 Notifying joiner ${userId} about existing players:`,
            existingUserIds
          );
          existingUserIds.forEach((existingUserId) => {
            socket.emit("player-joined", {
              gameId,
              userId: existingUserId,
            });
          });
        }
      }

      if (isNewJoin) {
        socket.to(gameId).emit("player-joined", {
          gameId,
          userId: userId,
        });
      }

      // Mid-game reconnect within disconnect grace — tell opponent they're back.
      // Fresh joins already get player-joined above.
      if (resumedAfterDisconnect) {
        emitPlayerReconnected(io, gameId, userId);
      }
    }

    emitGameRoomOccupants(socket, gameId);

    // Don't reset ready state on join-game - only reset on actual disconnect/reconnect
    // This prevents the ready state from being reset when the frontend effect runs multiple times

    // Repeat join-game from a client render loop must not reload the full game doc.
    if (!isNewJoin) return;

    // Live sync: push authoritative snapshot to the joining socket (Plan B).
    // Reconnect uses the same join-game path (hydration policy §4.1 / §4.4).
    void (async () => {
      try {
        const { LIVE_MEMORY_SNAPSHOT } = require("./services/live/flags");
        if (LIVE_MEMORY_SNAPSHOT) {
          const LiveGameManager = require("./services/live/LiveGameManager");
          const memSnapshot = await LiveGameManager.trySnapshot(gameId);
          if (memSnapshot) {
            socket.emit("game:snapshot", memSnapshot);
            if (
              memSnapshot.status === "abandoned" &&
              memSnapshot.result?.joinWaitExpired
            ) {
              socket.emit("game-ended", {
                gameId,
                result: memSnapshot.result,
                joinWaitExpired: true,
                inactiveUserIds: memSnapshot.result?.inactiveUserIds || [],
              });
            }
            const live = LiveGameManager.get(gameId);
            if (live) live.rescheduleClocks();
            return;
          }
        }

        const {
          isLiveHumanGame,
          getEffectiveTimeRemaining,
          withLiveSync,
        } = require("./services/live/ClockManager");
        const Game = require("./models/Game");
        let game = await Game.findOne({ gameId }).lean();
        if (
          game?.status === "abandoned" &&
          game.result?.joinWaitExpired
        ) {
          socket.emit("game-ended", {
            gameId,
            result: game.result,
            joinWaitExpired: true,
            inactiveUserIds: game.result?.inactiveUserIds || [],
          });
        }
        if (!game || !isLiveHumanGame(game)) return;

        // Clocks must NOT start on seat fill — that burns white during page render.
        // clockStartedAt is set only when both clients emit player-ready (allReady)
        // after their boards have painted (see frontend auto-ready on !loading).

        const timeRemaining = getEffectiveTimeRemaining(game);
        const snapshot = withLiveSync(
          game,
          {
            gameId,
            board: game.board,
            moves: game.moves || [],
            players: game.players,
            result: game.result,
            timeControl: game.timeControl,
            type: game.type,
            category: game.category,
            isRated: game.isRated,
          },
          { timeRemaining }
        );
        socket.emit("game:snapshot", snapshot);
      } catch (err) {
        console.error("[live-sync] join-game snapshot failed:", gameId, err?.message || err);
      }
    })();
  });

  socket.on("find-rival:join-wait-claim", (payload) => {
    const claimGameId =
      typeof payload === "string" ? payload : payload?.gameId;
    const uid = socket.data.userId;
    if (!claimGameId || !uid) return;
    void FindRivalJoinWait.claim(claimGameId, uid);
  });

  socket.on("game:sync", async (payload) => {
    try {
      const gameId = payload?.gameId;
      if (!gameId) return;
      const syncKey = `${socket.id}:${gameId}`;
      const now = Date.now();
      const prev = lastGameSyncAt.get(syncKey) || 0;
      if (now - prev < 2000) return;
      lastGameSyncAt.set(syncKey, now);

      const { LIVE_MEMORY_SNAPSHOT } = require("./services/live/flags");
      if (LIVE_MEMORY_SNAPSHOT) {
        const LiveGameManager = require("./services/live/LiveGameManager");
        const memSnapshot = await LiveGameManager.trySnapshot(gameId);
        if (memSnapshot) {
          socket.emit("game:snapshot", memSnapshot);
          const live = LiveGameManager.get(gameId);
          if (live) live.rescheduleClocks();
          return;
        }
      }

      const {
        isLiveHumanGame,
        getEffectiveTimeRemaining,
        withLiveSync,
      } = require("./services/live/ClockManager");
      const Game = require("./models/Game");
      const game = await Game.findOne({ gameId }).lean();
      if (!game || !isLiveHumanGame(game)) return;
      const timeRemaining = getEffectiveTimeRemaining(game);
      const snapshot = withLiveSync(
        game,
        {
          gameId,
          board: game.board,
          moves: game.moves || [],
          players: game.players,
          result: game.result,
          timeControl: game.timeControl,
          type: game.type,
          category: game.category,
          isRated: game.isRated,
        },
        { timeRemaining }
      );
      socket.emit("game:snapshot", snapshot);
    } catch (err) {
      console.error("[live-sync] game:sync failed:", err?.message || err);
    }
  });

  socket.on("game:heartbeat", (payload) => {
    const gameId = payload?.gameId;
    const userId = socket.data.userId;
    if (!gameId || !userId) return;
    touchGameHeartbeat(gameId, userId.toString());
  });

  // ========== MATCHMAKING SOCKET HANDLERS ==========
  
  // Join matchmaking queue
  socket.on("JOIN_MATCHMAKING", async (payload) => {
    try {
      const { userId, rating, category, timeControl, matchType, preferredColor } =
        payload || {};
      
      if (!userId || !rating || !category) {
        socket.emit("MATCHMAKING_ERROR", {
          message: "Missing required fields: userId, rating, category",
        });
        return;
      }

      const hasAcceptedPolicies = await ensurePoliciesAcceptedForUser(userId);
      if (!hasAcceptedPolicies) {
        socket.emit("MATCHMAKING_ERROR", {
          code: "POLICY_ACCEPTANCE_REQUIRED",
          message:
            "Policy acknowledgment is required before entering matchmaking.",
        });
        return;
      }
      
      // Validate timeControl
      if (!timeControl || typeof timeControl.initialTime !== 'number' || typeof timeControl.increment !== 'number') {
        socket.emit("MATCHMAKING_ERROR", {
          message: "Missing or invalid timeControl. Must include initialTime and increment (in milliseconds)",
        });
        console.error(`[Matchmaking] Invalid timeControl received:`, timeControl);
        return;
      }
      
      // Normalize and validate category (case-insensitive)
      const normalizedCategory = category?.toLowerCase().trim();
      if (!["bullet", "blitz", "rapid"].includes(normalizedCategory)) {
        socket.emit("MATCHMAKING_ERROR", {
          message: "Invalid category. Must be 'bullet', 'blitz', or 'rapid'",
        });
        console.error(`[Matchmaking] Invalid category received: "${category}" (normalized: "${normalizedCategory}")`);
        return;
      }
      
      // Remove user from pool if already in (prevent duplicates)
      const existingIndex = matchmakingPool.findIndex(p => p.userId === userId);
      if (existingIndex !== -1) {
        matchmakingPool.splice(existingIndex, 1);
        matchmakingSockets.delete(userId);
        console.log(`[Matchmaking] Removed duplicate entry for user ${userId}`);
      }
      
      // Add to matchmaking pool with time control
      const normalizedMatchType =
        matchType === "unrated" || matchType === "casual" ? "unrated" : "rated";
      let username = "Player";
      let avatar = null;
      try {
        const userDoc = await User.findById(userId).select("username avatar").lean();
        if (userDoc?.username) username = userDoc.username;
        if (userDoc?.avatar) avatar = userDoc.avatar;
      } catch {
        // best-effort display fields
      }
      const player = {
        userId: userId.toString(),
        socketId: socket.id,
        category: normalizedCategory, // Use normalized category
        rating: rating,
        matchType: normalizedMatchType,
        preferredColor: normalizePreferredColor(preferredColor),
        username,
        avatar,
        timeControl: {
          initialTime: timeControl.initialTime, // in milliseconds
          increment: timeControl.increment, // in milliseconds
        },
        joinedAt: Date.now(),
        initialRating: rating,
        timeoutSent: false,
      };
      
      console.log(`[Matchmaking] ✅ Player ${userId} joined queue:`, {
        socketId: socket.id,
        category: normalizedCategory,
        rating: rating,
        timeControl: player.timeControl,
        poolSize: matchmakingPool.length + 1,
      });
      
      matchmakingPool.push(player);
      matchmakingSockets.set(userId.toString(), socket.id);
      
      socket.emit("MATCHMAKING_JOINED", {
        category: normalizedCategory,
        rating,
        queuePosition: matchmakingPool.length,
        timeControl: player.timeControl,
      });
      broadcastMatchmakingPool();
    } catch (error) {
      console.error("[Matchmaking] JOIN_MATCHMAKING error:", error);
      socket.emit("MATCHMAKING_ERROR", {
        message: "Failed to join matchmaking queue",
      });
    }
  });
  
  // Leave matchmaking queue
  socket.on("LEAVE_MATCHMAKING", (payload) => {
    try {
      const { userId } = payload || {};
      
      if (!userId) {
        // Try to get userId from socket data
        const socketUserId = socket.data.userId;
        if (socketUserId) {
          removeFromMatchmaking(socketUserId.toString());
        }
        return;
      }
      
      removeFromMatchmaking(userId.toString());
    } catch (error) {
      console.error("[Matchmaking] LEAVE_MATCHMAKING error:", error);
    }
  });

  /** Play → Online lobby: watch live open searches. */
  socket.on("MATCHMAKING_LOBBY_SUBSCRIBE", () => {
    try {
      socket.join("matchmaking:lobby");
      socket.emit("MATCHMAKING_POOL", {
        challenges: serializeMatchmakingPool(),
      });
    } catch (error) {
      console.error("[Matchmaking] LOBBY_SUBSCRIBE error:", error);
    }
  });

  socket.on("MATCHMAKING_LOBBY_UNSUBSCRIBE", () => {
    try {
      socket.leave("matchmaking:lobby");
    } catch (error) {
      console.error("[Matchmaking] LOBBY_UNSUBSCRIBE error:", error);
    }
  });

  /**
   * Join a specific open search from the lobby (bypasses rating-range auto-match).
   * Uses the seeker's category / time / rated flag.
   */
  socket.on("JOIN_OPEN_CHALLENGE", async (payload) => {
    try {
      const joinerId = String(payload?.userId || socket.data.userId || "").trim();
      const targetUserId = String(payload?.targetUserId || "").trim();

      if (!joinerId || !targetUserId) {
        socket.emit("MATCHMAKING_ERROR", {
          message: "Missing userId or targetUserId",
        });
        return;
      }
      if (joinerId === targetUserId) {
        socket.emit("MATCHMAKING_ERROR", {
          message: "Cannot join your own challenge",
        });
        return;
      }

      const hasAcceptedPolicies = await ensurePoliciesAcceptedForUser(joinerId);
      if (!hasAcceptedPolicies) {
        socket.emit("MATCHMAKING_ERROR", {
          code: "POLICY_ACCEPTANCE_REQUIRED",
          message:
            "Policy acknowledgment is required before entering matchmaking.",
        });
        return;
      }

      const target = matchmakingPool.find((p) => p.userId === targetUserId);
      if (!target) {
        socket.emit("MATCHMAKING_ERROR", {
          message: "Challenge no longer available",
        });
        broadcastMatchmakingPool();
        return;
      }

      // Drop joiner from queue if they were also searching.
      removeFromMatchmaking(joinerId, { broadcast: false });
      removeFromMatchmaking(targetUserId, { broadcast: false });

      const joinerUser = await User.findById(joinerId)
        .select("username avatar ratings")
        .lean();
      const cat = target.category;
      const ratingRaw = joinerUser?.ratings?.[cat]?.rating;
      const joiner = {
        userId: joinerId,
        socketId: socket.id,
        category: cat,
        rating: typeof ratingRaw === "number" ? ratingRaw : 1500,
        matchType: target.matchType || "rated",
        preferredColor: "random",
        username: joinerUser?.username || "Player",
        avatar: joinerUser?.avatar || null,
        timeControl: target.timeControl,
        joinedAt: Date.now(),
        initialRating: typeof ratingRaw === "number" ? ratingRaw : 1500,
        timeoutSent: false,
      };

      const game = await createMatchmakingGame(target, joiner, cat);

      emitMatchFoundToPlayer(target, {
        gameId: game.gameId,
        opponent: {
          userId: joiner.userId,
          rating: joiner.rating,
          category: cat,
          username: joiner.username,
        },
      });
      emitMatchFoundToPlayer(joiner, {
        gameId: game.gameId,
        opponent: {
          userId: target.userId,
          rating: target.rating,
          category: cat,
          username: target.username,
        },
      });

      console.log(
        `[Matchmaking] Open-challenge join: ${joinerId} → ${targetUserId} game ${game.gameId}`,
      );
      broadcastMatchmakingPool();
    } catch (error) {
      console.error("[Matchmaking] JOIN_OPEN_CHALLENGE error:", error);
      socket.emit("MATCHMAKING_ERROR", {
        message: error?.message || "Failed to join challenge",
      });
      broadcastMatchmakingPool();
    }
  });
  
  // ========== END MATCHMAKING SOCKET HANDLERS ==========

  // Explicitly leave a game without closing the WebSocket connection.
  // This is used when a user navigates away from a game screen but stays online.
  socket.on("leave-game", async (payload) => {
    try {
      const { gameId, userId } = payload || {};
      if (!gameId || !userId) return;

      // Remove this socket from the game room tracking set
      const socketSet = gameRoomSockets.get(gameId);
      if (socketSet && socketSet.has(socket.id)) {
        socketSet.delete(socket.id);
        if (socketSet.size === 0) {
          gameRoomSockets.delete(gameId);
        }
      }

      // Check if this user has any other sockets in this game room
      let hasOtherSockets = false;
      const userSet = gameRoomUsers.get(gameId);
      if (userSet) {
        if (socketSet && socketSet.size > 0) {
          for (const otherSocketId of socketSet) {
            const otherSocket = io.sockets.sockets.get(otherSocketId);
            if (
              otherSocket &&
              otherSocket.data.userId &&
              otherSocket.data.userId.toString() === userId.toString()
            ) {
              hasOtherSockets = true;
              break;
            }
          }
        }

        // Only remove userId if no other sockets for this user remain in the room
        if (!hasOtherSockets) {
          userSet.delete(userId.toString());
          if (userSet.size === 0) {
            gameRoomUsers.delete(gameId);
          }
        }
      }

      socket.leave(gameId);

      // Only notify when this user has fully left the board
      if (!hasOtherSockets) {
        clearGameHeartbeat(gameId, userId);
        void beginDisconnectGrace(gameId, userId);
        void FindRivalJoinWait.onLeft(gameId);
        broadcastGameRoomOccupants(io, gameId);
      }

      console.log(
        `👋 User ${userId} (socket ${socket.id}) left game ${gameId} via leave-game (notified=${!hasOtherSockets})`
      );
    } catch (err) {
      console.error("leave-game socket handler error:", err);
    }
  });

  socket.on("player-ready", async (payload) => {
    try {
      const { gameId, userId, ready } = payload || {};
      if (!gameId || !userId) return;

      const normalizedId = String(userId);
      const current = gameReadyState.get(gameId) || {};
      // Do not early-return on duplicate ready — rebroadcast so a peer that
      // missed ready:update can catch up (Find Rival stuck until refresh).
      current[normalizedId] = !!ready;

      const Game = require("./models/Game");
      const { isBotTimedGame, isLiveHumanGame } = require("./services/live/ClockManager");
      const game = await Game.findOne({ gameId })
        .select("players type timeControl status")
        .lean();

      let state = current;
      let allReady = false;

      if (game?.players?.white && game?.players?.black) {
        const whiteId = String(game.players.white?._id || game.players.white);
        const blackId = String(game.players.black?._id || game.players.black);
        state = buildCanonicalReadyState(current, whiteId, blackId);
        allReady = state[whiteId] === true && state[blackId] === true;
      } else {
        const readyValues = Object.values(current);
        allReady =
          readyValues.length >= 2 && readyValues.every((val) => val === true);
      }

      // Bot: one human. Don't wait for the bot seat to emit ready.
      if (isBotTimedGame(game) && ready) {
        const whiteId = String(game.players?.white?._id || game.players?.white || "");
        const blackId = String(game.players?.black?._id || game.players?.black || "");
        if (normalizedId === whiteId || normalizedId === blackId) {
          allReady = true;
        }
      }

      gameReadyState.set(gameId, state);

      // Plan B: start server clocks when both players are ready (friend + multiplayer).
      // Broadcast the shared epoch + effective clocks so both clients start/abandon in sync.
      let clockStartedAt = null;
      let effectiveTimeRemaining = null;
      let serverNow = Date.now();
      if (allReady) {
        FindRivalJoinWait.cancel(gameId);
        try {
          const ClockAuthority = require("./services/live/ClockAuthority");
          const startedAt = new Date();
          await Game.updateOne(
            {
              gameId,
              status: "active",
              type: isBotTimedGame(game)
                ? "bot"
                : { $in: ["multiplayer", "friend"] },
              $or: [{ clockStartedAt: null }, { clockStartedAt: { $exists: false } }],
            },
            { $set: { clockStartedAt: startedAt } }
          );
          const liveDoc = await Game.findOne({ gameId })
            .select(
              "clockStartedAt timeRemaining timeControl currentTurn moves status type category isRated players board syncVersion positionHistory createdAt"
            )
            .lean();
          if (liveDoc) {
            clockStartedAt = liveDoc.clockStartedAt || startedAt;
            serverNow = Date.now();
            effectiveTimeRemaining = ClockAuthority.effectiveRemaining(
              liveDoc,
              serverNow
            );
            if (
              !effectiveTimeRemaining ||
              typeof effectiveTimeRemaining.white !== "number"
            ) {
              effectiveTimeRemaining = {
                white:
                  typeof liveDoc.timeRemaining?.white === "number"
                    ? liveDoc.timeRemaining.white
                    : null,
                black:
                  typeof liveDoc.timeRemaining?.black === "number"
                    ? liveDoc.timeRemaining.black
                    : null,
              };
            }

            const { LIVE_MEMORY_SNAPSHOT, LIVE_SERVER_TIMEOUTS } = require(
              "./services/live/flags"
            );
            if (LIVE_MEMORY_SNAPSHOT && isLiveHumanGame(liveDoc)) {
              const LiveGameManager = require("./services/live/LiveGameManager");
              let mem = LiveGameManager.get(gameId);
              if (!mem) {
                mem = LiveGameManager.createFromDoc(liveDoc);
              }
              if (mem) {
                mem.startClocks(clockStartedAt);
                if (LIVE_SERVER_TIMEOUTS) {
                  mem.rescheduleClocks();
                }
                effectiveTimeRemaining = ClockAuthority.effectiveRemaining(
                  mem,
                  serverNow
                );
              }
            }
          }
        } catch (clockErr) {
          console.error("[live-sync] clockStartedAt on ready failed:", clockErr?.message || clockErr);
        }
      }

      // Clock contract v1: allReady always carries clockStartedAt, serverNow,
      // timeRemaining so both clients share one server epoch (ADR-003).
      const readyPayload = {
        gameId,
        userId: normalizedId,
        ready: !!ready,
        state,
        allReady,
        ...(allReady
          ? {
              clockStartedAt,
              serverNow,
              timeRemaining: effectiveTimeRemaining || {
                white: null,
                black: null,
              },
            }
          : {}),
      };

      const whiteRoomId = String(game?.players?.white?._id || game?.players?.white || "");
      const blackRoomId = String(game?.players?.black?._id || game?.players?.black || "");
      io.to(gameId).emit("ready:update", readyPayload);
      if (whiteRoomId) {
        io.to(`user:${whiteRoomId}`).emit("ready:update", readyPayload);
      }
      if (blackRoomId) {
        io.to(`user:${blackRoomId}`).emit("ready:update", readyPayload);
      }
    } catch (err) {
      console.error("player-ready socket handler error:", err);
    }
  });

  socket.on("make-move", (data) => {
    // Phase 4: when LIVE_WS_MOVES is on, kill unvalidated relay.
    const { LIVE_WS_MOVES } = require("./services/live/flags");
    if (LIVE_WS_MOVES) return;
    if (!data?.gameId) return;
    socket.to(data.gameId).emit("move-made", data);
  });

  // Phase 4: authenticated live:move command pipeline
  socket.on("live:move", (data) => {
    void require("./services/live/liveMovePipeline")
      .handleLiveMove(socket, data, io)
      .catch((err) => {
        console.error("[live:move] handler error:", err?.message || err);
        socket.emit("moveRejected", {
          requestId: data?.requestId,
          gameId: data?.gameId,
          ok: false,
          code: "SERVER_ERROR",
          message: "Internal error",
          recoverable: true,
          serverEventId: `err:${Date.now()}`,
          syncVersion: 0,
          serverPly: 0,
          serverNow: Date.now(),
          needSync: true,
        });
      });
  });

  socket.on("live:sync", (data) => {
    require("./services/live/liveMovePipeline").handleServerSyncRequest(
      socket,
      data
    );
  });

  // Chat handlers
  socket.on("chat:send", (data) => {
    try {
      const { gameId, message, senderId, timestamp } = data || {};
      
      if (!gameId || !message || !senderId) {
        console.error("[Chat] Missing required fields:", { gameId, message, senderId });
        return;
      }

      // Validate message length
      if (message.trim().length === 0) {
        console.error("[Chat] Empty message received");
        return;
      }

      if (message.length > 500) {
        console.error("[Chat] Message too long:", message.length);
        return;
      }

      // Broadcast message to all users in the game room
      const chatData = {
        gameId,
        message: message.trim(),
        senderId,
        timestamp: timestamp || new Date().toISOString(),
      };

      console.log(`[Chat] Broadcasting message to game ${gameId}:`, {
        senderId,
        messageLength: message.length,
      });

      io.to(gameId).emit("chat:receive", chatData);
    } catch (error) {
      console.error("[Chat] Error handling chat:send:", error);
    }
  });

  const arenaRoom = (arenaId) => `arena:${arenaId}`;

  socket.on("join-arena", (arenaId) => {
    if (!arenaId) return;
    const id = String(arenaId);
    const room = arenaRoom(id);
    socket.join(room);
    if (!socket.data.arenaIds) socket.data.arenaIds = new Set();
    socket.data.arenaIds.add(id);
    console.log(`[ArenaChat] ${socket.id} joined ${room}`);
  });

  socket.on("leave-arena", async (arenaId) => {
    if (!arenaId) return;
    const id = String(arenaId);
    const room = arenaRoom(id);
    socket.leave(room);
    if (socket.data.arenaIds) socket.data.arenaIds.delete(id);
    console.log(`[ArenaChat] ${socket.id} left ${room}`);
    const userId = socket.data.userId;
    if (userId) {
      try {
        const { markArenaPlayerAway } = require("./services/customArenaEngine");
        await markArenaPlayerAway(id, userId);
      } catch (err) {
        console.warn(
          "[ArenaPresence] leave-arena away mark failed:",
          err?.message || err
        );
      }
    }
  });

  socket.on("arena:chat:send", async (data) => {
    try {
      const { arenaId, message, senderId, username, avatar, timestamp } = data || {};

      if (!arenaId || !message || !senderId) {
        console.error("[ArenaChat] Missing required fields:", {
          arenaId,
          message,
          senderId,
        });
        return;
      }

      if (
        socket.data.userId &&
        String(socket.data.userId) !== String(senderId)
      ) {
        console.error("[ArenaChat] senderId mismatch with socket user");
        return;
      }

      const trimmed = String(message).trim();
      if (!trimmed) return;
      if (trimmed.length > 500) return;

      const ts = timestamp || new Date().toISOString();
      const messageId = `${senderId}-${ts}-${trimmed}`;
      const chatData = {
        arenaId: String(arenaId),
        message: trimmed,
        senderId: String(senderId),
        username:
          typeof username === "string" && username.trim()
            ? username.trim()
            : "Player",
        avatar: typeof avatar === "string" ? avatar.trim() : "",
        timestamp: ts,
        messageId,
      };

      try {
        const saved = await appendArenaChatMessage(arenaId, chatData);
        if (saved?.messageId) {
          chatData.messageId = saved.messageId;
          chatData.timestamp = saved.timestamp;
        }
      } catch (persistErr) {
        console.error("[ArenaChat] persist failed:", persistErr);
      }

      io.to(arenaRoom(arenaId)).emit("arena:chat:receive", chatData);
    } catch (error) {
      console.error("[ArenaChat] Error handling arena:chat:send:", error);
    }
  });

  // Draw request handlers are now handled via API endpoints in routes/games.js
  // WebSocket events are emitted from the API endpoints after database operations

  socket.on("watch-invite", (token) => {
    if (!token) return;
    socket.join(`invite:${token}`);
  });

  socket.on("unwatch-invite", (token) => {
    if (!token) return;
    socket.leave(`invite:${token}`);
  });

  // Handle sending invitation via WebSocket
  socket.on("send-invite", async (payload) => {
    try {
      const { friendId, gameType, timeControl, matchType, preferredColor } =
        payload || {};
      if (!friendId) {
        socket.emit("invite-error", {
          message: "Friend ID is required",
        });
        return;
      }
      if (!socket.data.userId) {
        socket.emit("invite-error", {
          message: "User not registered. Please reconnect.",
        });
        return;
      }

      const GameInvitation = require("./models/GameInvitation");
      const Game = require("./models/Game");
      const User = require("./models/User");
      const crypto = require("crypto");

      const sender = await User.findById(socket.data.userId);
      const opponent = await User.findById(friendId);

      if (!sender) {
        socket.emit("invite-error", {
          message: "Sender not found",
        });
        return;
      }
      if (!opponent) {
        socket.emit("invite-error", {
          message: "Friend not found",
        });
        return;
      }

      const { usersAreBlocked } = require("./utils/user-blocks");
      if (await usersAreBlocked(sender._id.toString(), friendId)) {
        socket.emit("invite-error", {
          message: "Cannot challenge this user",
        });
        return;
      }

      if (sender.hasAcceptedPolicies !== true) {
        socket.emit("invite-error", {
          code: "POLICY_ACCEPTANCE_REQUIRED",
          message:
            "Policy acknowledgment is required before sending challenges.",
        });
        return;
      }

      // Check for existing pending invitation
      const existingPending = await GameInvitation.findOne({
        fromUser: sender._id,
        toUser: opponent._id,
        status: "pending",
        expiresAt: { $gt: new Date() },
      });

      if (existingPending) {
        const staleGame = await Game.findOne({ gameId: existingPending.gameId });
        if (staleGame && staleGame.status === "active") {
          socket.emit("invite-error", {
            message: "You already have a pending challenge to this user",
          });
          return;
        }

        existingPending.status = "expired";
        await existingPending.save();
      }

      // Create game
      const gameId = Math.random().toString(36).substr(2, 9);
      const DEFAULT_TIME_CONTROLS = {
        bullet: { initial: 60000, increment: 1000 },
        blitz: { initial: 180000, increment: 2000 },
        rapid: { initial: 600000, increment: 0 },
        classical: { initial: 900000, increment: 10000 },
      };
      const normalizedGameType = gameType?.toLowerCase() || "blitz";
      const normalizedMatchType =
        matchType === "unrated" || matchType === "casual" ? "unrated" : "rated";
      const isRated = normalizedMatchType === "rated";
      const resolvedTimeControl =
        timeControl ||
        DEFAULT_TIME_CONTROLS[normalizedGameType] ||
        DEFAULT_TIME_CONTROLS.blitz;

      const { setGameCategory } = require("./services/ratingEngine");
      const seats = resolveInviteSeats(
        sender._id,
        opponent._id,
        preferredColor
      );
      
      const game = new Game({
        gameId: gameId,
        type: "friend",
        isRated,
        players: {
          white: seats.white,
          black: seats.black,
        },
        timeControl: resolvedTimeControl,
        timeRemaining: {
          white: resolvedTimeControl.initial,
          black: resolvedTimeControl.initial,
        },
        status: "active",
      });
      
      // Set category based on time control
      setGameCategory(game);
      await game.save();

      // Create invitation
      const token = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      const invitation = await GameInvitation.create({
        token,
        fromUser: sender._id,
        toUser: opponent._id,
        toEmail: opponent.email,
        gameType: normalizedGameType,
        matchType: normalizedMatchType,
        timeControl: resolvedTimeControl,
        preferredColor: seats.inviterSide,
        expiresAt,
        gameId: gameId,
      });

      await invitation.populate([
        { path: "fromUser", select: "username fullName avatar rating ratings country" },
        { path: "toUser", select: "username fullName avatar rating ratings country" },
      ]);

      const formatted = {
        id: invitation._id,
        token: invitation.token,
        status: invitation.status,
        gameType: invitation.gameType,
        matchType: invitation.matchType || "rated",
        gameFormat: "friend",
        preferredColor: seats.inviterSide,
        inviterSide: seats.inviterSide,
        inviteeSide: seats.inviteeSide,
        timeControl: invitation.timeControl,
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
        gameId: invitation.gameId,
        from: {
          id: invitation.fromUser._id,
          username: invitation.fromUser.username,
          fullName: invitation.fromUser.fullName,
          rating: invitation.fromUser.rating,
          avatar: invitation.fromUser.avatar,
          country: invitation.fromUser.country || "",
        },
        to: {
          id: invitation.toUser._id,
          username: invitation.toUser.username,
          fullName: invitation.toUser.fullName,
          rating: invitation.toUser.rating,
          avatar: invitation.toUser.avatar,
          country: invitation.toUser.country || "",
        },
      };

      // Emit to recipient
      io.to(`user:${opponent._id.toString()}`).emit(
        "challenge:incoming",
        formatted
      );

      // Emit confirmation to sender
      socket.emit("invite-sent", formatted);

      try {
        const { sendChallengePush } = require("./utils/pushNotifications");
        void sendChallengePush(opponent._id, sender);
      } catch (pushErr) {
        console.warn("challenge push skipped:", pushErr.message);
      }

      console.log(
        `✅ Invitation sent via WebSocket: ${token} from ${sender._id} to ${opponent._id}`
      );
    } catch (err) {
      console.error("send-invite socket handler error:", err);
      socket.emit("invite-error", {
        message: "Failed to send invitation",
        error: err.message,
      });
    }
  });

  // Handle accepting invitation via WebSocket
  socket.on("accept-invite", async (payload) => {
    try {
      const { token } = payload || {};
      if (!token || !socket.data.userId) return;

      const currentUserAllowed = await ensurePoliciesAcceptedForUser(
        socket.data.userId
      );
      if (!currentUserAllowed) {
        socket.emit("invite-error", {
          code: "POLICY_ACCEPTANCE_REQUIRED",
          message:
            "Policy acknowledgment is required before accepting invitations.",
        });
        return;
      }

      // ---------------------------
      // Rematch tokens support (rematch_<RematchRequestId>)
      // ---------------------------
      if (typeof token === "string" && token.startsWith("rematch_")) {
        const RematchRequest = require("./models/RematchRequest");
        const Game = require("./models/Game");

        const rematchId = token.replace("rematch_", "");
        const rematchRequest = await RematchRequest.findById(rematchId).populate([
          { path: "fromUser", select: "username fullName avatar rating country" },
          { path: "toUser", select: "username fullName avatar rating country" },
        ]);

        if (!rematchRequest) {
          socket.emit("invite-error", { message: "Invitation not found" });
          return;
        }

        // Only the recipient can accept
        if (
          rematchRequest.toUser?._id?.toString() !== socket.data.userId?.toString()
        ) {
          socket.emit("invite-error", {
            message: "You are not allowed to accept this invite",
          });
          return;
        }

        if (rematchRequest.status !== "pending") {
          socket.emit("invite-error", {
            message: `Invitation already ${rematchRequest.status}`,
          });
          return;
        }
        const rematchExpiresAt = new Date(
          new Date(rematchRequest.createdAt).getTime() + 24 * 60 * 60 * 1000
        );
        if (rematchExpiresAt < new Date()) {
          rematchRequest.status = "expired";
          await rematchRequest.save();
          socket.emit("invite-error", { message: "Invitation has expired" });
          return;
        }

        // Load original game
        const originalGameId = rematchRequest.originalGameId;
        const originalGame = await Game.findOne({ gameId: originalGameId });
        if (!originalGame) {
          socket.emit("invite-error", { message: "Game not found" });
          return;
        }

        // Create new game with swapped colors (same time control)
        const { setGameCategory } = require("./services/ratingEngine");
        const newGameId = Math.random().toString(36).substr(2, 9);
        const newGame = new Game({
          gameId: newGameId,
          type: "friend",
          isRated: originalGame.isRated !== false,
          players: {
            white: originalGame.players.black,
            black: originalGame.players.white,
          },
          timeControl: rematchRequest.timeControl || originalGame.timeControl,
          timeRemaining: {
            white:
              (rematchRequest.timeControl || originalGame.timeControl)?.initial ||
              300000,
            black:
              (rematchRequest.timeControl || originalGame.timeControl)?.initial ||
              300000,
          },
          status: "active",
        });
        setGameCategory(newGame);
        await newGame.save();

        // Mark rematch request accepted and store new gameId
        rematchRequest.status = "accepted";
        rematchRequest.gameId = newGameId;
        await rematchRequest.save();

        const formatted = {
          id: rematchRequest._id,
          token: `rematch_${rematchRequest._id}`,
          type: "rematch",
          status: "accepted",
          gameType: rematchRequest.gameType || "blitz",
          matchType: originalGame.isRated === false ? "unrated" : "rated",
          timeControl: rematchRequest.timeControl || originalGame.timeControl,
          gameId: newGameId,
          originalGameId,
          createdAt: rematchRequest.createdAt,
          from: rematchRequest.fromUser
            ? {
                id: rematchRequest.fromUser._id,
                username: rematchRequest.fromUser.username,
                fullName: rematchRequest.fromUser.fullName,
                rating: rematchRequest.fromUser.rating,
                avatar: rematchRequest.fromUser.avatar,
              }
            : null,
          to: rematchRequest.toUser
            ? {
                id: rematchRequest.toUser._id,
                username: rematchRequest.toUser.username,
                fullName: rematchRequest.toUser.fullName,
                rating: rematchRequest.toUser.rating,
                avatar: rematchRequest.toUser.avatar,
              }
            : null,
        };

        // Remove from notifications for both users
        io.to(`user:${rematchRequest.fromUser._id.toString()}`).emit(
          "challenge:update",
          formatted
        );
        io.to(`user:${rematchRequest.toUser._id.toString()}`).emit(
          "challenge:update",
          formatted
        );

        // Tell both clients to start the rematch (new game)
        const fromId = rematchRequest.fromUser._id.toString();
        const toId = rematchRequest.toUser._id.toString();
        const newWhiteId = originalGame.players.black?.toString();
        const newBlackId = originalGame.players.white?.toString();

        io.to(`user:${fromId}`).emit("rematch:start", {
          gameId: newGameId,
          newColor: fromId === newWhiteId ? "white" : "black",
        });
        io.to(`user:${toId}`).emit("rematch:start", {
          gameId: newGameId,
          newColor: toId === newWhiteId ? "white" : "black",
        });

        gameReadyState.set(newGameId, {});
        io.to(`user:${fromId}`).emit("ready:reset", { gameId: newGameId });
        io.to(`user:${toId}`).emit("ready:reset", { gameId: newGameId });

        // Confirm to acceptor (keeps existing dashboard UX consistent)
        socket.emit("invite-accepted", {
          gameId: newGameId,
          invitation: formatted,
        });

        console.log(`✅ Rematch accepted via WebSocket: ${token} -> ${newGameId}`);
        return;
      }

      const GameInvitation = require("./models/GameInvitation");
      const Game = require("./models/Game");
      const User = require("./models/User");

      const invitation = await GameInvitation.findOne({ token }).populate([
        { path: "fromUser", select: "username fullName avatar rating ratings country" },
        { path: "toUser", select: "username fullName avatar rating ratings country" },
      ]);

      if (!invitation) {
        socket.emit("invite-error", { message: "Invitation not found" });
        return;
      }

      // Open challenge links: B claims (awaiting host) OR A confirms if already claimed.
      if (invitation.isOpenLink) {
        const acceptor = await User.findById(socket.data.userId);
        if (!acceptor) {
          socket.emit("invite-error", { message: "User not found" });
          return;
        }
        const {
          claimOpenLinkInvitation,
          confirmOpenLinkByHost,
          formatOpenLinkSocketPayload,
        } = require("./utils/openLinkInvite");

        const fromId = String(invitation.fromUser?._id || invitation.fromUser);
        const isHost = fromId === String(socket.data.userId);

        if (invitation.status === "claimed" && isHost) {
          try {
            const result = await confirmOpenLinkByHost(
              invitation,
              acceptor,
              "accept",
              io
            );
            if (result.game) {
              const gameId = result.game.gameId;
              if (!gameRoomSockets.has(gameId)) {
                gameRoomSockets.set(gameId, new Set());
              }
              if (!gameRoomUsers.has(gameId)) {
                gameRoomUsers.set(gameId, new Set());
              }
              socket.join(gameId);
              gameRoomSockets.get(gameId).add(socket.id);
              gameRoomUsers.get(gameId).add(String(acceptor._id));
              socket.emit("invite-accepted", {
                gameId,
                invitation: formatOpenLinkSocketPayload(result.invitation),
              });
            }
            console.log(`✅ Open challenge link confirmed by host: ${token}`);
          } catch (confirmErr) {
            socket.emit("invite-error", {
              message: confirmErr.message || "Failed to confirm challenge link",
              code: confirmErr.code,
            });
          }
          return;
        }

        try {
          const { invitation: claimed, game, awaitingHostConfirm } =
            await claimOpenLinkInvitation(invitation, acceptor, io);
          const formatted = formatOpenLinkSocketPayload(claimed);
          const gameId = game.gameId;
          if (!gameRoomSockets.has(gameId)) {
            gameRoomSockets.set(gameId, new Set());
          }
          if (!gameRoomUsers.has(gameId)) {
            gameRoomUsers.set(gameId, new Set());
          }
          const socketSet = gameRoomSockets.get(gameId);
          socket.join(gameId);
          socketSet.add(socket.id);

          socket.emit("invite-accepted", {
            gameId: game.gameId,
            invitation: formatted,
            awaitingHostConfirm: Boolean(awaitingHostConfirm),
          });
          console.log(
            `✅ Open challenge link claimed via WebSocket: ${token} (awaiting host=${!!awaitingHostConfirm})`
          );
        } catch (claimErr) {
          socket.emit("invite-error", {
            message: claimErr.message || "Failed to accept challenge link",
            code: claimErr.code,
          });
        }
        return;
      }

      if (!invitation.toUser || !invitation.toUser._id.equals(socket.data.userId)) {
        socket.emit("invite-error", {
          message: "You are not allowed to accept this invite",
        });
        return;
      }

      if (invitation.status !== "pending") {
        socket.emit("invite-error", {
          message: `Invitation already ${invitation.status}`,
        });
        return;
      }

      if (invitation.expiresAt < new Date()) {
        invitation.status = "expired";
        await invitation.save();
        socket.emit("invite-error", { message: "Invitation has expired" });
        return;
      }

      const game = await Game.findOne({ gameId: invitation.gameId });
      if (!game) {
        socket.emit("invite-error", { message: "Game not found" });
        return;
      }
      if (["completed", "abandoned", "draw"].includes(String(game.status || "").toLowerCase())) {
        socket.emit("invite-error", { message: "Invitation is no longer actionable" });
        return;
      }

      invitation.status = "accepted";
      await invitation.save();
      await FindRivalJoinWait.stampAndSchedule(game);

      const fromId = String(invitation.fromUser._id);
      const whiteId = String(game.players.white?._id || game.players.white || "");
      const inviterIsWhite = whiteId === fromId;
      const inviterSide = inviterIsWhite ? "white" : "black";
      const inviteeSide = inviterIsWhite ? "black" : "white";

      const formatted = {
        id: invitation._id,
        token: invitation.token,
        status: invitation.status,
        gameType: invitation.gameType,
        matchType: invitation.matchType || "rated",
        gameFormat: "friend",
        preferredColor: inviterSide,
        inviterSide,
        inviteeSide,
        timeControl: invitation.timeControl,
        gameId: game.gameId,
        from: {
          id: invitation.fromUser._id,
          username: invitation.fromUser.username,
          fullName: invitation.fromUser.fullName,
          rating: invitation.fromUser.rating,
          avatar: invitation.fromUser.avatar,
          country: invitation.fromUser.country || "",
        },
        to: {
          id: invitation.toUser._id,
          username: invitation.toUser.username,
          fullName: invitation.toUser.fullName,
          rating: invitation.toUser.rating,
          avatar: invitation.toUser.avatar,
          country: invitation.toUser.country || "",
        },
      };

      // Accept is not "opened the board" — do not join-game / userSet.add.
      const gameId = game.gameId;
      if (!gameRoomUsers.has(gameId)) {
        gameRoomUsers.set(gameId, new Set());
      }
      const userSet = gameRoomUsers.get(gameId);

      const acceptingUserId = invitation.toUser._id.toString();

      // Check if the sender is already in the room
      const senderId = invitation.fromUser._id.toString();
      const senderInRoom = userSet.has(senderId);

      // Notify sender that opponent joined
      io.to(`user:${invitation.fromUser._id.toString()}`).emit(
        "opponent-joined",
        {
          gameId: game.gameId,
          opponent: {
            id: invitation.toUser._id,
            username: invitation.toUser.username,
            fullName: invitation.toUser.fullName,
            avatar: invitation.toUser.avatar,
            rating: invitation.toUser.rating,
            ratings: invitation.toUser.ratings,
            country: invitation.toUser.country || "",
          },
        }
      );

      // Emit player-joined to game room (with userId + profile so clients can show flag before refetch)
      io.to(gameId).emit("player-joined", {
        gameId: game.gameId,
        userId: acceptingUserId,
        player: {
          id: invitation.toUser._id,
          username: invitation.toUser.username,
          fullName: invitation.toUser.fullName,
          avatar: invitation.toUser.avatar,
          rating: invitation.toUser.rating,
          ratings: invitation.toUser.ratings,
          country: invitation.toUser.country || "",
        },
      });

      // If sender is already in the room, notify the accepting user about the sender (incl. country for UI)
      if (senderInRoom) {
        socket.emit("player-joined", {
          gameId: game.gameId,
          userId: senderId,
          player: {
            id: invitation.fromUser._id,
            username: invitation.fromUser.username,
            fullName: invitation.fromUser.fullName,
            avatar: invitation.fromUser.avatar,
            rating: invitation.fromUser.rating,
            ratings: invitation.fromUser.ratings,
            country: invitation.fromUser.country || "",
          },
        });
      }

      // Broadcast update to both users
      io.to(`user:${invitation.fromUser._id.toString()}`).emit(
        "challenge:update",
        formatted
      );
      io.to(`user:${invitation.toUser._id.toString()}`).emit(
        "challenge:update",
        formatted
      );

      // Confirm to acceptor
      socket.emit("invite-accepted", {
        gameId: game.gameId,
        invitation: formatted,
      });

      console.log(`✅ Invitation accepted via WebSocket: ${token}`);
    } catch (err) {
      console.error("accept-invite socket handler error:", err);
      socket.emit("invite-error", {
        message: "Failed to accept invitation",
        error: err.message,
      });
    }
  });

  // Handle declining invitation via WebSocket
  socket.on("decline-invite", async (payload) => {
    try {
      const { token } = payload || {};
      if (!token || !socket.data.userId) return;

      // ---------------------------
      // Rematch tokens support (rematch_<RematchRequestId>)
      // ---------------------------
      if (typeof token === "string" && token.startsWith("rematch_")) {
        const RematchRequest = require("./models/RematchRequest");

        const rematchId = token.replace("rematch_", "");
        const rematchRequest = await RematchRequest.findById(rematchId).populate([
          { path: "fromUser", select: "username fullName avatar rating country" },
          { path: "toUser", select: "username fullName avatar rating country" },
        ]);

        if (!rematchRequest) {
          socket.emit("invite-error", { message: "Invitation not found" });
          return;
        }

        // Only the recipient can decline
        if (
          rematchRequest.toUser?._id?.toString() !== socket.data.userId?.toString()
        ) {
          socket.emit("invite-error", {
            message: "You are not allowed to decline this invite",
          });
          return;
        }

        if (rematchRequest.status !== "pending") {
          socket.emit("invite-error", {
            message: `Invitation already ${rematchRequest.status}`,
          });
          return;
        }
        const rematchExpiresAt = new Date(
          new Date(rematchRequest.createdAt).getTime() + 24 * 60 * 60 * 1000
        );
        if (rematchExpiresAt < new Date()) {
          rematchRequest.status = "expired";
          await rematchRequest.save();
          socket.emit("invite-error", { message: "Invitation has expired" });
          return;
        }

        rematchRequest.status = "declined";
        await rematchRequest.save();

        const formatted = {
          id: rematchRequest._id,
          token: `rematch_${rematchRequest._id}`,
          type: "rematch",
          status: "declined",
          gameType: rematchRequest.gameType || "blitz",
          timeControl: rematchRequest.timeControl,
          gameId: rematchRequest.gameId || rematchRequest.originalGameId,
          originalGameId: rematchRequest.originalGameId,
          createdAt: rematchRequest.createdAt,
          from: rematchRequest.fromUser
            ? {
                id: rematchRequest.fromUser._id,
                username: rematchRequest.fromUser.username,
                fullName: rematchRequest.fromUser.fullName,
                rating: rematchRequest.fromUser.rating,
                avatar: rematchRequest.fromUser.avatar,
              }
            : null,
          to: rematchRequest.toUser
            ? {
                id: rematchRequest.toUser._id,
                username: rematchRequest.toUser.username,
                fullName: rematchRequest.toUser.fullName,
                rating: rematchRequest.toUser.rating,
                avatar: rematchRequest.toUser.avatar,
              }
            : null,
        };

        // Remove from notifications for both users
        io.to(`user:${rematchRequest.fromUser._id.toString()}`).emit(
          "challenge:update",
          formatted
        );
        io.to(`user:${rematchRequest.toUser._id.toString()}`).emit(
          "challenge:update",
          formatted
        );

        // Also notify requester (optional toast/banner listeners)
        io.to(`user:${rematchRequest.fromUser._id.toString()}`).emit(
          "rematch:declined",
          { gameId: rematchRequest.originalGameId, fromUserId: socket.data.userId }
        );

        // Confirm to decliner (keeps existing dashboard UX consistent)
        socket.emit("invite-declined", formatted);

        console.log(`✅ Rematch declined via WebSocket: ${token}`);
        return;
      }

      const GameInvitation = require("./models/GameInvitation");
      const Game = require("./models/Game");

      const invitation = await GameInvitation.findOne({ token }).populate([
        { path: "fromUser", select: "username fullName avatar rating ratings country" },
        { path: "toUser", select: "username fullName avatar rating ratings country" },
      ]);

      if (!invitation) {
        socket.emit("invite-error", { message: "Invitation not found" });
        return;
      }

      // Host (A) declines a claimed open-link challenge
      if (
        invitation.isOpenLink &&
        invitation.status === "claimed" &&
        String(invitation.fromUser?._id || invitation.fromUser) ===
          String(socket.data.userId)
      ) {
        const { confirmOpenLinkByHost } = require("./utils/openLinkInvite");
        const host = await require("./models/User").findById(socket.data.userId);
        if (!host) {
          socket.emit("invite-error", { message: "User not found" });
          return;
        }
        try {
          await confirmOpenLinkByHost(invitation, host, "decline", io);
          socket.emit("invite-declined", {
            token: invitation.token,
            gameId: invitation.gameId,
            status: "declined",
          });
          console.log(`✅ Open challenge link declined by host: ${token}`);
        } catch (err) {
          socket.emit("invite-error", {
            message: err.message || "Failed to decline challenge",
            code: err.code,
          });
        }
        return;
      }

      if (!invitation.toUser || !invitation.toUser._id.equals(socket.data.userId)) {
        socket.emit("invite-error", {
          message: "You are not allowed to decline this invite",
        });
        return;
      }
      if (invitation.status !== "pending" && invitation.status !== "claimed") {
        socket.emit("invite-error", {
          message: `Invitation already ${invitation.status}`,
        });
        return;
      }
      if (invitation.expiresAt < new Date()) {
        invitation.status = "expired";
        await invitation.save();
        socket.emit("invite-error", { message: "Invitation has expired" });
        return;
      }

      invitation.status = "declined";
      await invitation.save();

      // Mark game as abandoned if it exists
      if (invitation.gameId) {
        const game = await Game.findOne({ gameId: invitation.gameId });
        if (game) {
          game.status = "abandoned";
          await game.save();
        }
      }

      const formatted = {
        id: invitation._id,
        token: invitation.token,
        status: invitation.status,
        gameType: invitation.gameType,
        timeControl: invitation.timeControl,
        gameId: invitation.gameId,
        from: {
          id: invitation.fromUser._id,
          username: invitation.fromUser.username,
          fullName: invitation.fromUser.fullName,
          rating: invitation.fromUser.rating,
          avatar: invitation.fromUser.avatar,
        },
        to: {
          id: invitation.toUser._id,
          username: invitation.toUser.username,
          fullName: invitation.toUser.fullName,
          rating: invitation.toUser.rating,
          avatar: invitation.toUser.avatar,
        },
      };

      // Broadcast update to both users
      io.to(`user:${invitation.fromUser._id.toString()}`).emit(
        "challenge:update",
        formatted
      );
      io.to(`user:${invitation.toUser._id.toString()}`).emit(
        "challenge:update",
        formatted
      );

      // Confirm to decliner
      socket.emit("invite-declined", formatted);

      console.log(`✅ Invitation declined via WebSocket: ${token}`);
    } catch (err) {
      console.error("decline-invite socket handler error:", err);
      socket.emit("invite-error", {
        message: "Failed to decline invitation",
        error: err.message,
      });
    }
  });

  // ========== REMATCH SYSTEM ==========
  // Handle rematch request
  socket.on("rematch:request", async (payload) => {
    try {
      const { gameId, senderId } = payload || {};
      if (!gameId || !senderId || !socket.data.userId) return;

      const senderAllowed = await ensurePoliciesAcceptedForUser(senderId);
      if (!senderAllowed) {
        socket.emit("rematch:error", {
          code: "POLICY_ACCEPTANCE_REQUIRED",
          message:
            "Policy acknowledgment is required before requesting rematches.",
        });
        return;
      }

      const Game = require("./models/Game");
      const game = await Game.findOne({ gameId })
        .populate("players.white players.black")
        .lean();

      if (!game) {
        socket.emit("rematch:error", { message: "Game not found" });
        return;
      }

      // Verify sender is part of the game
      const isWhite = game.players.white?._id?.toString() === senderId.toString();
      const isBlack = game.players.black?._id?.toString() === senderId.toString();
      if (!isWhite && !isBlack) {
        socket.emit("rematch:error", { message: "You are not part of this game" });
        return;
      }

      // Find opponent
      const opponentId = isWhite
        ? game.players.black?._id?.toString()
        : game.players.white?._id?.toString();

      if (!opponentId) {
        socket.emit("rematch:error", { message: "Opponent not found" });
        return;
      }

      // Create rematch request in database
      const RematchRequest = require("./models/RematchRequest");
      
      // Delete any existing pending rematch requests for this game
      await RematchRequest.deleteMany({
        originalGameId: gameId,
        status: "pending",
      });
      
      // Get time control from the game (reuse same time control)
      const timeControl = game.timeControl || { initial: 300000, increment: 3 };
      const gameType = game.gameType || "blitz";
      const rematchIsRated = game.isRated !== false;
      
      // Create new rematch request
      const rematchRequest = await RematchRequest.create({
        gameId: gameId, // Use same gameId for now, will be updated when accepted
        fromUser: senderId,
        toUser: opponentId,
        originalGameId: gameId,
        status: "pending",
        timeControl: timeControl,
        gameType: gameType,
        isRated: rematchIsRated,
      });
      
      await rematchRequest.populate([
        { path: "fromUser", select: "username fullName avatar rating country" },
      ]);
      
      // Format rematch request similar to challenge invitation
      const formattedRematch = {
        id: rematchRequest._id,
        token: `rematch_${rematchRequest._id}`,
        type: "rematch",
        gameType: rematchRequest.gameType || "blitz",
        matchType: rematchIsRated ? "rated" : "unrated",
        timeControl: rematchRequest.timeControl || timeControl,
        gameId: gameId,
        originalGameId: gameId,
        status: "pending",
        createdAt: rematchRequest.createdAt,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours expiry
        from: rematchRequest.fromUser
          ? {
              id: rematchRequest.fromUser._id,
              username: rematchRequest.fromUser.username,
              fullName: rematchRequest.fromUser.fullName,
              rating: rematchRequest.fromUser.rating,
              avatar: rematchRequest.fromUser.avatar,
            }
          : null,
      };
      
      // Broadcast rematch request ONLY to opponent (not to sender)
      io.to(`user:${opponentId}`).emit("rematch:offered", {
        gameId,
        fromUserId: senderId,
      });
      
      // Also emit challenge:incoming event so it appears in notifications sidebar
      io.to(`user:${opponentId}`).emit("challenge:incoming", formattedRematch);
      
      // Also emit to the game room BUT exclude the sender's socket
      const opponentSockets = onlineUsers.get(opponentId);
      if (opponentSockets) {
        opponentSockets.forEach((socketId) => {
          const s = io.sockets.sockets.get(socketId);
          if (s && s.rooms.has(gameId)) {
            s.emit("rematch:offered", {
              gameId,
              fromUserId: senderId,
            });
          }
        });
      }

      console.log(`🔄 Rematch requested: ${gameId} by ${senderId} to ${opponentId}`);
    } catch (err) {
      console.error("rematch:request socket handler error:", err);
      socket.emit("rematch:error", {
        message: "Failed to request rematch",
        error: err.message,
      });
    }
  });

  // Handle rematch decline
  socket.on("rematch:decline", async (payload) => {
    try {
      const { gameId, senderId } = payload || {};
      if (!gameId || !senderId || !socket.data.userId) return;

      const Game = require("./models/Game");
      const game = await Game.findOne({ gameId })
        .populate("players.white players.black")
        .lean();

      if (!game) return;

      // Find opponent
      const isWhite = game.players.white?._id?.toString() === senderId.toString();
      const opponentId = isWhite
        ? game.players.black?._id?.toString()
        : game.players.white?._id?.toString();

      // Update rematch request status
      const RematchRequest = require("./models/RematchRequest");
      const rematchRequest = await RematchRequest.findOne({
        originalGameId: gameId,
        toUser: senderId,
        status: "pending",
      });
      
      if (rematchRequest) {
        rematchRequest.status = "declined";
        await rematchRequest.save();
      }
      
      if (opponentId) {
        // Notify opponent that rematch was declined
        io.to(`user:${opponentId}`).emit("rematch:declined", {
          gameId,
          fromUserId: senderId,
        });
        
        // Also emit challenge:update to remove from notifications
        io.to(`user:${opponentId}`).emit("challenge:update", {
          id: rematchRequest?._id,
          type: "rematch",
          status: "declined",
        });
      }

      console.log(`❌ Rematch declined: ${gameId} by ${senderId}`);
    } catch (err) {
      console.error("rematch:decline socket handler error:", err);
    }
  });

  // Handle rematch accept
  socket.on("rematch:accept", async (payload) => {
    try {
      const { gameId, senderId } = payload || {};
      if (!gameId || !senderId || !socket.data.userId) return;

      const senderAllowed = await ensurePoliciesAcceptedForUser(senderId);
      if (!senderAllowed) {
        socket.emit("rematch:error", {
          code: "POLICY_ACCEPTANCE_REQUIRED",
          message:
            "Policy acknowledgment is required before accepting rematches.",
        });
        return;
      }

      const Game = require("./models/Game");
      const User = require("./models/User");
      const game = await Game.findOne({ gameId })
        .populate("players.white players.black")
        .exec();

      if (!game) {
        socket.emit("rematch:error", { message: "Game not found" });
        return;
      }

      // Verify sender is part of the game
      const isWhite = game.players.white?._id?.toString() === senderId.toString();
      const isBlack = game.players.black?._id?.toString() === senderId.toString();
      if (!isWhite && !isBlack) {
        socket.emit("rematch:error", { message: "You are not part of this game" });
        return;
      }

      // Get opponent
      const opponentId = isWhite
        ? game.players.black?._id?.toString()
        : game.players.white?._id?.toString();

      if (!opponentId) {
        socket.emit("rematch:error", { message: "Opponent not found" });
        return;
      }

      // Update rematch request status (acceptor may be either fromUser or toUser)
      const RematchRequest = require("./models/RematchRequest");
      const rematchRequest = await RematchRequest.findOne({
        originalGameId: gameId,
        status: "pending",
        $or: [
          { fromUser: senderId, toUser: opponentId },
          { fromUser: opponentId, toUser: senderId },
        ],
      });
      
      // Create new game with SWAPPED colors (same rated/casual as original)
      const { setGameCategory } = require("./services/ratingEngine");
      const rematchIsRated = game.isRated !== false;
      const newGameId = Math.random().toString(36).substr(2, 9);
      const newGame = new Game({
        gameId: newGameId,
        type: game.type === "multiplayer" ? "multiplayer" : "friend",
        isRated: rematchIsRated,
        players: {
          // Swap colors: previous white becomes black, previous black becomes white
          white: isWhite ? opponentId : senderId,   // If sender was white, opponent becomes white; if sender was black, sender becomes white
          black: isWhite ? senderId : opponentId,   // If sender was white, sender becomes black; if sender was black, opponent becomes black
        },
        timeControl: game.timeControl,
        timeRemaining: {
          white: game.timeControl.initial,
          black: game.timeControl.initial,
        },
        status: "active",
      });
      setGameCategory(newGame);
      await newGame.save();
      
      // Update rematch request status and new gameId
      if (rematchRequest) {
        rematchRequest.status = "accepted";
        rematchRequest.gameId = newGameId; // Update with new gameId
        await rematchRequest.save();
        
        // Emit challenge:update to remove from notifications
        const rematchUpdate = {
          id: rematchRequest._id,
          token: `rematch_${rematchRequest._id}`,
          type: "rematch",
          status: "accepted",
          gameId: newGameId,
          matchType: rematchIsRated ? "rated" : "unrated",
        };
        io.to(`user:${senderId}`).emit("challenge:update", rematchUpdate);
        io.to(`user:${opponentId}`).emit("challenge:update", rematchUpdate);
      }

      console.log(
        `✅ Rematch accepted: New game ${newGameId} created (colors swapped, ${rematchIsRated ? "rated" : "casual"})`
      );
      console.log(`   Previous: White=${game.players.white?._id}, Black=${game.players.black?._id}`);
      console.log(`   New: White=${newGame.players.white}, Black=${newGame.players.black}`);

      gameReadyState.set(newGameId, {});

      const detachFromOldGameRoom = (userIdToLeave) => {
        const socketsForUser = onlineUsers.get(userIdToLeave);
        if (!socketsForUser) return;
        socketsForUser.forEach((socketId) => {
          const s = io.sockets.sockets.get(socketId);
          if (!s) return;
          s.leave(gameId);
          const socketSet = gameRoomSockets.get(gameId);
          if (socketSet) {
            socketSet.delete(socketId);
            if (socketSet.size === 0) gameRoomSockets.delete(gameId);
          }
        });
        const userSet = gameRoomUsers.get(gameId);
        if (userSet) {
          userSet.delete(userIdToLeave.toString());
          if (userSet.size === 0) gameRoomUsers.delete(gameId);
        }
      };
      detachFromOldGameRoom(senderId);
      detachFromOldGameRoom(opponentId);

      // Notify both players with new gameId and their new colors
      const senderNewColor = isWhite ? "black" : "white";  // Sender swaps color
      const opponentNewColor = isWhite ? "white" : "black"; // Opponent swaps color

      // Emit to sender
      socket.emit("rematch:start", {
        gameId: newGameId,
        newColor: senderNewColor,
      });

      // Emit to opponent
      io.to(`user:${opponentId}`).emit("rematch:start", {
        gameId: newGameId,
        newColor: opponentNewColor,
      });

      // Both players should join the new game room
      const senderSockets = onlineUsers.get(senderId);
      const opponentSockets = onlineUsers.get(opponentId);

      if (senderSockets) {
        senderSockets.forEach((socketId) => {
          const s = io.sockets.sockets.get(socketId);
          if (s) {
            s.join(newGameId);
            if (!gameRoomSockets.has(newGameId)) {
              gameRoomSockets.set(newGameId, new Set());
            }
            gameRoomSockets.get(newGameId).add(socketId);
            if (!gameRoomUsers.has(newGameId)) {
              gameRoomUsers.set(newGameId, new Set());
            }
            gameRoomUsers.get(newGameId).add(senderId);
          }
        });
      }

      if (opponentSockets) {
        opponentSockets.forEach((socketId) => {
          const s = io.sockets.sockets.get(socketId);
          if (s) {
            s.join(newGameId);
            if (!gameRoomSockets.has(newGameId)) {
              gameRoomSockets.set(newGameId, new Set());
            }
            gameRoomSockets.get(newGameId).add(socketId);
            if (!gameRoomUsers.has(newGameId)) {
              gameRoomUsers.set(newGameId, new Set());
            }
            gameRoomUsers.get(newGameId).add(opponentId);
          }
        });
      }

      // Notify both players that they've joined the new game
      io.to(newGameId).emit("player-joined", {
        gameId: newGameId,
        userId: senderId,
      });
      io.to(newGameId).emit("player-joined", {
        gameId: newGameId,
        userId: opponentId,
      });

      io.to(newGameId).emit("ready:reset", { gameId: newGameId });
    } catch (err) {
      console.error("rematch:accept socket handler error:", err);
      socket.emit("rematch:error", {
        message: "Failed to accept rematch",
        error: err.message,
      });
    }
  });

  socket.on("disconnect", async () => {
    const userId = socket.data.userId;
    
    // Remove from matchmaking pool on disconnect
    if (userId) {
      removeFromMatchmaking(userId.toString());
    }

    // Remove socket from game rooms and reset ready state if game hasn't started
    for (const [gameId, socketSet] of gameRoomSockets.entries()) {
      if (socketSet.has(socket.id)) {
        socketSet.delete(socket.id);

        // Clean up userId tracking if this was the last socket for this user in this game
        if (userId) {
          const userSet = gameRoomUsers.get(gameId);
          if (userSet) {
            // Check if there are any other sockets for this userId in this game room
            let hasOtherSockets = false;
            if (socketSet.size > 0) {
              for (const otherSocketId of socketSet) {
                const otherSocket = io.sockets.sockets.get(otherSocketId);
                if (
                  otherSocket &&
                  otherSocket.data.userId &&
                  otherSocket.data.userId.toString() === userId.toString()
                ) {
                  hasOtherSockets = true;
                  break;
                }
              }
            }

            // Only remove userId if no other sockets for this user remain
            if (!hasOtherSockets) {
              userSet.delete(userId.toString());
              if (userSet.size === 0) {
                gameRoomUsers.delete(gameId);
              }
              // Opponent should see connection loss even if this user stays
              // online elsewhere (another tab) outside this game room.
              clearGameHeartbeat(gameId, userId);
              void beginDisconnectGrace(gameId, userId);
              void FindRivalJoinWait.onLeft(gameId);
              broadcastGameRoomOccupants(io, gameId);
            }
          }
        }

        // If this was the last socket for a user in this game and game hasn't started, reset ready state
        if (socketSet.size > 0) {
          try {
            const Game = require("./models/Game");
            const game = await Game.findOne({ gameId }).lean();
            const gameHasStarted = game && game.moves && game.moves.length > 0;
            const clocksLive = Boolean(game?.clockStartedAt);

            // Only reset ready if the match has not actually started. Do not
            // wipe allReady after clockStartedAt just because someone briefly
            // disconnected (leave-game remount / websocket blip).
            if (!gameHasStarted && !clocksLive && gameReadyState.has(gameId)) {
              gameReadyState.delete(gameId);
              console.log(
                `🔄 Reset ready state for game ${gameId} due to disconnect (game not started)`
              );
              io.to(gameId).emit("ready:reset", { gameId });
            }
          } catch (err) {
            console.error("Error checking game state on disconnect:", err);
          }
        }

        // Clean up empty game room
        if (socketSet.size === 0) {
          gameRoomSockets.delete(gameId);
        }
      }
    }

    if (userId && onlineUsers.has(userId)) {
      const sockets = onlineUsers.get(userId);
      sockets.delete(socket.id);
      if (sockets.size === 0) {
        onlineUsers.delete(userId);

        // Last connection for this user closed -> mark offline, end any active games, and notify friends / opponents
        try {
          const arenaIds = socket.data.arenaIds
            ? [...socket.data.arenaIds]
            : [];
          if (arenaIds.length) {
            const { markArenaPlayerAway } = require("./services/customArenaEngine");
            await Promise.all(
              arenaIds.map((arenaId) =>
                markArenaPlayerAway(arenaId, userId).catch((err) => {
                  console.warn(
                    "[ArenaPresence] disconnect away mark failed:",
                    err?.message || err
                  );
                })
              )
            );
          }

          await User.findByIdAndUpdate(userId, {
            status: "offline",
            lastActive: new Date(),
          }).exec();

          const userDoc = await User.findById(userId).select("friends").lean();

          // Immediately end any active games this user is part of and award win to opponent
          const activeGames = await Game.find({
            status: "active",
            $or: [{ "players.white": userId }, { "players.black": userId }],
          }).populate("players.white players.black");

          for (const game of activeGames) {
            const gameHasMoves =
              Array.isArray(game.moves) && game.moves.length > 0;
            if (!gameHasMoves) {
              emitPlayerDisconnected(io, game.gameId, userId);
              console.log(
                `⏸️ Skipping auto-end for game ${game.gameId} (no moves made yet)`
              );
              continue;
            }
            await beginDisconnectGrace(game.gameId, userId);
          }

          if (userDoc?.friends?.length) {
            await broadcastPresence(userId, "offline");
          }
        } catch (err) {
          console.error("Presence disconnect error:", err);
        }
      } else {
        onlineUsers.set(userId, sockets);
      }
    }
    console.log("User disconnected:", socket.id);
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    success: false,
    message: "Something went wrong!",
    error:
      process.env.NODE_ENV === "development"
        ? err.message
        : "Internal server error",
  });
});

// 404 handler
app.use("*", (req, res) => {
  res.status(404).json({
    success: false,
    message: "API endpoint not found",
  });
});

const PORT = process.env.PORT || 5050;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  logLegacyMigrationStartup();
  disconnectAllSocketsForLegacyMigration(io);
  if (isLegacyMigrationModeEnabled()) {
    console.warn(
      "[LEGACY_MIGRATION] Skipping FishnetFleet / Stockfish review worker startup"
    );
  } else {
    // start() is async; sync try/catch cannot catch fleet uci timeouts.
    require("./utils/fishnet/worker")
      .start()
      .catch((err) => {
        console.error(
          "[Fishnet] failed to start local worker:",
          err && err.message ? err.message : err
        );
      });
    try {
      const fs = require("fs");
      const path = require("path");
      const engineVersionPath = path.join(__dirname, "stockfish", "ENGINE_VERSION");
      const engineVersion = fs.existsSync(engineVersionPath)
        ? fs.readFileSync(engineVersionPath, "utf8").trim()
        : "unknown";
      console.log(`[Stockfish] ENGINE_VERSION file: ${engineVersion}`);
      const { logStockfishIdentity } = require("./utils/resolveStockfishBinary");
      logStockfishIdentity();
    } catch (err) {
      console.warn(`[Stockfish] Could not read ENGINE_VERSION: ${err.message}`);
    }
  }
});

module.exports = { app, io };

// ---------------------------------------------------------------------------
// 🔁 Housekeeping: clean up stale invitations / games every 12 hours
// ---------------------------------------------------------------------------
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

async function cleanupExpiredInvitesAndGames() {
  const now = new Date();
  console.log(
    "🧹 Running scheduled cleanup for expired invitations/games:",
    now.toISOString()
  );

  try {
    // 1) Mark any still-pending invitations past expiresAt as "expired"
    const staleInvites = await GameInvitation.find({
      status: "pending",
      expiresAt: { $lt: now },
    }).lean();

    if (staleInvites.length > 0) {
      const tokens = staleInvites.map((inv) => inv.token);
      await GameInvitation.updateMany(
        { token: { $in: tokens } },
        { $set: { status: "expired" } }
      );
      console.log(`🧹 Marked ${staleInvites.length} invitations as expired`);
    }

    // 2) For any invitations we just expired (and any already expired),
    //    mark their associated games as "abandoned" if still active.
    const invitationsWithGames = await GameInvitation.find({
      status: "expired",
      gameId: { $ne: null },
    }).lean();

    if (invitationsWithGames.length > 0) {
      const gameIds = invitationsWithGames.map((inv) => inv.gameId);
      const result = await Game.updateMany(
        { gameId: { $in: gameIds }, status: "active" },
        { $set: { status: "abandoned" } }
      );
      if (result.modifiedCount) {
        console.log(
          `🧹 Marked ${result.modifiedCount} games as abandoned due to expired invites`
        );
      }
    }

    // Note: GameInvitation documents themselves have a TTL index on expiresAt,
    // so MongoDB will physically remove them automatically. This cron job
    // focuses on keeping statuses and related game records consistent.
  } catch (err) {
    console.error("❌ Cleanup job error:", err);
  }
}

setInterval(cleanupExpiredInvitesAndGames, TWELVE_HOURS_MS);

// ---------------------------------------------------------------------------
// 🗑️ Daily Cron Job: Anonymize accounts with pending_deletion (Hard Purge)
// ---------------------------------------------------------------------------
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const { anonymizeUser } = require("./utils/anonymizeUser");

async function deletePendingAccounts() {
  const now = new Date();
  console.log(
    "🗑️ Running daily account anonymization job:",
    now.toISOString()
  );

  try {
    // Find all users with pending_deletion status where deletionDate has passed
    const usersToAnonymize = await User.find({
      accountStatus: "pending_deletion",
      deletionDate: { $lt: now },
      isDeleted: { $ne: true }, // Don't process already anonymized accounts
    }).lean();

    if (usersToAnonymize.length === 0) {
      console.log("🗑️ No accounts to anonymize");
      return;
    }

    console.log(`🗑️ Found ${usersToAnonymize.length} accounts to anonymize`);

    for (const user of usersToAnonymize) {
      try {
        // Use anonymization function instead of hard delete
        // This preserves userId for foreign keys in Game, MoveHistory, etc.
        await anonymizeUser(user._id);
      } catch (error) {
        console.error(`❌ Error anonymizing account ${user._id}:`, error);
      }
    }

    console.log(`✅ Account anonymization job completed. Processed ${usersToAnonymize.length} accounts.`);
  } catch (err) {
    console.error("❌ Account anonymization job error:", err);
  }
}

// Run daily at midnight (or adjust as needed)
// For now, run every 24 hours from server start
setInterval(deletePendingAccounts, ONE_DAY_MS);

// Also run immediately on server start (for testing/development)
// Comment this out in production if you only want it to run on schedule
if (process.env.NODE_ENV === "development") {
  console.log("🔧 Development mode: Running account deletion check on startup");
  setTimeout(() => {
    deletePendingAccounts();
  }, 5000); // Wait 5 seconds after server starts
}
