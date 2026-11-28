/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from "react";
import { getServerGameData, type GameDataBundle } from "../server/gameData";
import { startMageGame } from "./engine/mageEngine";
import {
  cacheOfflineBundle,
  getCachedOfflineBundle,
} from "./engine/offlineSave";
import { usePWAInstall } from "./usePWAInstall";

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
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showInstallModal, setShowInstallModal] = useState(false);

  const installTriggerRef = useRef<() => void>(() => {});
  installTriggerRef.current = () => {
    if (isInstallable) {
      install();
    } else {
      setShowInstallModal(true);
    }
  };

  useEffect(() => {
    let cleanupGame: (() => void) | undefined;
    let cancelled = false;

    const preventContext = (e: MouseEvent) => e.preventDefault();
    window.addEventListener("contextmenu", preventContext);

    async function initProtectedOfflineGame() {
      let gameData: GameDataBundle | null = null;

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
            gameData = decodeBundle(d, k);
            // Cache encrypted bundle locally for offline cold starts
            cacheOfflineBundle(btoa(JSON.stringify(gameData)));
          }
        }
      } catch {
        // Device is offline or running inside a standalone APK/PWA wrapper
      }

      if (!gameData) {
        const cached = getCachedOfflineBundle();
        if (cached) {
          try {
            gameData = JSON.parse(atob(cached)) as GameDataBundle;
          } catch {
            gameData = getServerGameData();
          }
        } else {
          gameData = getServerGameData();
        }
      }

      if (cancelled || !stageRef.current || !canvasRef.current) return;

      cleanupGame = startMageGame(
        stageRef.current,
        canvasRef.current,
        gameData,
        () => installTriggerRef.current()
      );
    }

    initProtectedOfflineGame();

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

      {/* Subtle top-left retro Install App / APK pill when browser supports direct PWA install */}
      {!isInstalled && isInstallable && (
        <button
          onClick={install}
          className="fixed left-10 top-0.5 z-50 bg-black/80 text-lime-400 border border-lime-500/70 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold cursor-pointer hover:bg-lime-950"
        >
          + INSTALL OFFLINE APP
        </button>
      )}

      {/* Retro Offline Install / Android APK / iOS Guide Modal (opened from '?' menu -> INSTALL APP/APK) */}
      {showInstallModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 font-mono">
          <div className="w-full max-w-xs rounded-xl bg-neutral-900 border-2 border-white p-4 text-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-700 pb-2">
              <span className="text-xs font-bold text-lime-400">
                INSTALL OFFLINE APP / APK
              </span>
              <button
                onClick={() => setShowInstallModal(false)}
                className="bg-red-600 text-white text-xs font-bold px-2 py-0.5 rounded cursor-pointer"
              >
                X
              </button>
            </div>
            <div className="mt-3 text-[11px] leading-relaxed text-neutral-200 space-y-2">
              {isIOS ? (
                <p>
                  <strong>iPhone / iPad (Offline App):</strong>
                  <br />
                  1. Tap the <strong>Share</strong> icon in Safari.
                  <br />
                  2. Tap <strong>Add to Home Screen</strong>.
                </p>
              ) : (
                <p>
                  <strong>Android / Desktop (Offline App &amp; APK):</strong>
                  <br />
                  1. Open your browser menu (⋮) and tap{" "}
                  <strong>Install App</strong> or{" "}
                  <strong>Add to Home Screen</strong> (installs as a standalone
                  offline WebAPK on Android).
                  <br />
                  2. All sprites, levels, skins, music, and the Infinite Map are
                  cached 100% offline.
                </p>
              )}
            </div>
            <button
              onClick={() => setShowInstallModal(false)}
              className="mt-4 w-full rounded bg-lime-600 py-1.5 text-xs font-bold text-black cursor-pointer"
            >
              OK, GOT IT
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
