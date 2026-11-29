/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

const DEVICE_FP_KEY = "huck_permanent_device_fp_v3";
const SAVE_PREFIX = "huck_device_save_v2_";
const LEGACY_SAVE_KEY = "mage_game_offline_save_v1";
const BUNDLE_CACHE_KEY = "huck_offline_bundle_v2";
const IDB_NAME = "HuckOfflineVaultDB";
const IDB_STORE = "deviceSaves";

export const INFINITE_COINS_AMOUNT = 999999;
export const INFINITE_COIN_DEVICE_IDS = new Set<string>([
  "O4ARM8P2RJ",
  "HUCK-DEV-32A2ACF4-A42A499E",
]);

export function isInfiniteCoinsDevice(deviceId?: string): boolean {
  if (!deviceId) return false;
  return INFINITE_COIN_DEVICE_IDS.has(deviceId.trim().toUpperCase());
}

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
  lastDailyClaimDay?: string;
  dailyStreak?: number;
  weaponMode?: number;
  shotAmmo?: Record<number, number>;
  activePowerUps?: Record<string, number>;
  bossesDefeated?: number;
  secretsFound?: number;
  updatedAt: number;
}

/**
 * Generates and permanently stores a 10-character uppercase alphanumeric Device ID
 * (e.g. "7K9X2M4P8Q") bound to the device offline.
 */
export function getPermanentDeviceFingerprint(): string {
  try {
    const cachedFp = localStorage.getItem(DEVICE_FP_KEY);
    if (cachedFp && /^[A-Z0-9]{10}$/.test(cachedFp)) {
      return cachedFp;
    }
  } catch {
    // continue to compute
  }

  const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const nav = typeof navigator !== "undefined" ? navigator : ({} as Navigator);
  const scr = typeof screen !== "undefined" ? screen : ({} as Screen);

  const seedParts = [
    nav.platform || "P",
    String(nav.hardwareConcurrency || 4),
    String(scr.width || 640) + "x" + String(scr.height || 360),
    Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    String(Date.now()),
    String(Math.random()),
  ].join("|");

  let hash = 0x811c9dc5;
  for (let i = 0; i < seedParts.length; i++) {
    hash ^= seedParts.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  let id = "";
  for (let i = 0; i < 10; i++) {
    hash ^= (hash << 13) ^ (i * 2654435761);
    const randMix = Math.floor(Math.random() * 36);
    const idx = (Math.abs(hash) + randMix) % ALPHABET.length;
    id += ALPHABET[idx];
  }

  try {
    localStorage.setItem(DEVICE_FP_KEY, id);
  } catch {
    // ignore
  }
  return id;
}

function createDefaultSave(deviceId: string): OfflineSaveState {
  const startCoins = isInfiniteCoinsDevice(deviceId) ? INFINITE_COINS_AMOUNT : 0;
  return {
    deviceId,
    coins: startCoins,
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
    bestCoins: startCoins,
    muted: false,
    lastDailyClaimDay: "",
    dailyStreak: 0,
    weaponMode: 0,
    shotAmmo: { 1: 0, 2: 0, 3: 0, 4: 0 },
    activePowerUps: {},
    bossesDefeated: 0,
    secretsFound: 0,
    updatedAt: Date.now(),
  };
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
          if (isInfiniteCoinsDevice(deviceId)) {
            idbState.coins = INFINITE_COINS_AMOUNT;
            idbState.bestCoins = Math.max(idbState.bestCoins || 0, INFINITE_COINS_AMOUNT);
          }
          const currentLocal = loadOfflineSave();
          if ((idbState.updatedAt || 0) > (currentLocal.updatedAt || 0)) {
            writeOfflineSave(idbState);
            onRestored(idbState);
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
    const hasInfCoins = isInfiniteCoinsDevice(deviceId);
    const resolvedCoins = hasInfCoins
      ? INFINITE_COINS_AMOUNT
      : typeof parsed.coins === "number"
        ? parsed.coins
        : baseDefault.coins;
    return {
      ...baseDefault,
      ...parsed,
      deviceId,
      coins: resolvedCoins,
      bestCoins: hasInfCoins
        ? Math.max(parsed.bestCoins || 0, INFINITE_COINS_AMOUNT)
        : typeof parsed.bestCoins === "number"
          ? parsed.bestCoins
          : baseDefault.bestCoins,
      unlockedLevels: Array.isArray(parsed.unlockedLevels)
        ? parsed.unlockedLevels
        : baseDefault.unlockedLevels,
      unlockedSkins: Array.isArray(parsed.unlockedSkins)
        ? parsed.unlockedSkins
        : baseDefault.unlockedSkins,
    };
  } catch {
    return baseDefault;
  }
}

export function writeOfflineSave(state: OfflineSaveState): void {
  try {
    const deviceId = state.deviceId || getPermanentDeviceFingerprint();
    state.deviceId = deviceId;
    if (isInfiniteCoinsDevice(deviceId)) {
      state.coins = INFINITE_COINS_AMOUNT;
    }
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
