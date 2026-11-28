/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export const MASTER_ADMIN_DEVICE_ID = "HUCK-DEV-32A2ACF4-A42A499E";
export const UNLIMITED_ADMIN_COINS = 999999999;

const DEVICE_FP_KEY = "huck_permanent_device_fp_v1";
const SAVE_PREFIX = "huck_device_save_v2_";
const LEGACY_SAVE_KEY = "mage_game_offline_save_v1";
const BUNDLE_CACHE_KEY = "huck_offline_bundle_v2";
const IDB_NAME = "HuckOfflineVaultDB";
const IDB_STORE = "deviceSaves";

export interface OfflineSaveState {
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
  customControls?: Record<string, { xRatio: number; yRatio: number }>;
  updatedAt: number;
  adminOverrideAt?: number;
}

export function isMasterAdminDevice(deviceId?: string): boolean {
  const id = deviceId || getPermanentDeviceFingerprint();
  return id === MASTER_ADMIN_DEVICE_ID;
}

/**
 * Computes a permanent, IP-independent hardware & canvas device fingerprint
 * so the device's save profile remains permanently bound to the physical device
 * even offline or across IP changes.
 */
export function getPermanentDeviceFingerprint(): string {
  try {
    const cachedFp = localStorage.getItem(DEVICE_FP_KEY);
    if (cachedFp && cachedFp.startsWith("HUCK-DEV-")) {
      return cachedFp;
    }
  } catch {
    // continue to compute
  }

  const nav = typeof navigator !== "undefined" ? navigator : ({} as Navigator);
  const scr = typeof screen !== "undefined" ? screen : ({} as Screen);

  const components: string[] = [
    nav.platform || "plat",
    String(nav.hardwareConcurrency || 4),
    String((nav as unknown as { deviceMemory?: number }).deviceMemory || 4),
    String(nav.maxTouchPoints || 0),
    String(scr.colorDepth || 24),
    String(Math.max(scr.width || 0, scr.height || 0)) +
      "x" +
      String(Math.min(scr.width || 0, scr.height || 0)),
    Intl.DateTimeFormat().resolvedOptions().timeZone || "tz",
  ];

  try {
    const canvas = document.createElement("canvas");
    canvas.width = 120;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.textBaseline = "top";
      ctx.font = "14px monospace";
      ctx.fillStyle = "#f04";
      ctx.fillRect(4, 4, 52, 20);
      ctx.fillStyle = "#0f8";
      ctx.fillText("HUCK-HW-FP", 8, 8);
      components.push(canvas.toDataURL().slice(-64));
    }
  } catch {
    components.push("no-canvas-fp");
  }

  const raw = components.join("|");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c;
    h2 = Math.imul(h2, 0x811c9dc5);
  }

  const hex1 = (h1 >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const fingerprint = `HUCK-DEV-${hex1}-${hex2}`;

  try {
    localStorage.setItem(DEVICE_FP_KEY, fingerprint);
  } catch {
    // ignore
  }
  return fingerprint;
}

function enforceAdminPrivileges(state: OfflineSaveState): OfflineSaveState {
  if (state.deviceId === MASTER_ADMIN_DEVICE_ID) {
    state.coins = UNLIMITED_ADMIN_COINS;
    state.bestCoins = UNLIMITED_ADMIN_COINS;
    state.unlockedSkins = [2, 1, 7, 5, 4, 3, 6, 0];
    state.unlockedLevels = [1, 2, 3];
    state.infiniteUnlocked = true;
  }
  return state;
}

function createDefaultSave(deviceId: string): OfflineSaveState {
  const isAdmin = deviceId === MASTER_ADMIN_DEVICE_ID;
  return enforceAdminPrivileges({
    deviceId,
    coins: isAdmin ? UNLIMITED_ADMIN_COINS : 0,
    health: 8,
    maxHealth: 8,
    mana: 8,
    maxMana: 8,
    level: 1,
    unlockedLevels: isAdmin ? [1, 2, 3] : [1],
    unlockedSkins: isAdmin ? [2, 1, 7, 5, 4, 3, 6, 0] : [2],
    activeSkinCid: 2,
    infiniteUnlocked: isAdmin,
    infiniteModeActive: false,
    infiniteFloor: 1,
    highestInfiniteFloor: 0,
    totalKills: 0,
    bestCoins: isAdmin ? UNLIMITED_ADMIN_COINS : 0,
    muted: false,
    updatedAt: Date.now(),
  });
}

