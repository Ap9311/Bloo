/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

const SAVE_KEY = "mage_game_offline_save_v1";
const BUNDLE_CACHE_KEY = "mage_game_offline_bundle_v1";

export interface OfflineSaveState {
  coins: number;
  health: number;
  mana: number;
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
}

const DEFAULT_SAVE: OfflineSaveState = {
  coins: 0,
  health: 8,
  mana: 8,
  level: 1,
  unlockedLevels: [1],
  unlockedSkins: [2], // cid = 2 (Crimson Mage starter)
  activeSkinCid: 2,
  infiniteUnlocked: false,
  infiniteModeActive: false,
  infiniteFloor: 1,
  highestInfiniteFloor: 0,
  totalKills: 0,
  bestCoins: 0,
  muted: false,
};

export function loadOfflineSave(): OfflineSaveState {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return { ...DEFAULT_SAVE };
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_SAVE,
      ...parsed,
      unlockedLevels: Array.isArray(parsed.unlockedLevels)
        ? parsed.unlockedLevels
        : [1],
      unlockedSkins: Array.isArray(parsed.unlockedSkins)
        ? parsed.unlockedSkins
        : [2],
    };
  } catch {
    return { ...DEFAULT_SAVE };
  }
}

export function writeOfflineSave(state: OfflineSaveState): void {
  try {
    if (state.coins > state.bestCoins) {
      state.bestCoins = state.coins;
    }
    if (
      state.infiniteModeActive &&
      state.infiniteFloor > state.highestInfiniteFloor
    ) {
      state.highestInfiniteFloor = state.infiniteFloor;
    }
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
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
