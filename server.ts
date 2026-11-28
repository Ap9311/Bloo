/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from "crypto";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import { getServerGameData } from "./server/gameData.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const ADMIN_DEVICE_ID = "HUCK-DEV-32A2ACF4-A42A499E";
const UNLIMITED_COINS = 999999999;
const USERS_DB_FILE = path.join(__dirname, "server", "users_registry.json");

export interface UserRegistryRecord {
  deviceId: string;
  coins: number;
  health: number;
  maxHealth: number;
  mana: number;
  maxMana: number;
  level: number;
  unlockedLevels: number[];
  unlockedSkins: number[];
  activeSkinCid: number;
  infiniteUnlocked: boolean;
  infiniteModeActive: boolean;
  infiniteFloor: number;
  highestInfiniteFloor: number;
  totalKills: number;
  bestCoins: number;
  muted: boolean;
  updatedAt: number;
  lastSeenAt: number;
  adminOverrideAt?: number;
  userAgent?: string;
}

const usersRegistry = new Map<string, UserRegistryRecord>();

function loadUsersRegistry() {
  try {
    if (fs.existsSync(USERS_DB_FILE)) {
      const raw = fs.readFileSync(USERS_DB_FILE, "utf-8");
      const list = JSON.parse(raw) as UserRegistryRecord[];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.deviceId) {
            usersRegistry.set(item.deviceId, item);
          }
        }
      }
    }
  } catch {
    // ignore read error
  }

  // Ensure the master admin device record always exists with unlimited coins
  const existingAdmin = usersRegistry.get(ADMIN_DEVICE_ID);
  usersRegistry.set(ADMIN_DEVICE_ID, {
    deviceId: ADMIN_DEVICE_ID,
    coins: UNLIMITED_COINS,
    health: existingAdmin?.health ?? 100,
    maxHealth: existingAdmin?.maxHealth ?? 100,
    mana: existingAdmin?.mana ?? 32,
    maxMana: existingAdmin?.maxMana ?? 32,
    level: existingAdmin?.level ?? 1,
    unlockedLevels: existingAdmin?.unlockedLevels ?? [1, 2, 3],
    unlockedSkins: existingAdmin?.unlockedSkins ?? [2, 1, 7, 5, 4, 3, 6, 0],
    activeSkinCid: existingAdmin?.activeSkinCid ?? 0,
    infiniteUnlocked: true,
    infiniteModeActive: existingAdmin?.infiniteModeActive ?? false,
    infiniteFloor: existingAdmin?.infiniteFloor ?? 1,
    highestInfiniteFloor: existingAdmin?.highestInfiniteFloor ?? 1,
    totalKills: existingAdmin?.totalKills ?? 4,
    bestCoins: UNLIMITED_COINS,
    muted: existingAdmin?.muted ?? false,
    updatedAt: existingAdmin?.updatedAt ?? Date.now(),
    lastSeenAt: Date.now(),
    adminOverrideAt: Date.now(),
  });
}

function saveUsersRegistry() {
  try {
    const arr = Array.from(usersRegistry.values());
    fs.writeFileSync(USERS_DB_FILE, JSON.stringify(arr, null, 2), "utf-8");
  } catch {
    // ignore write error
  }
}

loadUsersRegistry();
saveUsersRegistry();

interface SessionTokenRecord {
  key: Buffer;
  expiresAt: number;
}

const activeTokens = new Map<string, SessionTokenRecord>();

function cleanupExpiredTokens() {
  const now = Date.now();
  for (const [token, record] of activeTokens.entries()) {
    if (record.expiresAt < now) {
      activeTokens.delete(token);
    }
  }
}