function mirrorToIndexedDB(deviceId: string, state: OfflineSaveState): void {
  try {
    if (typeof indexedDB === "undefined") return;
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "deviceId" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({ ...state, deviceId });
    };
  } catch {
    // ignore IndexedDB errors
  }
}

export function hydrateFromIndexedDB(
  onRestored: (restoredState: OfflineSaveState) => void
): void {
  try {
    if (typeof indexedDB === "undefined") return;
    const deviceId = getPermanentDeviceFingerprint();
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "deviceId" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(IDB_STORE, "readonly");
      const getReq = tx.objectStore(IDB_STORE).get(deviceId);
      getReq.onsuccess = () => {
        const idbState = getReq.result as OfflineSaveState | undefined;
        if (idbState) {
          const currentLocal = loadOfflineSave();
          if ((idbState.updatedAt || 0) > (currentLocal.updatedAt || 0)) {
            const enforced = enforceAdminPrivileges(idbState);
            writeOfflineSave(enforced);
            onRestored(enforced);
          }
        }
      };
    };
  } catch {
    // ignore
  }
}

export function loadOfflineSave(): OfflineSaveState {
  const deviceId = getPermanentDeviceFingerprint();
  const baseDefault = createDefaultSave(deviceId);
  try {
    const raw =
      localStorage.getItem(SAVE_PREFIX + deviceId) ||
      localStorage.getItem(LEGACY_SAVE_KEY);
    if (!raw) return baseDefault;
    const parsed = JSON.parse(raw);
    return enforceAdminPrivileges({
      ...baseDefault,
      ...parsed,
      deviceId,
      unlockedLevels: Array.isArray(parsed.unlockedLevels)
        ? parsed.unlockedLevels
        : baseDefault.unlockedLevels,
      unlockedSkins: Array.isArray(parsed.unlockedSkins)
        ? parsed.unlockedSkins
        : baseDefault.unlockedSkins,
    });
  } catch {
    return baseDefault;
  }
}

export function writeOfflineSave(state: OfflineSaveState): void {
  try {
    const deviceId = state.deviceId || getPermanentDeviceFingerprint();
    state.deviceId = deviceId;
    enforceAdminPrivileges(state);
    state.updatedAt = Date.now();
    if (state.coins > state.bestCoins) {
      state.bestCoins = state.coins;
    }
    if (
      state.infiniteModeActive &&
      state.infiniteFloor > state.highestInfiniteFloor
    ) {
      state.highestInfiniteFloor = state.infiniteFloor;
    }
    const serialized = JSON.stringify(state);
    localStorage.setItem(SAVE_PREFIX + deviceId, serialized);
    localStorage.setItem(LEGACY_SAVE_KEY, serialized);
    mirrorToIndexedDB(deviceId, state);
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Background sync with server so all users show up in the /admin panel
 * and any coin/data boosts made by the admin are applied to the user's device.
 */
export async function syncDeviceWithServer(
  state: OfflineSaveState,
  onAdminOverride?: (serverRecord: OfflineSaveState) => void
): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  try {
    const res = await fetch("/api/user/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(state),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.record && data.overriddenByAdmin) {
      const updated = enforceAdminPrivileges({
        ...state,
        ...data.record,
      });
      writeOfflineSave(updated);
      if (onAdminOverride) {
        onAdminOverride(updated);
      }
    }
  } catch {
    // Offline — ignore
  }
}

export function cacheOfflineBundle(encodedPayload: string): void {
  try {
    localStorage.setItem(BUNDLE_CACHE_KEY, encodedPayload);
  } catch {
    // Ignore storage errors
  }
}

export function getCachedOfflineBundle(): string | null {
  try {
    return localStorage.getItem(BUNDLE_CACHE_KEY);
  } catch {
    return null;
  }
}
