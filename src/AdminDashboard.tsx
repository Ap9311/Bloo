/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useState } from "react";
import { getServerGameData } from "../server/gameData";
import {
  getPermanentDeviceFingerprint,
  isMasterAdminDevice,
  loadOfflineSave,
  MASTER_ADMIN_DEVICE_ID,
  UNLIMITED_ADMIN_COINS,
  writeOfflineSave,
} from "./engine/offlineSave";

interface AdminUserRecord {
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
  userAgent?: string;
}

interface AdminDashboardProps {
  onBackToGame: () => void;
}

export const AdminDashboard: React.FC<AdminDashboardProps> = ({
  onBackToGame,
}) => {
  const currentDeviceId = getPermanentDeviceFingerprint();
  const isAuthorized = isMasterAdminDevice(currentDeviceId);
  const gameMeta = getServerGameData();

  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [selectedUser, setSelectedUser] = useState<AdminUserRecord | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [customCoinDelta, setCustomCoinDelta] = useState<string>("5000");
  const [exactCoins, setExactCoins] = useState<string>("");
  const [newDeviceInput, setNewDeviceInput] = useState<string>("");

  const fetchUsers = useCallback(async () => {
    if (!isAuthorized) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/admin/users", {
        headers: {
          "X-Device-Id": currentDeviceId,
        },
      });
      if (res.ok) {
        const data = await res.json();
        const list: AdminUserRecord[] = Array.isArray(data.users)
          ? data.users
          : [];
        setUsers(list);
        if (list.length > 0 && !selectedUser) {
          setSelectedUser(list[0]);
          setExactCoins(String(list[0].coins));
        } else if (selectedUser) {
          const updated = list.find(
            (u) => u.deviceId === selectedUser.deviceId
          );
          if (updated) {
            setSelectedUser(updated);
            setExactCoins(String(updated.coins));
          }
        }
        setLoading(false);
        return;
      }
    } catch {
      // Offline fallback: show local device state
    }

    const local = loadOfflineSave();
    const fallbackRecord: AdminUserRecord = {
      ...local,
      lastSeenAt: Date.now(),
    };
    setUsers([fallbackRecord]);
    setSelectedUser(fallbackRecord);
    setExactCoins(String(fallbackRecord.coins));
    setLoading(false);
  }, [currentDeviceId, isAuthorized, selectedUser]);

  useEffect(() => {
    fetchUsers();
  }, [fetchUsers]);

  const applyUpdate = async (
    targetDeviceId: string,
    payload: Record<string, unknown>,
    successLabel: string
  ) => {
    setStatusMsg("Updating " + targetDeviceId + "...");
    try {
      const res = await fetch("/api/admin/users/update", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Device-Id": currentDeviceId,
        },
        body: JSON.stringify({
          targetDeviceId,
          ...payload,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const updatedUser: AdminUserRecord = data.user;
        // If updating the admin's own device, also update local offline save
        if (targetDeviceId === currentDeviceId) {
          const local = loadOfflineSave();
          writeOfflineSave({
            ...local,
            ...updatedUser,
          });
        }
        setStatusMsg(successLabel);
        await fetchUsers();
        return;
      }
    } catch {
      // Offline fallback for local device
      if (targetDeviceId === currentDeviceId) {
        const local = loadOfflineSave();
        if (typeof payload.addCoins === "number") {
          local.coins = Math.max(0, local.coins + payload.addCoins);
        }
        if (typeof payload.coins === "number") {
          local.coins = Math.max(0, payload.coins);
        }
        writeOfflineSave(local);
        setStatusMsg(successLabel + " (Offline Local Vault)");
        await fetchUsers();
        return;
      }
    }
    setStatusMsg("Failed to update user.");
  };

  if (!isAuthorized) {
    return (
      <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black text-white font-mono p-6 select-none">
        <div className="w-full max-w-md rounded-2xl border-2 border-red-600 bg-neutral-950 p-6 text-center shadow-2xl">
          <img
            src="/huck-logo.png"
            alt="Huck"
            className="w-14 h-14 mx-auto mb-3 rounded-lg [image-rendering:pixelated]"
          />
          <h1 className="text-lg font-bold text-red-500">
            403 — RESTRICTED ADMIN VAULT
          </h1>
          <p className="mt-2 text-xs text-neutral-300 leading-relaxed">
            Access to <code className="text-amber-400">/admin</code> is
            cryptographically locked to the master device fingerprint.
          </p>
          <div className="mt-4 rounded-lg bg-black border border-neutral-800 p-3 text-[11px] text-left space-y-1">
            <div>
              <span className="text-neutral-500">YOUR DEVICE ID:</span>{" "}
              <span className="text-red-400 font-bold">{currentDeviceId}</span>
            </div>
            <div>
              <span className="text-neutral-500">STATUS:</span>{" "}
              <span className="text-red-500">UNAUTHORIZED</span>
            </div>
          </div>
          <button
            onClick={onBackToGame}
            className="mt-5 w-full rounded-lg bg-red-600 py-2.5 text-xs font-bold text-white cursor-pointer hover:bg-red-500"
          >
            RETURN TO HUCK GAME
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-neutral-950 text-white font-mono overflow-y-auto">
      {/* Top Admin Header */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-red-600 bg-black px-4 py-3">
        <div className="flex items-center gap-3">
          <img
            src="/huck-logo.png"
            alt="Huck"
            className="w-9 h-9 rounded-md [image-rendering:pixelated]"
          />
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm sm:text-base font-bold text-lime-400">
                HUCK MASTER ADMIN CONSOLE
              </h1>
              <span className="rounded bg-amber-500/20 border border-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                ∞ UNLIMITED COINS
              </span>
            </div>
            <p className="text-[10px] text-neutral-400">
              MASTER ID:{" "}
              <span className="text-amber-300 font-bold">
                {MASTER_ADMIN_DEVICE_ID}
              </span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={fetchUsers}
            className="rounded-lg border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-xs font-bold text-neutral-200 cursor-pointer hover:bg-neutral-800"
          >
            REFRESH USERS
          </button>
          <button
            onClick={onBackToGame}
            className="rounded-lg bg-lime-600 px-3.5 py-1.5 text-xs font-bold text-black cursor-pointer hover:bg-lime-500"
          >
            PLAY HUCK
          </button>
        </div>
      </header>

      {statusMsg && (
        <div className="bg-lime-950/90 border-b border-lime-500/50 px-4 py-1.5 text-xs text-lime-300 flex items-center justify-between">
          <span>{statusMsg}</span>
          <button
            onClick={() => setStatusMsg("")}
            className="text-[10px] underline cursor-pointer"
          >
            DISMISS
          </button>
        </div>
      )}

      {/* Main Content Grid */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 max-w-7xl w-full mx-auto">
        {/* Left Column: All Registered Users List */}
        <div className="lg:col-span-5 flex flex-col rounded-xl border border-neutral-800 bg-black/90 p-3">
          <div className="flex items-center justify-between border-b border-neutral-800 pb-2 mb-3">
            <h2 className="text-xs font-bold text-amber-400">
              ALL REGISTERED DEVICE IDs ({users.length})
            </h2>
            <span className="text-[10px] text-neutral-400">
              Tap user to inspect &amp; edit
            </span>
          </div>

          {/* Add or Lookup Any Device ID manually */}
          <div className="flex gap-1.5 mb-3">
            <input
              type="text"
              value={newDeviceInput}
              onChange={(e) => setNewDeviceInput(e.target.value.toUpperCase())}
              placeholder="Add/Lookup HUCK-DEV-XXXX-XXXX"
              className="flex-1 rounded bg-neutral-900 border border-neutral-700 px-2.5 py-1.5 text-[11px] text-white placeholder:text-neutral-500"
            />
            <button
              onClick={() => {
                const trimmed = newDeviceInput.trim();
                if (!trimmed) return;
                applyUpdate(
                  trimmed,
                  { addCoins: 0 },
                  "Registered device " + trimmed
                );
                setNewDeviceInput("");
              }}
              className="rounded bg-amber-600 px-2.5 py-1.5 text-[10px] font-bold text-black cursor-pointer hover:bg-amber-500"
            >
              + ADD ID
            </button>
          </div>

          {loading ? (
            <div className="py-10 text-center text-xs text-neutral-400">
              Loading device registry...
            </div>
          ) : (
            <div className="space-y-2 max-h-[60vh] overflow-y-auto pr-1">
              {users.map((u) => {
                const isSelected = selectedUser?.deviceId === u.deviceId;
                const isMaster = u.deviceId === MASTER_ADMIN_DEVICE_ID;
                const skinObj =
                  gameMeta.skins.find((s) => s.cid === u.activeSkinCid) ||
                  gameMeta.skins[0];
                return (
                  <div
                    key={u.deviceId}
                    onClick={() => {
                      setSelectedUser(u);
                      setExactCoins(String(u.coins));
                    }}
                    className={`rounded-lg border p-2.5 cursor-pointer transition ${
                      isSelected
                        ? "border-lime-400 bg-lime-950/30"
                        : "border-neutral-800 bg-neutral-900/60 hover:border-neutral-700"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-amber-300 break-all">
                        {u.deviceId}
                      </span>
                      {isMaster && (
                        <span className="shrink-0 rounded bg-red-600 px-1.5 py-0.5 text-[9px] font-bold text-white">
                          MASTER ADMIN
                        </span>
                      )}
                    </div>

                    <div className="mt-1.5 grid grid-cols-3 gap-1 text-[10px] text-neutral-300">
                      <div>
                        COINS:{" "}
                        <strong className="text-lime-400">
                          {u.coins >= UNLIMITED_ADMIN_COINS
                            ? "∞ (999M)"
                            : u.coins.toLocaleString()}
                        </strong>
                      </div>
                      <div>
                        STAGE:{" "}
                        <strong className="text-cyan-300">
                          {u.infiniteModeActive
                            ? `INF #${u.infiniteFloor}`
                            : `LVL ${u.level}/3`}
                        </strong>
                      </div>
                      <div>
                        HP:{" "}
                        <strong className="text-red-400">
                          {u.health}/{u.maxHealth}
                        </strong>
                      </div>
                    </div>

                    <div className="mt-1 flex items-center justify-between text-[10px] text-neutral-400">
                      <span>
                        BODY: <strong className="text-white">{skinObj.name}</strong> (
                        {u.unlockedSkins?.length || 1}/8 skins)
                      </span>
                      <span>KILLS: {u.totalKills || 0}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Column: Selected User Inspector & Controls */}
        <div className="lg:col-span-7 flex flex-col rounded-xl border border-neutral-800 bg-black/90 p-4">
          {selectedUser ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-800 pb-3">
                <div>
                  <span className="text-[10px] text-neutral-400">
                    EDITING USER DEVICE ID
                  </span>
                  <h3 className="text-sm sm:text-base font-bold text-amber-300 break-all">
                    {selectedUser.deviceId}
                  </h3>
                </div>
                <div className="text-right text-[10px] text-neutral-400">
                  LAST ACTIVE:{" "}
                  {selectedUser.lastSeenAt
                    ? new Date(selectedUser.lastSeenAt).toLocaleTimeString()
                    : "Now"}
                </div>
              </div>

              {/* Live Telemetry Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="rounded-lg bg-neutral-900 border border-neutral-800 p-2.5">
                  <div className="text-[10px] text-neutral-400">
                    CURRENT COINS
                  </div>
                  <div className="text-sm font-bold text-lime-400 mt-0.5">
                    {selectedUser.coins >= UNLIMITED_ADMIN_COINS
                      ? "∞ UNLIMITED"
                      : selectedUser.coins.toLocaleString()}
                  </div>
                </div>
                <div className="rounded-lg bg-neutral-900 border border-neutral-800 p-2.5">
                  <div className="text-[10px] text-neutral-400">
                    HEART ARMOR HP
                  </div>
                  <div className="text-sm font-bold text-red-400 mt-0.5">
                    ♥ {selectedUser.health} / {selectedUser.maxHealth}
                  </div>
                </div>
                <div className="rounded-lg bg-neutral-900 border border-neutral-800 p-2.5">
                  <div className="text-[10px] text-neutral-400">
                    UNLOCKED SKINS
                  </div>
                  <div className="text-sm font-bold text-purple-400 mt-0.5">
                    {selectedUser.unlockedSkins?.length || 1} / 8 Bodies
                  </div>
                </div>
                <div className="rounded-lg bg-neutral-900 border border-neutral-800 p-2.5">
                  <div className="text-[10px] text-neutral-400">
                    KILLS &amp; INF RECORD
                  </div>
                  <div className="text-sm font-bold text-cyan-300 mt-0.5">
                    {selectedUser.totalKills} Kills | #{selectedUser.highestInfiniteFloor}
                  </div>
                </div>
              </div>

              {/* Section 1: Coin Controls */}
              <div className="rounded-xl border border-neutral-800 bg-neutral-950 p-3 space-y-3">
                <h4 className="text-xs font-bold text-lime-400">
                  1. INCREASE OR SET USER COINS
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {[500, 2000, 5000, 50000].map((amt) => (
                    <button
                      key={amt}
                      onClick={() =>
                        applyUpdate(
                          selectedUser.deviceId,
                          { addCoins: amt },
                          `Added +${amt.toLocaleString()} coins to ${selectedUser.deviceId}`
                        )
                      }
                      className="rounded-lg bg-lime-700/80 border border-lime-500 py-2 text-xs font-bold text-white cursor-pointer hover:bg-lime-600"
                    >
                      +{amt.toLocaleString()} COINS
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      value={customCoinDelta}
                      onChange={(e) => setCustomCoinDelta(e.target.value)}
                      placeholder="Custom +Coins"
                      className="w-full rounded bg-neutral-900 border border-neutral-700 px-2.5 py-1.5 text-xs text-white"
                    />
                    <button
                      onClick={() =>
                        applyUpdate(
                          selectedUser.deviceId,
                          { addCoins: Number(customCoinDelta || 0) },
                          `Added +${customCoinDelta} coins`
                        )
                      }
                      className="shrink-0 rounded bg-lime-500 px-3 py-1.5 text-xs font-bold text-black cursor-pointer"
                    >
                      + ADD
                    </button>
                  </div>

                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      value={exactCoins}
                      onChange={(e) => setExactCoins(e.target.value)}
                      placeholder="Set exact coins"
                      className="w-full rounded bg-neutral-900 border border-neutral-700 px-2.5 py-1.5 text-xs text-white"
                    />
                    <button
                      onClick={() =>
                        applyUpdate(
                          selectedUser.deviceId,
                          { coins: Number(exactCoins || 0) },
                          `Set coins to ${exactCoins}`
                        )
                      }
                      className="shrink-0 rounded bg-amber-500 px-3 py-1.5 text-xs font-bold text-black cursor-pointer"
                    >
                      SET EXACT
                    </button>
                  </div>
                </div>

                <button
                  onClick={() =>
                    applyUpdate(
                      selectedUser.deviceId,
                      { coins: UNLIMITED_ADMIN_COINS },
                      `Granted UNLIMITED COINS (999,999,999) to ${selectedUser.deviceId}`
                    )
                  }
                  className="w-full rounded-lg bg-gradient-to-r from-amber-500 to-yellow-400 py-2 text-xs font-bold text-black cursor-pointer"
                >
                  ★ GRANT UNLIMITED COINS (999,999,999)
                </button>
              </div>

              {/* Section 2: Hero Body Skins & 100-Hit Heart Armor Controls */}
              <div className="rounded-xl border border-neutral-800 bg-neutral-950 p-3 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold text-purple-400">
                    2. HERO BODY SKIN, HEART ARMOR &amp; KILLING POWER
                  </h4>
                  <button
                    onClick={() =>
                      applyUpdate(
                        selectedUser.deviceId,
                        {
                          unlockAllSkins: true,
                          activeSkinCid: 0,
                          health: 100,
                          maxHealth: 100,
                          mana: 32,
                          maxMana: 32,
                        },
                        `Unlocked all 8 Bulky Skins + Equipped 100-HP ULTRA TITAN HUCK`
                      )
                    }
                    className="rounded bg-purple-600 px-2.5 py-1 text-[10px] font-bold text-white cursor-pointer hover:bg-purple-500"
                  >
                    UNLOCK ALL 8 SKINS + 100 HP
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {gameMeta.skins.map((sk) => {
                    const isActive = selectedUser.activeSkinCid === sk.cid;
                    const isOwned = selectedUser.unlockedSkins?.includes(
                      sk.cid
                    );
                    return (
                      <button
                        key={sk.cid}
                        onClick={() =>
                          applyUpdate(
                            selectedUser.deviceId,
                            {
                              activeSkinCid: sk.cid,
                              health: sk.maxHp,
                              maxHealth: sk.maxHp,
                              mana: sk.maxMp,
                              maxMana: sk.maxMp,
                            },
                            `Equipped ${sk.name} (${sk.maxHp} HP) for user`
                          )
                        }
                        className={`rounded-lg border p-2 text-left cursor-pointer ${
                          isActive
                            ? "border-amber-400 bg-amber-950/40"
                            : isOwned
                              ? "border-neutral-700 bg-neutral-900"
                              : "border-neutral-800 bg-neutral-950 opacity-75"
                        }`}
                      >
                        <div className="text-[10px] font-bold text-white truncate">
                          {sk.name}
                        </div>
                        <div className="text-[9px] text-amber-300">
                          ♥ {sk.maxHp} HP | ⚔ {sk.killPower}x
                        </div>
                        <div className="text-[9px] text-neutral-400">
                          {Math.round(sk.bodyScale * 100)}% Bulk
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Section 3: Campaign Level & Infinite Map Controls */}
              <div className="rounded-xl border border-neutral-800 bg-neutral-950 p-3 space-y-2.5">
                <h4 className="text-xs font-bold text-cyan-400">
                  3. STAGES, LEVELS &amp; INFINITE MAP ACCESS
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {[1, 2, 3].map((lvl) => (
                    <button
                      key={lvl}
                      onClick={() =>
                        applyUpdate(
                          selectedUser.deviceId,
                          { level: lvl, unlockAllLevels: true },
                          `Set user stage to Campaign Level ${lvl}`
                        )
                      }
                      className={`rounded-lg border py-2 text-xs font-bold cursor-pointer ${
                        selectedUser.level === lvl &&
                        !selectedUser.infiniteModeActive
                          ? "border-cyan-400 bg-cyan-950/50 text-cyan-300"
                          : "border-neutral-700 bg-neutral-900 text-neutral-200"
                      }`}
                    >
                      SET LEVEL {lvl}
                    </button>
                  ))}

                  <button
                    onClick={() =>
                      applyUpdate(
                        selectedUser.deviceId,
                        {
                          infiniteUnlocked: true,
                          unlockAllLevels: true,
                        },
                        `Unlocked 5000-Coin Infinite Dungeon Map for user`
                      )
                    }
                    className={`rounded-lg border py-2 text-xs font-bold cursor-pointer ${
                      selectedUser.infiniteUnlocked
                        ? "border-lime-400 bg-lime-950/40 text-lime-300"
                        : "border-purple-500 bg-purple-950/40 text-purple-300"
                    }`}
                  >
                    {selectedUser.infiniteUnlocked
                      ? "✓ INFINITE UNLOCKED"
                      : "UNLOCK INFINITE MAP"}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="py-12 text-center text-xs text-neutral-500">
              Select a user device ID on the left to inspect and modify their
              data.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