async function startServer() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json());

  // Issue a short-lived one-time session token
  app.post("/api/game/handshake", (_req, res) => {
    cleanupExpiredTokens();
    const token = crypto.randomBytes(24).toString("hex");
    const key = crypto.randomBytes(32);
    activeTokens.set(token, {
      key,
      expiresAt: Date.now() + 60_000,
    });

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.json({
      token,
      k: key.toString("base64"),
    });
  });

  // Deliver XOR-encoded game data payload
  app.post("/api/game/bundle", (req, res) => {
    cleanupExpiredTokens();
    const authHeader = req.headers["x-game-token"];
    const token = typeof authHeader === "string" ? authHeader : "";
    const record = activeTokens.get(token);

    if (!record) {
      res.status(403).json({ error: "Unauthorized access" });
      return;
    }

    activeTokens.delete(token);

    const payloadJson = JSON.stringify(getServerGameData());
    const payloadBuf = Buffer.from(payloadJson, "utf-8");
    const key = record.key;
    const encoded = Buffer.alloc(payloadBuf.length);

    for (let i = 0; i < payloadBuf.length; i++) {
      encoded[i] = payloadBuf[i] ^ key[i % key.length];
    }

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.json({
      d: encoded.toString("base64"),
    });
  });

  // Sync device save profile with backend & apply any Admin overrides
  app.post("/api/user/sync", (req, res) => {
    const body = req.body as Partial<UserRegistryRecord>;
    const deviceId = typeof body?.deviceId === "string" ? body.deviceId.trim() : "";
    if (!deviceId || !deviceId.startsWith("HUCK-DEV-")) {
      res.status(400).json({ error: "Invalid deviceId" });
      return;
    }

    const isAdminDevice = deviceId === ADMIN_DEVICE_ID;
    const existing = usersRegistry.get(deviceId);
    const clientUpdatedAt = Number(body.updatedAt || 0);

    // If an admin modified this user on the server more recently than the client's state,
    // return the server's admin-updated state so the user's device receives the boosted coins/data!
    if (
      existing &&
      existing.adminOverrideAt &&
      existing.adminOverrideAt > clientUpdatedAt
    ) {
      existing.lastSeenAt = Date.now();
      if (isAdminDevice) {
        existing.coins = UNLIMITED_COINS;
        existing.bestCoins = UNLIMITED_COINS;
      }
      usersRegistry.set(deviceId, existing);
      saveUsersRegistry();
      res.json({ record: existing, overriddenByAdmin: true });
      return;
    }

    const merged: UserRegistryRecord = {
      deviceId,
      coins: isAdminDevice
        ? UNLIMITED_COINS
        : Math.max(0, Number(body.coins ?? existing?.coins ?? 0)),
      health: Math.max(1, Number(body.health ?? existing?.health ?? 8)),
      maxHealth: Math.max(8, Number(body.maxHealth ?? existing?.maxHealth ?? 8)),
      mana: Math.max(0, Number(body.mana ?? existing?.mana ?? 8)),
      maxMana: Math.max(8, Number(body.maxMana ?? existing?.maxMana ?? 8)),
      level: Math.max(1, Number(body.level ?? existing?.level ?? 1)),
      unlockedLevels: Array.isArray(body.unlockedLevels)
        ? body.unlockedLevels
        : existing?.unlockedLevels ?? [1],
      unlockedSkins: isAdminDevice
        ? [2, 1, 7, 5, 4, 3, 6, 0]
        : Array.isArray(body.unlockedSkins)
          ? body.unlockedSkins
          : existing?.unlockedSkins ?? [2],
      activeSkinCid: Number(body.activeSkinCid ?? existing?.activeSkinCid ?? 2),
      infiniteUnlocked: isAdminDevice
        ? true
        : Boolean(body.infiniteUnlocked ?? existing?.infiniteUnlocked ?? false),
      infiniteModeActive: Boolean(
        body.infiniteModeActive ?? existing?.infiniteModeActive ?? false
      ),
      infiniteFloor: Math.max(
        1,
        Number(body.infiniteFloor ?? existing?.infiniteFloor ?? 1)
      ),
      highestInfiniteFloor: Math.max(
        Number(body.highestInfiniteFloor ?? 0),
        Number(existing?.highestInfiniteFloor ?? 0)
      ),
      totalKills: Math.max(
        Number(body.totalKills ?? 0),
        Number(existing?.totalKills ?? 0)
      ),
      bestCoins: isAdminDevice
        ? UNLIMITED_COINS
        : Math.max(
            Number(body.bestCoins ?? 0),
            Number(body.coins ?? 0),
            Number(existing?.bestCoins ?? 0)
          ),
      muted: Boolean(body.muted ?? existing?.muted ?? false),
      updatedAt: Date.now(),
      lastSeenAt: Date.now(),
      adminOverrideAt: existing?.adminOverrideAt,
      userAgent: req.headers["user-agent"] || existing?.userAgent,
    };

    usersRegistry.set(deviceId, merged);
    saveUsersRegistry();

    res.json({ record: merged, overriddenByAdmin: false });
  });

  // Strict middleware: Only HUCK-DEV-32A2ACF4-A42A499E can access /api/admin/*
  const requireAdminDevice: express.RequestHandler = (req, res, next) => {
    const headerId = req.headers["x-device-id"];
    const deviceId = typeof headerId === "string" ? headerId.trim() : "";
    if (deviceId !== ADMIN_DEVICE_ID) {
      res.status(403).json({
        error: "Access Denied: Only authorized master admin device can enter /admin.",
      });
      return;
    }
    next();
  };

  // List all registered users and their full game telemetry
  app.get("/api/admin/users", requireAdminDevice, (_req, res) => {
    const users = Array.from(usersRegistry.values()).sort(
      (a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0)
    );
    res.json({ users, adminDeviceId: ADMIN_DEVICE_ID });
  });

  // Update any user's coins, skins, level, infinite mode, health, mana, or kills
  app.post("/api/admin/users/update", requireAdminDevice, (req, res) => {
    const {
      targetDeviceId,
      coins,
      addCoins,
      level,
      health,
      maxHealth,
      mana,
      maxMana,
      activeSkinCid,
      unlockAllSkins,
      unlockAllLevels,
      infiniteUnlocked,
      infiniteFloor,
      highestInfiniteFloor,
      totalKills,
    } = req.body as {
      targetDeviceId: string;
      coins?: number;
      addCoins?: number;
      level?: number;
      health?: number;
      maxHealth?: number;
      mana?: number;
      maxMana?: number;
      activeSkinCid?: number;
      unlockAllSkins?: boolean;
      unlockAllLevels?: boolean;
      infiniteUnlocked?: boolean;
      infiniteFloor?: number;
      highestInfiniteFloor?: number;
      totalKills?: number;
    };

    if (!targetDeviceId) {
      res.status(400).json({ error: "targetDeviceId is required" });
      return;
    }

    const existing = usersRegistry.get(targetDeviceId) || {
      deviceId: targetDeviceId,
      coins: 0,
      health: 8,
      maxHealth: 8,
      mana: 8,
      maxMana: 8,
      level: 1,
      unlockedLevels: [1],
      unlockedSkins: [2],
      activeSkinCid: 2,
      infiniteUnlocked: false,
      infiniteModeActive: false,
      infiniteFloor: 1,
      highestInfiniteFloor: 0,
      totalKills: 0,
      bestCoins: 0,
      muted: false,
      updatedAt: Date.now(),
      lastSeenAt: Date.now(),
    };

    if (typeof coins === "number" && !Number.isNaN(coins)) {
      existing.coins = Math.max(0, Math.floor(coins));
    }
    if (typeof addCoins === "number" && !Number.isNaN(addCoins)) {
      existing.coins = Math.max(0, existing.coins + Math.floor(addCoins));
    }
    if (targetDeviceId === ADMIN_DEVICE_ID) {
      existing.coins = Math.max(existing.coins, UNLIMITED_COINS);
    }
    if (existing.coins > existing.bestCoins) {
      existing.bestCoins = existing.coins;
    }

    if (typeof level === "number" && !Number.isNaN(level)) {
      existing.level = Math.max(1, Math.min(3, Math.floor(level)));
      if (!existing.unlockedLevels.includes(existing.level)) {
        existing.unlockedLevels.push(existing.level);
      }
    }
    if (unlockAllLevels) {
      existing.unlockedLevels = [1, 2, 3];
    }
    if (unlockAllSkins) {
      existing.unlockedSkins = [2, 1, 7, 5, 4, 3, 6, 0];
    }
    if (typeof activeSkinCid === "number" && !Number.isNaN(activeSkinCid)) {
      existing.activeSkinCid = activeSkinCid;
      if (!existing.unlockedSkins.includes(activeSkinCid)) {
        existing.unlockedSkins.push(activeSkinCid);
      }
      const skinDef = getServerGameData().skins.find(
        (s) => s.cid === activeSkinCid
      );
      if (skinDef) {
        existing.maxHealth = skinDef.maxHp;
        existing.health = skinDef.maxHp;
        existing.maxMana = skinDef.maxMp;
        existing.mana = skinDef.maxMp;
      }
    }
    if (typeof maxHealth === "number" && !Number.isNaN(maxHealth)) {
      existing.maxHealth = Math.max(8, Math.floor(maxHealth));
    }
    if (typeof health === "number" && !Number.isNaN(health)) {
      existing.health = Math.max(1, Math.floor(health));
    }
    if (typeof maxMana === "number" && !Number.isNaN(maxMana)) {
      existing.maxMana = Math.max(8, Math.floor(maxMana));
    }
    if (typeof mana === "number" && !Number.isNaN(mana)) {
      existing.mana = Math.max(0, Math.floor(mana));
    }
    if (typeof infiniteUnlocked === "boolean") {
      existing.infiniteUnlocked = infiniteUnlocked;
    }
    if (typeof infiniteFloor === "number" && !Number.isNaN(infiniteFloor)) {
      existing.infiniteFloor = Math.max(1, Math.floor(infiniteFloor));
    }
    if (
      typeof highestInfiniteFloor === "number" &&
      !Number.isNaN(highestInfiniteFloor)
    ) {
      existing.highestInfiniteFloor = Math.max(
        0,
        Math.floor(highestInfiniteFloor)
      );
    }
    if (typeof totalKills === "number" && !Number.isNaN(totalKills)) {
      existing.totalKills = Math.max(0, Math.floor(totalKills));
    }

    const nowTs = Date.now() + 5000;
    existing.updatedAt = nowTs;
    existing.adminOverrideAt = nowTs;

    usersRegistry.set(targetDeviceId, existing);
    saveUsersRegistry();

    res.json({ success: true, user: existing });
  });

  app.use("/assets/aistudio", (_req, res) => {
    res.status(403).send("Forbidden");
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
