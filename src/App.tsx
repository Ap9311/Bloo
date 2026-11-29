/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from "react";
import { getServerGameData, type GameDataBundle } from "../server/gameData";
import { startMageGame } from "./engine/mageEngine";
import {
  cacheOfflineBundle,
  getCachedOfflineBundle,
} from "./engine/offlineSave";

function decodeBundle(base64Payload: string, base64Key: string): GameDataBundle {
  const payloadBin = atob(base64Payload);
  const keyBin = atob(base64Key);
  const out = new Uint8Array(payloadBin.length);
  for (let i = 0; i < payloadBin.length; i++) {
    out[i] = payloadBin.charCodeAt(i) ^ keyBin.charCodeAt(i % keyBin.length);
  }
  const jsonStr = new TextDecoder("utf-8").decode(out);
  return JSON.parse(jsonStr) as GameDataBundle;
}

export default function App() {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let cleanupGame: (() => void) | undefined;
    let cancelled = false;

    const preventContext = (e: MouseEvent) => e.preventDefault();
    window.addEventListener("contextmenu", preventContext);

    async function initHuckOfflineFirst() {
      // 1. Start IMMEDIATELY from embedded/cached bundle so opening the game
      // without internet never blocks, stalls, or shows an offline error screen.
      let initialData: GameDataBundle = getServerGameData();
      const cached = getCachedOfflineBundle();
      if (cached) {
        try {
          initialData = JSON.parse(atob(cached)) as GameDataBundle;
        } catch {
          initialData = getServerGameData();
        }
      }

      if (!cancelled && stageRef.current && canvasRef.current) {
        cleanupGame = startMageGame(
          stageRef.current,
          canvasRef.current,
          initialData
        );
      }

      // 2. If online, silently sync with the backend handshake in the background
      if (typeof navigator !== "undefined" && navigator.onLine) {
        try {
          const hsRes = await fetch("/api/game/handshake", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
          });
          if (hsRes.ok) {
            const { token, k } = await hsRes.json();
            const bundleRes = await fetch("/api/game/bundle", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Game-Token": token,
              },
            });
            if (bundleRes.ok) {
              const { d } = await bundleRes.json();
              const freshData = decodeBundle(d, k);
              cacheOfflineBundle(btoa(JSON.stringify(freshData)));
            }
          }
        } catch {
          // Offline mode active — game is already running locally
        }
      }
    }

    initHuckOfflineFirst();

    return () => {
      cancelled = true;
      window.removeEventListener("contextmenu", preventContext);
      if (cleanupGame) cleanupGame();
    };
  }, []);

  return (
    <div className="fixed inset-0 w-screen h-screen bg-black overflow-hidden select-none touch-none">
      <div
        ref={stageRef}
        id="stage"
        className="fixed left-0 top-0 overflow-hidden bg-black origin-top-left will-change-transform"
      >
        <canvas
          ref={canvasRef}
          id="cvs"
          className="bg-black p-0 absolute left-0 top-0 -z-10 [image-rendering:pixelated]"
        />
      </div>
    </div>
  );
}
