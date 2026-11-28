/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from "crypto";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import { getServerGameData } from "./server/gameData.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;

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

  // Issue a short-lived one-time session token so direct browser URL scraping is rejected
  app.post("/api/game/handshake", (_req, res) => {
    cleanupExpiredTokens();
    const token = crypto.randomBytes(24).toString("hex");
    const key = crypto.randomBytes(32);
    activeTokens.set(token, {
      key,
      expiresAt: Date.now() + 60_000, // 60 seconds TTL
    });

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.json({
      token,
      k: key.toString("base64"),
    });
  });

  // Deliver XOR-encoded game data payload only when presented with a valid one-time handshake token
  app.post("/api/game/bundle", (req, res) => {
    cleanupExpiredTokens();
    const authHeader = req.headers["x-game-token"];
    const token = typeof authHeader === "string" ? authHeader : "";
    const record = activeTokens.get(token);

    if (!record) {
      res.status(403).json({ error: "Unauthorized access" });
      return;
    }

    // Consume one-time token immediately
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

  // Block direct public static access to the old raw HTML file if anyone tries to open it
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
