/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from "react";
import { getServerGameData, type GameDataBundle } from "../server/gameData";
import { AdminDashboard } from "./AdminDashboard";
import { startMageGame } from "./engine/mageEngine";
import {
  cacheOfflineBundle,
  getCachedOfflineBundle,
  getPermanentDeviceFingerprint,
  isMasterAdminDevice,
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

function checkIsAdminRoute(): boolean {
  if (typeof window === "undefined") return false;
  const path = window.location.pathname.toLowerCase();
  const hash = window.location.hash.toLowerCase();
  return (
    path === "/admin" ||
    path.startsWith("/admin/") ||
    hash === "#/admin" ||
    hash === "#admin"
  );
}

export default function App() {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [isAdminRoute, setIsAdminRoute] = useState<boolean>(() =>
    checkIsAdminRoute()
  );
  const deviceId = getPermanentDeviceFingerprint();
  const isMasterAdmin = isMasterAdminDevice(deviceId);

  const openAdminRoute = () => {
    try {
      window.history.pushState({}, "", "/admin");
    } catch {
      window.location.hash = "#/admin";
    }
    setIsAdminRoute(true);
  };

  const closeAdminRoute = () => {
    try {
      window.history.pushState({}, "", "/");
    } catch {
      window.location.hash = "";
    }
    setIsAdminRoute(false);
  };

  useEffect(() => {
    const onRouteChange = () => {
      setIsAdminRoute(checkIsAdminRoute());
    };
    window.addEventListener("popstate", onRouteChange);
    window.addEventListener("hashchange", onRouteChange);
    return () => {
      window.removeEventListener("popstate", onRouteChange);
      window.removeEventListener("hashchange", onRouteChange);
    };
  }, []);

  const installTriggerRef = useRef<() => void>(() => {});
  installTriggerRef.current = () => {
    if (isInstallable) {
      install();
    } else {
      setShowInstallModal(true);
    }
  };

  useEffect(() => {
    if (isAdminRoute) return;

    let cleanupGame: (() => void) | undefined;
    let cancelled = false;

    const preventContext = (e: MouseEvent) => e.preventDefault();
    window.addEventListener("contextmenu", preventContext);

    async function initHuckOfflineFirst() {
      // 1. Start IMMEDIATELY from embedded/cached bundle so opening the WebApp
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
          initialData,
          () => installTriggerRef.current(),
          () => openAdminRoute()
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
  }, [isAdminRoute]);

  if (isAdminRoute) {
    return <AdminDashboard onBackToGame={closeAdminRoute} />;
  }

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

      {/* Master Admin Quick Badge only visible for HUCK-DEV-32A2ACF4-A42A499E */}
      {isMasterAdmin && (
        <button
          onClick={openAdminRoute}
          className="fixed left-10 bottom-1 z-50 flex items-center gap-1 bg-red-950/90 text-amber-300 border border-amber-400/90 rounded px-2 py-0.5 font-mono text-[10px] font-bold cursor-pointer hover:bg-red-900 shadow-lg"
        >
          ★ /ADMIN (∞ COINS)
        </button>
      )}

      {/* Subtle top-left retro Install Huck Offline App pill when supported */}
      {!isInstalled && isInstallable && (
        <button
          onClick={install}
          className="fixed left-10 top-0.5 z-50 flex items-center gap-1 bg-black/85 text-lime-400 border border-lime-500/80 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold cursor-pointer hover:bg-lime-950"
        >
          <img
            src="/huck-logo.png"
            alt="Huck"
            className="w-3.5 h-3.5 rounded-xs [image-rendering:pixelated]"
          />
          + INSTALL HUCK OFFLINE
        </button>
      )}

      {/* Retro Offline Install / Android APK / iOS Guide Modal */}
      {showInstallModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 font-mono">
          <div className="w-full max-w-xs rounded-xl bg-neutral-900 border-2 border-red-500 p-4 text-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-700 pb-2">
              <div className="flex items-center gap-2">
                <img
                  src="/huck-logo.png"
                  alt="Huck"
                  className="w-6 h-6 rounded [image-rendering:pixelated]"
                />
                <span className="text-xs font-bold text-lime-400">
                  HUCK OFFLINE APP / APK
                </span>
              </div>
              <button
                onClick={() => setShowInstallModal(false)}
                className="bg-red-600 text-white text-xs font-bold px-2 py-0.5 rounded cursor-pointer"
              >
                X
              </button>
            </div>
            <div className="mt-3 text-[11px] leading-relaxed text-neutral-200 space-y-2">
              <p className="text-[10px] text-amber-300 bg-black/60 p-1.5 rounded border border-amber-500/30">
                PERMANENT DEVICE ID: <strong>{deviceId}</strong>
              </p>
              {isIOS ? (
                <p>
                  <strong>iPhone / iPad (100% Offline App):</strong>
                  <br />
                  1. Tap the <strong>Share</strong> icon in Safari.
                  <br />
                  2. Tap <strong>Add to Home Screen</strong>.
                  <br />
                  3. Open <strong>Huck</strong> from your Home Screen anytime
                  even with Airplane Mode ON!
                </p>
              ) : (
                <p>
                  <strong>Android / Desktop (Offline WebApp &amp; APK):</strong>
                  <br />
                  1. Open your browser menu (⋮) and tap{" "}
                  <strong>Install App</strong> or{" "}
                  <strong>Add to Home Screen</strong>.
                  <br />
                  2. Our offline Service Worker caches the entire Huck engine,
                  all bulky hero skins, 100-HP armor stats, and levels directly
                  on your device so it launches without internet.
                </p>
              )}
            </div>
            <button
              onClick={() => setShowInstallModal(false)}
              className="mt-4 w-full rounded bg-red-600 py-1.5 text-xs font-bold text-white cursor-pointer"
            >
              PLAY HUCK
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
