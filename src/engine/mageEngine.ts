/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GameDataBundle,
  LevelDefinition,
  SkinDefinition,
} from "../../server/gameData";
import {
  CHUNK_SIZE,
  generateInfiniteChunk,
  type InfiniteChunkData,
} from "./infiniteMap";
import {
  getPermanentDeviceFingerprint,
  hydrateFromIndexedDB,
  loadOfflineSave,
  type OfflineSaveState,
  writeOfflineSave,
} from "./offlineSave";
import { RetroSoundEngine } from "./retroAudio";

function getMageCycles(skinCid: number) {
  const add = skinCid * 16;
  return {
    idle: [1 + add, 2 + add, -2 - add, -1 - add, -2 - add, 2 + add],
    walk: [10 + add, 3 + add, 4 + add, 5 + add],
    jump: [6 + add],
    fall: [7 + add],
    wall: [-8 - add],
    fast_fall: [9 + add],
    shoot: [11 + add],
  };
}

/**
 * Bootstraps "Huck" inside the given stage and canvas elements.
 */
export function startMageGame(
  stage: HTMLDivElement,
  c: HTMLCanvasElement,
  serverData: GameDataBundle,
  onTriggerInstall?: () => void
): () => void {
  const ctx = c.getContext("2d")!;

  const deviceFingerprint = getPermanentDeviceFingerprint();
  const saveState: OfflineSaveState = loadOfflineSave();
  saveState.deviceId = deviceFingerprint;
  const sound = new RetroSoundEngine(saveState.muted);

  let GAME_SCALE = 1;
  let GAME_OFFSET_X = 0;
  let GAME_OFFSET_Y = 0;
  let VIRTUAL_W = 640;
  let VIRTUAL_H = 360;
  let W = 640;
  let H = 360;
  let destroyed = false;
  let rafId = 0;

  const compute_viewport = function () {
    const vw = window.innerWidth || document.documentElement.clientWidth || 640;
    const vh = window.innerHeight || document.documentElement.clientHeight || 360;
    const isPortrait = vh > vw;

    VIRTUAL_W = isPortrait ? 360 : 640;
    VIRTUAL_H = isPortrait ? 640 : 360;

    const scaleX = vw / VIRTUAL_W;
    const scaleY = vh / VIRTUAL_H;
    GAME_SCALE = Math.min(scaleX, scaleY);

    GAME_OFFSET_X = (vw - VIRTUAL_W * GAME_SCALE) / 2;
    GAME_OFFSET_Y = (vh - VIRTUAL_H * GAME_SCALE) / 2;

    stage.style.width = VIRTUAL_W + "px";
    stage.style.height = VIRTUAL_H + "px";
    stage.style.transform =
      "translate3d(" +
      GAME_OFFSET_X +
      "px, " +
      GAME_OFFSET_Y +
      "px, 0) scale(" +
      GAME_SCALE +
      ")";

    W = VIRTUAL_W;
    H = VIRTUAL_H;
  };

  const to_virtual_coords = function (clientX: number, clientY: number) {
    return {
      x: (clientX - GAME_OFFSET_X) / GAME_SCALE,
      y: (clientY - GAME_OFFSET_Y) / GAME_SCALE,
    };
  };

  compute_viewport();

  /* <Animation template> */

  let main_loop: any;

  const init_canvas = function () {
    compute_viewport();
    c.width = W;
    c.height = H;
    c.style.width = W + "px";
    c.style.height = H + "px";
  };

  const pull_loop = function () {
    if (destroyed) return;
    main_loop.update();
    rafId = requestAnimationFrame(pull_loop);
  };

  const main = function () {
    update();
    clear();
    draw();
  };

  const clear = function () {
    ctx.clearRect(0, 0, c.width, c.height);
  };

  /* </Animation template> */

  /* <Game loop> */

  const link = serverData.link;
  const prices = serverData.prices;
  const skins: SkinDefinition[] = serverData.skins;
  const minimap_colors: Record<string | number, string> =
    serverData.minimapColors;

  const getActiveSkin = (): SkinDefinition => {
    return (
      skins.find((s) => s.cid === saveState.activeSkinCid) || skins[0]
    );
  };

  let currentSkin: SkinDefinition = getActiveSkin();
  let max_health = currentSkin.maxHp;
  let max_mana = currentSkin.maxMp;

  let map: any, mage: any;
  let coins: any[] = [],
    coin_ref: any;
  let enemies: any[] = [];
  let powerups: any[] = [];
  let activePowerUp: {
    type: "magnet" | "rapid" | "shield";
    expiresAt: number;
  } | null = null;

  const isPowerUpActive = (type: "magnet" | "rapid" | "shield"): boolean => {
    if (!activePowerUp) return false;
    if (Date.now() > activePowerUp.expiresAt) {
      activePowerUp = null;
      return false;
    }
    return activePowerUp.type === type;
  };

  const WEAPON_NAMES = ["SINGLE", "DOUBLE", "PLASMA", "NOVA"];

  const getMaxUnlockedWeaponMode = (): number => {
    let maxTier = 0;
    for (const cid of saveState.unlockedSkins) {
      const sk = skins.find((s) => s.cid === cid);
      if (sk && sk.tier > maxTier) maxTier = sk.tier;
    }
    if (maxTier >= 5) return 3; // NOVA (triple fireball)
    if (maxTier >= 3) return 2; // PLASMA (piercing blast)
    if (maxTier >= 1) return 1; // DOUBLE (twin fireball)
    return 0; // SINGLE
  };

  const getActiveWeaponMode = (): number => {
    const maxUnlocked = getMaxUnlockedWeaponMode();
    if (saveState.weaponMode === undefined) {
      saveState.weaponMode = maxUnlocked;
    }
    return Math.min(saveState.weaponMode, maxUnlocked);
  };

  const getTodayDateKey = (): string => {
    const d = new Date();
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  };

  let mana =
    saveState.mana > 0 ? Math.min(saveState.mana, max_mana) : max_mana;
  let health =
    saveState.health > 0 ? Math.min(saveState.health, max_health) : max_health;
  let coin_counter = saveState.coins;
  let level = saveState.level || 1;
  const use_joystick = true;
  let paused = false;
  let minimap: any, joystick: any;

  const data = {
    tiles: serverData.tiles,
    mage: getMageCycles(currentSkin.cid),
    coin: serverData.coin,
    bullet: serverData.bullet,
    questionmark: serverData.questionmark,
    enemy: serverData.enemy,
    mana: serverData.mana,
    health: serverData.health,
    levels: serverData.levels.map((lvl: LevelDefinition, idx: number) => ({
      ...lvl,
      unlocked:
        idx === 0 || saveState.unlockedLevels.includes(idx + 1) || lvl.unlocked,
      map: [...lvl.map],
    })),
  };

  const persistProgress = () => {
    saveState.deviceId = deviceFingerprint;
    saveState.coins = coin_counter;
    saveState.health = Math.max(0, health);
    saveState.maxHealth = max_health;
    saveState.mana = Math.max(0, mana);
    saveState.maxMana = max_mana;
    saveState.level = level;
    writeOfflineSave(saveState);
  };

  // Start retro chiptune BGM on first user interaction
  const unlockAudioOnce = () => {
    if (!sound.isMuted()) {
      sound.startBgm();
    }
  };
  window.addEventListener("pointerdown", unlockAudioOnce, { once: true });
  window.addEventListener("keydown", unlockAudioOnce, { once: true });

  /* <DOM Element class> */

  class Element {
    div: HTMLDivElement;
    children: Element[];
    value?: any;
    tabs?: Element[];
    timeout?: any;
    makeToast!: (text: string, duration?: number) => void;

    constructor(design: Record<string, any>, text?: string | number) {
      this.div = document.createElement("div");
      this.apply_design(design);
      this.children = [];
      if (text !== undefined) this.text = text;
    }

    get text(): any {
      return this.div.innerHTML;
    }

    set text(value: any) {
      this.div.innerHTML = String(value);
    }

    appendChild(element: Element) {
      this.div.appendChild(element.div);
      this.children.push(element);
    }

    show() {
      if (!this.on_screen()) {
        stage.appendChild(this.div);
      }
      this.div.style.opacity = "1";
    }

    hide() {
      this.div.style.opacity = "0";
      this.div.style.transition = "";
    }

    remove() {
      if (this.div.parentNode) {
        this.div.parentNode.removeChild(this.div);
      }
    }

    on_screen(node?: Node | null): boolean {
      const target = node || this.div;
      if (target.parentNode) {
        const a =
          target.parentNode === stage || target.parentNode === document.body;
        return a || this.on_screen(target.parentNode);
      }
      return false;
    }

    apply_design(design: Record<string, any>) {
      for (const i in design) {
        (this.div.style as any)[i] = design[i];
      }
    }

    fade_in(a?: number) {
      const dur = a || 1;
      const div = this.div;
      this.apply_design({ opacity: 0, transition: dur + "s" });
      this.show();
      setTimeout(function () {
        div.style.opacity = "1";
      });
    }

    fade_out(a?: number) {
      const dur = a || 1;
      const div = this.div;
      const elem = this;
      this.apply_design({ opacity: 1, transition: dur + "s" });
      setTimeout(function () {
        div.style.opacity = "0";
      });
      setTimeout(function () {
        elem.hide();
      }, dur * 1000);
    }

    add_event_listener(event: string, listener: (e: any) => void) {
      this.div.addEventListener(event, function (e) {
        listener(e);
      });
    }
  }

  /* </DOM Element class> */

  /* <Toast messages> */

  const toast = new Element({
    background: "grey",
    color: "#fff",
    left: "50%",
    bottom: "10%",
    position: "absolute",
    transform: "translate(-50%, 0)",
    padding: "5px 10px 5px 10px",
    borderRadius: "5px",
    zIndex: "100",
    fontFamily: "monospace",
    fontSize: "12px",
    whiteSpace: "nowrap",
  });

  toast.apply_design({
    top: "10%",
    bottom: "",
  });

  toast.makeToast = (text: string, duration?: number) => {
    const dur = duration || text.length * 50;
    toast.text = text;
    toast.show();
    clearTimeout(toast.timeout);
    toast.timeout = setTimeout(() => {
      toast.fade_out();
    }, dur);
  };

  /* </Toast messages> */

  /* <Coin display (Retro centered text strictly inside coin shape)> */

  const getCoinFontSize = (val: number) => {
    const s = String(val);
    if (s.length >= 5) return "7px";
    if (s.length === 4) return "8px";
    if (s.length === 3) return "10px";
    return "11px";
  };

  const create_coin_counter = function () {
    const div = new Element({
      background: "url(" + link + ")",
      backgroundPosition: "0 -256px",
      backgroundSize: "512px 512px",
      width: "32px",
      height: "32px",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      paddingTop: "4px",
      boxSizing: "border-box",
      overflow: "hidden",
      textAlign: "center",
      color: "#000",
      fontFamily: "monospace",
      fontWeight: "bold",
      position: "absolute",
      top: "0",
      right: "0",
      cursor: "pointer",
      fontSize: getCoinFontSize(coin_counter),
    });
    div.text = coin_counter;
    div.show();

    div.add_event_listener("click", function () {
      refreshShopUI();
      shop_container.fade_in(0.25);
      shop_container.appendChild(shop_exit);
      shop_exit.show();
      pause();
    });

    return div;
  };

  const updateCoinDisplay = () => {
    if (!coin_ref) return;
    coin_ref.text = coin_counter;
    coin_ref.div.style.fontSize = getCoinFontSize(coin_counter);
    persistProgress();
  };

  /* </Coin display> */

  /* <Info & Huck Retro Stats / Device Fingerprint / Offline Menu display> */

  const info_panel = new Element({
    width: "260px",
    height: "272px",
    background: "rgba(255,255,255,0.88)",
    borderRadius: "15px",
    position: "absolute",
    left: "50%",
    top: "50%",
    transform: "translate(-50%, -50%)",
    zIndex: "70",
    padding: "12px",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "10px",
    border: "2px solid #000",
  });

  const info_exit = new Element({
    width: "26px",
    height: "26px",
    position: "absolute",
    right: "8px",
    top: "8px",
    background: "red",
    color: "#fff",
    borderRadius: "5px",
    cursor: "pointer",
  });
  info_exit.text =
    "<svg width='26px' height='26px'><path d='M6 6 l14 14 M20 6 L6 20' stroke='white' stroke-width='4'></path></svg>";

  info_exit.add_event_listener("click", function () {
    info_panel.remove();
    resume();
  });

  const info_content = new Element({
    width: "234px",
    height: "248px",
    position: "absolute",
    left: "12px",
    top: "10px",
  });
  info_panel.appendChild(info_content);
  info_panel.appendChild(info_exit);

  const renderInfoPanel = () => {
    const activeSkin = getActiveSkin();
    const modeLabel = saveState.infiniteModeActive
      ? "INFINITE WORLD (ENDLESS)"
      : "CAMPAIGN LEVEL " + level + "/" + data.levels.length;

    info_content.div.innerHTML = "";

    const headerRow = document.createElement("div");
    headerRow.style.display = "flex";
    headerRow.style.alignItems = "center";
    headerRow.style.gap = "6px";
    headerRow.style.marginBottom = "5px";

    const logoImg = document.createElement("img");
    logoImg.src = serverData.logoUrl || "/huck-logo.png";
    logoImg.style.width = "24px";
    logoImg.style.height = "24px";
    logoImg.style.borderRadius = "4px";
    logoImg.style.imageRendering = "pixelated";
    headerRow.appendChild(logoImg);

    const title = document.createElement("div");
    title.style.fontWeight = "bold";
    title.style.fontSize = "12px";
    title.textContent = "HUCK - OFFLINE VAULT";
    headerRow.appendChild(title);
    info_content.div.appendChild(headerRow);

    const dmgDesc =
      activeSkin.tier === 0 ? "2 HITS = 1 KILL" : "1 HIT = 1 KILL";
    const wpnName = WEAPON_NAMES[getActiveWeaponMode()] || "SINGLE";

    const statsBox = document.createElement("div");
    statsBox.style.background = "rgba(0,0,0,0.85)";
    statsBox.style.color = "#0f0";
    statsBox.style.padding = "6px";
    statsBox.style.borderRadius = "6px";
    statsBox.style.lineHeight = "13px";
    statsBox.style.marginBottom = "6px";
    statsBox.innerHTML =
      "DEVICE ID: <span style='color:#ff0'>" +
      deviceFingerprint +
      "</span>" +
      "<br/>STAGE: " +
      modeLabel +
      "<br/>HERO: " +
      activeSkin.name +
      " | SHOT: " +
      wpnName +
      "<br/>HEART: " +
      health +
      "/" +
      max_health +
      " HP | PWR: " +
      dmgDesc +
      "<br/>KILLS: " +
      saveState.totalKills +
      " | BOSSES: " +
      (saveState.bossesDefeated || 0) +
      " | BEST: " +
      saveState.bestCoins;
    info_content.div.appendChild(statsBox);

    const btnGrid = document.createElement("div");
    btnGrid.style.display = "grid";
    btnGrid.style.gridTemplateColumns = "1fr 1fr";
    btnGrid.style.gap = "5px";

    const makeRetroBtn = (label: string, bg: string, onClick: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.style.background = bg;
      b.style.color = "#fff";
      b.style.border = "1px solid #000";
      b.style.borderRadius = "5px";
      b.style.padding = "5px 4px";
      b.style.fontFamily = "monospace";
      b.style.fontSize = "9px";
      b.style.fontWeight = "bold";
      b.style.cursor = "pointer";
      b.addEventListener("click", onClick);
      return b;
    };

    btnGrid.appendChild(
      makeRetroBtn(
        sound.isMuted() ? "SOUND: OFF" : "SOUND: ON",
        sound.isMuted() ? "#555" : "#070",
        () => {
          const muted = sound.toggleMute();
          saveState.muted = muted;
          persistProgress();
          renderInfoPanel();
        }
      )
    );

    btnGrid.appendChild(
      makeRetroBtn("RESTART STAGE", "#a50", () => {
        info_panel.remove();
        resume();
        if (saveState.infiniteModeActive) {
          load_infinite_world();
        } else {
          load_level(level);
        }
      })
    );

    const todayKey = getTodayDateKey();
    const dailyReady = saveState.lastDailyClaimDay !== todayKey;
    const streakNum = saveState.dailyStreak || 0;
    btnGrid.appendChild(
      makeRetroBtn(
        dailyReady ? "DAILY CHEST!" : "STREAK: " + streakNum + " DAY",
        dailyReady ? "#b8860b" : "#444",
        () => {
          const nowKey = getTodayDateKey();
          if (saveState.lastDailyClaimDay === nowKey) {
            toast.makeToast(
              "Daily Chest already claimed today! (Streak: " +
                (saveState.dailyStreak || 1) +
                "d)",
              1800
            );
            return;
          }
          const nextStreak = (saveState.dailyStreak || 0) + 1;
          const rewardCoins = Math.min(500, nextStreak * 50);
          saveState.lastDailyClaimDay = nowKey;
          saveState.dailyStreak = nextStreak;
          coin_counter += rewardCoins;
          sound.playBuy();
          updateCoinDisplay();
          renderInfoPanel();
          toast.makeToast(
            "DAILY CHEST! +" +
              rewardCoins +
              " COINS (DAY " +
              nextStreak +
              " STREAK)!",
            2200
          );
        }
      )
    );

    btnGrid.appendChild(
      makeRetroBtn("SHOT: " + wpnName, "#800040", () => {
        const maxWpn = getMaxUnlockedWeaponMode();
        if (maxWpn === 0) {
          toast.makeToast(
            "Unlock Pro Hero Skins in Shop to unlock Double, Plasma & Nova shots!",
            2200
          );
          return;
        }
        saveState.weaponMode = ((saveState.weaponMode || 0) + 1) % (maxWpn + 1);
        sound.playPowerUp();
        persistProgress();
        renderInfoPanel();
        toast.makeToast(
          "WEAPON MODE: " + WEAPON_NAMES[saveState.weaponMode] + " SHOT!",
          1400
        );
      })
    );

    btnGrid.appendChild(
      makeRetroBtn("INSTALL APP/APK", "#0066aa", () => {
        if (onTriggerInstall) {
          onTriggerInstall();
        } else {
          toast.makeToast(
            "Use browser menu -> 'Install App' / 'Add to Home Screen' for 100% offline play!",
            3000
          );
        }
      })
    );

    btnGrid.appendChild(
      makeRetroBtn(
        saveState.infiniteModeActive ? "PLAY CAMPAIGN" : "INFINITE MODE",
        "#609",
        () => {
          if (!saveState.infiniteUnlocked) {
            toast.makeToast("Unlock Infinite Map in Shop (5000 Coins)!");
            return;
          }
          saveState.infiniteModeActive = !saveState.infiniteModeActive;
          persistProgress();
          info_panel.remove();
          resume();
          if (saveState.infiniteModeActive) {
            load_infinite_world();
          } else {
            load_level(level);
          }
        }
      )
    );

    info_content.div.appendChild(btnGrid);

    const tip = document.createElement("div");
    tip.style.marginTop = "5px";
    tip.style.fontSize = "9px";
    tip.style.color = "#111";
    tip.textContent = "Saved permanently to Device ID (works 100% offline).";
    info_content.div.appendChild(tip);
  };

  const questionmark = new Element({
    background: "url(" + link + ")",
    backgroundPosition: "-288px -256px",
    backgroundSize: "512px 512px",
    width: "32px",
    height: "32px",
    textAlign: "center",
    lineHeight: "39px",
    color: "#000",
    fontWeight: "bold",
    position: "absolute",
    top: "40px",
    right: "0",
    cursor: "pointer",
  });

  questionmark.add_event_listener("click", function () {
    renderInfoPanel();
    info_panel.show();
    pause();
  });

  /* </Info display> */

  /* <Stats (Retro centered text strictly inside the middle of Heart & Power bars)> */

  const mana_container = new Element({
    width: "96px",
    height: "32px",
    position: "absolute",
    right: "40px",
    top: "0",
    overflow: "hidden",
  });
  const mana_left = new Element({
    width: "32px",
    height: "32px",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "512px 512px",
  });
  const mana_middle = new Element({
    width: "32px",
    height: "32px",
    left: "32px",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "512px 512px",
  });
  const mana_right = new Element({
    width: "32px",
    height: "32px",
    left: "64px",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "512px 512px",
  });
  const mana_label = new Element({
    width: "68px",
    height: "14px",
    left: "14px",
    top: "9px",
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    whiteSpace: "nowrap",
    textAlign: "center",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "bold",
    color: "#fff",
    textShadow: "1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000",
    pointerEvents: "none",
  });

  mana_container.appendChild(mana_left);
  mana_container.appendChild(mana_middle);
  mana_container.appendChild(mana_right);
  mana_container.appendChild(mana_label);

  const health_container = new Element({
    width: "96px",
    height: "32px",
    position: "absolute",
    right: "140px",
    top: "0",
    overflow: "hidden",
  });
  const health_left = new Element({
    width: "32px",
    height: "32px",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "512px 512px",
  });
  const health_middle = new Element({
    width: "32px",
    height: "32px",
    left: "32px",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "512px 512px",
  });
  const health_right = new Element({
    width: "32px",
    height: "32px",
    left: "64px",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "512px 512px",
  });
  const health_label = new Element({
    width: "68px",
    height: "14px",
    left: "14px",
    top: "9px",
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    whiteSpace: "nowrap",
    textAlign: "center",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "bold",
    color: "#fff",
    textShadow: "1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000",
    pointerEvents: "none",
  });

  health_container.appendChild(health_left);
  health_container.appendChild(health_middle);
  health_container.appendChild(health_right);
  health_container.appendChild(health_label);

  const set_mana = function (currentVal: number) {
    const scaled =
      currentVal <= 0
        ? 0
        : Math.max(1, Math.min(8, Math.round((currentVal / max_mana) * 8)));
    if (scaled === 0) {
      mana_left.div.style.backgroundPosition = "-96px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-256px -320px";
    }
    if (scaled === 1) {
      mana_left.div.style.backgroundPosition = "-64px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-256px -320px";
    }
    if (scaled === 2) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-256px -320px";
    }
    if (scaled === 3) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-224px -320px";
    }
    if (scaled === 4) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-192px -320px";
    }
    if (scaled === 5) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-160px -320px";
    }
    if (scaled === 6) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-352px -320px";
      mana_middle.div.style.backgroundPosition = "-128px -320px";
    }
    if (scaled === 7) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-320px -320px";
      mana_middle.div.style.backgroundPosition = "-128px -320px";
    }
    if (scaled === 8) {
      mana_left.div.style.backgroundPosition = "-32px -320px";
      mana_right.div.style.backgroundPosition = "-288px -320px";
      mana_middle.div.style.backgroundPosition = "-128px -320px";
    }
    const labelStr = Math.max(0, currentVal) + "/" + max_mana + " PWR";
    mana_label.text = labelStr;
    mana_label.div.style.fontSize = labelStr.length > 9 ? "7px" : "8px";
  };

  const set_health = function (currentVal: number) {
    const scaled =
      currentVal <= 0
        ? 0
        : Math.max(1, Math.min(8, Math.round((currentVal / max_health) * 8)));
    if (scaled === 0) {
      health_left.div.style.backgroundPosition = "-96px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-256px -352px";
    }
    if (scaled === 1) {
      health_left.div.style.backgroundPosition = "-64px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-256px -352px";
    }
    if (scaled === 2) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-256px -352px";
    }
    if (scaled === 3) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-224px -352px";
    }
    if (scaled === 4) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-192px -352px";
    }
    if (scaled === 5) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-160px -352px";
    }
    if (scaled === 6) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-352px -352px";
      health_middle.div.style.backgroundPosition = "-128px -352px";
    }
    if (scaled === 7) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-320px -352px";
      health_middle.div.style.backgroundPosition = "-128px -352px";
    }
    if (scaled === 8) {
      health_left.div.style.backgroundPosition = "-32px -352px";
      health_right.div.style.backgroundPosition = "-288px -352px";
      health_middle.div.style.backgroundPosition = "-128px -352px";
    }
    const labelStr = Math.max(0, currentVal) + "/" + max_health + " HP";
    health_label.text = labelStr;
    health_label.div.style.fontSize = labelStr.length > 9 ? "7px" : "8px";
  };

  const applySkinAttributes = (sk: SkinDefinition, refillStats: boolean) => {
    currentSkin = sk;
    max_health = sk.maxHp;
    max_mana = sk.maxMp;
    if (refillStats) {
      health = max_health;
      mana = max_mana;
    } else {
      health = Math.min(max_health, Math.max(1, health));
      mana = Math.min(max_mana, Math.max(1, mana));
    }
    data.mage = getMageCycles(sk.cid);
    if (mage) {
      mage.set_cycle(data.mage.idle);
    }
    update_stats();
  };

  const update_stats = function () {
    set_mana(mana);
    set_health(health);
    persistProgress();
    if (health <= 0) {
      health = max_health;
      mana = max_mana;
      update_stats();
      toast.makeToast("Heart Destroyed! Respawning with Full Armor...", 1400);
      setTimeout(function () {
        if (saveState.infiniteModeActive) {
          load_infinite_world();
        } else {
          load_level(level);
        }
      }, 50);
    }
  };

  /* </Stats> */

  /* <Shop (Potions + Evolving Muscular Skins 100..2000 Coins + Infinite World 5000 Coins)> */

  function ScrollSelector(
    width: number,
    height: number,
    values: number[],
    callback: (val: number) => void
  ) {
    const container = new Element({
      scrollSnapType: "y mandatory",
      overflowX: "hidden",
      overflowY: "scroll",
      width: width + "px",
      height: height + "px",
      borderRadius: "10px",
    });

    const tabs: Element[] = [];
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      const tab = new Element({
        width: width + "px",
        height: height / 2 + "px",
        background: "white",
        color: "black",
        lineHeight: height / 2 + 7 + "px",
        textAlign: "center",
        overflow: "hidden",
        scrollSnapAlign: "center",
        fontFamily: "monospace",
      });
      tab.text = value;
      tab.div.setAttribute("value", String(value));
      container.appendChild(tab);
      tabs.push(tab);

      if (i === 0) tab.div.style.borderTop = height / 4 + "px solid white";
      if (i === values.length - 1)
        tab.div.style.borderBottom = height / 4 + "px solid white";
    }

    container.add_event_listener("scroll", function () {
      const s = container.div.scrollTop;
      const i = Math.round(s / (height / 2));
      if (i >= 0 && i < values.length && tabs[i]) {
        container.value = values[i];
        for (const j in tabs) tabs[j].div.style.fontWeight = "lighter";
        tabs[i].div.style.fontWeight = "bolder";
        callback(container.value);
      }
    });

    container.value = values[0];
    for (const j in tabs) tabs[j].div.style.fontWeight = "lighter";
    tabs[0].div.style.fontWeight = "bolder";

    container.tabs = tabs;

    return container;
  }

  const shop_exit = new Element({
    width: "30px",
    height: "30px",
    position: "absolute",
    right: "10px",
    top: "10px",
    background: "red",
    color: "#fff",
    borderRadius: "5px",
    cursor: "pointer",
  });
  shop_exit.text =
    "<svg width='30px' height='30px'><path" +
    " d='M7 7 l16 16 M23 7 L7 23' stroke='white' stroke-width" +
    "='5'></path></svg>";

  shop_exit.add_event_listener("click", function () {
    shop_exit.remove();
    shop_container.fade_out(0.2);
    resume();
  });

  const shop_container = new Element({
    width: "220px",
    height: "280px",
    background: "rgba(255,255,255,0.78)",
    borderRadius: "20px",
    position: "absolute",
    left: "50%",
    top: "50%",
    transform: "translate(-50%, -50%)",
    zIndex: "60",
    fontFamily: "monospace",
  });

  const shop_mana_container = new Element({
    height: "50px",
    width: "110px",
    position: "absolute",
    left: "20px",
    top: "14px",
  });

  const shop_health_container = new Element({
    height: "50px",
    width: "110px",
    position: "absolute",
    left: "20px",
    top: "70px",
  });

  const mana_selector = ScrollSelector(
    50,
    50,
    [1, 2, 3, 5, 10, 20],
    function (v) {
      mana_selector.remove();
      shop_mana_container.appendChild(shop_mana_potion);
      shop_mana_potion.text = v;
      const costVal = v * prices.mp;
      shop_mana_coin.text = costVal;
      shop_mana_coin.div.style.fontSize = String(costVal).length >= 3 ? "10px" : "12px";
    }
  );

  const shop_mana_potion = new Element({
    width: "50px",
    height: "50px",
    left: "0",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "800px 800px",
    backgroundPosition: "0 -500px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: "20px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "12px",
    textAlign: "center",
    fontWeight: "bolder",
    cursor: "pointer",
  });
  shop_mana_potion.text = 1;
  shop_mana_potion.add_event_listener("click", function () {
    shop_mana_potion.remove();
    shop_mana_container.appendChild(mana_selector);
  });

  const shop_mana_coin = new Element({
    width: "50px",
    height: "50px",
    left: "60px",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "800px 800px",
    backgroundPosition: "0 -400px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: "6px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "12px",
    textAlign: "center",
    fontWeight: "bolder",
    cursor: "pointer",
  });
  shop_mana_coin.text = 1 * prices.mp;
  shop_mana_coin.add_event_listener("click", function () {
    const cost = parseInt(shop_mana_coin.text);
    const amount = parseInt(shop_mana_potion.text);
    if (coin_counter >= cost && mana < max_mana) {
      coin_counter -= cost;
      mana = Math.min(max_mana, mana + amount);
      sound.playBuy();
      update_stats();
      updateCoinDisplay();
    } else {
      toast.makeToast("Need coins or power already full!");
    }
  });

  shop_mana_container.appendChild(shop_mana_potion);
  shop_mana_container.appendChild(shop_mana_coin);

  const health_selector = ScrollSelector(
    50,
    50,
    [1, 2, 5, 10, 25, 50],
    function (v) {
      health_selector.remove();
      shop_health_container.appendChild(shop_health_potion);
      shop_health_potion.text = v;
      const costVal = v * prices.hp;
      shop_health_coin.text = costVal;
      shop_health_coin.div.style.fontSize = String(costVal).length >= 3 ? "10px" : "12px";
    }
  );

  const shop_health_potion = new Element({
    width: "50px",
    height: "50px",
    left: "0",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "800px 800px",
    backgroundPosition: "0 -550px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: "20px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "12px",
    textAlign: "center",
    fontWeight: "bolder",
    cursor: "pointer",
  });
  shop_health_potion.text = 1;
  shop_health_potion.add_event_listener("click", function () {
    shop_health_potion.remove();
    shop_health_container.appendChild(health_selector);
  });

  const shop_health_coin = new Element({
    width: "50px",
    height: "50px",
    left: "60px",
    position: "absolute",
    top: "0",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "800px 800px",
    backgroundPosition: "0 -400px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: "6px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "12px",
    textAlign: "center",
    fontWeight: "bolder",
    cursor: "pointer",
  });
  shop_health_coin.text = 1 * prices.hp;
  shop_health_coin.add_event_listener("click", function () {
    const cost = parseInt(shop_health_coin.text);
    const amount = parseInt(shop_health_potion.text);
    if (coin_counter >= cost && health < max_health) {
      coin_counter -= cost;
      health = Math.min(max_health, health + amount);
      sound.playBuy();
      update_stats();
      updateCoinDisplay();
    } else {
      toast.makeToast("Need coins or heart armor already full!");
    }
  });

  shop_health_container.appendChild(shop_health_potion);
  shop_health_container.appendChild(shop_health_coin);

  /* Row 3 in Shop: Evolving Muscular Hero Body Selector with < and > Buttons */
  let selectedSkinIdx = Math.max(
    0,
    skins.findIndex((s) => s.cid === saveState.activeSkinCid)
  );

  const shop_skin_container = new Element({
    height: "80px",
    width: "184px",
    position: "absolute",
    left: "18px",
    top: "126px",
  });

  // < Previous skin button
  const shop_skin_prev = new Element({
    width: "24px",
    height: "48px",
    left: "0",
    top: "0",
    position: "absolute",
    background: "rgba(0,0,0,0.85)",
    color: "#fff",
    borderRadius: "6px",
    border: "1px solid #000",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "monospace",
    fontSize: "14px",
    fontWeight: "bold",
    cursor: "pointer",
  });
  shop_skin_prev.text = "&lt;";
  shop_skin_prev.add_event_listener("click", function () {
    selectedSkinIdx = (selectedSkinIdx - 1 + skins.length) % skins.length;
    refreshShopUI();
  });

  // Strictly clipped 48x48 preview box so the character body never crosses outside the box
  const skinPreviewCanvas = document.createElement("canvas");
  skinPreviewCanvas.width = 48;
  skinPreviewCanvas.height = 48;
  skinPreviewCanvas.style.width = "48px";
  skinPreviewCanvas.style.height = "48px";
  skinPreviewCanvas.style.position = "absolute";
  skinPreviewCanvas.style.left = "28px";
  skinPreviewCanvas.style.top = "0";
  skinPreviewCanvas.style.background = "rgba(0,0,0,0.55)";
  skinPreviewCanvas.style.borderRadius = "8px";
  skinPreviewCanvas.style.border = "2px solid #000";
  skinPreviewCanvas.style.boxSizing = "border-box";
  skinPreviewCanvas.style.overflow = "hidden";
  skinPreviewCanvas.style.cursor = "pointer";
  skinPreviewCanvas.style.imageRendering = "pixelated";

  skinPreviewCanvas.addEventListener("click", function () {
    selectedSkinIdx = (selectedSkinIdx + 1) % skins.length;
    refreshShopUI();
  });

  // > Next skin button
  const shop_skin_next = new Element({
    width: "24px",
    height: "48px",
    left: "80px",
    top: "0",
    position: "absolute",
    background: "rgba(0,0,0,0.85)",
    color: "#fff",
    borderRadius: "6px",
    border: "1px solid #000",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "monospace",
    fontSize: "14px",
    fontWeight: "bold",
    cursor: "pointer",
  });
  shop_skin_next.text = "&gt;";
  shop_skin_next.add_event_listener("click", function () {
    selectedSkinIdx = (selectedSkinIdx + 1) % skins.length;
    refreshShopUI();
  });

  // Coin button for skin price / equip — text strictly black (#000) and centered inside coin
  const shop_skin_action = new Element({
    width: "50px",
    height: "50px",
    left: "118px",
    top: "-1px",
    position: "absolute",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "800px 800px",
    backgroundPosition: "0 -400px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: "6px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    textAlign: "center",
    fontWeight: "bolder",
    fontSize: "10px",
    cursor: "pointer",
  });

  const shop_skin_label = new Element({
    width: "184px",
    height: "28px",
    left: "0",
    top: "51px",
    position: "absolute",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "9px",
    fontWeight: "bold",
    lineHeight: "12px",
    textAlign: "center",
    overflow: "hidden",
  });

  shop_skin_action.add_event_listener("click", function () {
    const sk = skins[selectedSkinIdx];
    const isUnlocked = saveState.unlockedSkins.includes(sk.cid);
    if (isUnlocked) {
      saveState.activeSkinCid = sk.cid;
      saveState.weaponMode = getMaxUnlockedWeaponMode();
      applySkinAttributes(sk, true);
      sound.playBuy();
      persistProgress();
      refreshShopUI();
      toast.makeToast(
        "Equipped " +
          sk.name +
          " (" +
          sk.maxHp +
          " HP | " +
          (sk.tier === 0 ? "2 Hits/Enemy" : "1-Hit Kill") +
          ")!"
      );
    } else if (coin_counter >= sk.cost) {
      coin_counter -= sk.cost;
      saveState.unlockedSkins.push(sk.cid);
      saveState.activeSkinCid = sk.cid;
      saveState.weaponMode = getMaxUnlockedWeaponMode();
      applySkinAttributes(sk, true);
      sound.playBuy();
      updateCoinDisplay();
      refreshShopUI();
      toast.makeToast(
        "Unlocked " + sk.name + "! Heart: " + sk.maxHp + " HP | 1-Hit Enemy Kill!"
      );
    } else {
      toast.makeToast("Need " + sk.cost + " coins for " + sk.name + "!");
    }
  });

  shop_skin_container.appendChild(shop_skin_prev);
  shop_skin_container.div.appendChild(skinPreviewCanvas);
  shop_skin_container.appendChild(shop_skin_next);
  shop_skin_container.appendChild(shop_skin_action);
  shop_skin_container.appendChild(shop_skin_label);

  /* Row 4 in Shop: 5000-Coin Real-Time Endless Infinite Map Unlock & Launch */
  const shop_infinite_btn = new Element({
    width: "184px",
    height: "44px",
    left: "18px",
    top: "214px",
    position: "absolute",
    background: "rgba(0,0,0,0.88)",
    color: "#ff0",
    borderRadius: "10px",
    border: "2px solid #000",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    overflow: "hidden",
    textAlign: "center",
    fontFamily: "monospace",
    fontSize: "9px",
    fontWeight: "bold",
    lineHeight: "12px",
    cursor: "pointer",
  });

  shop_infinite_btn.add_event_listener("click", function () {
    if (saveState.infiniteUnlocked) {
      saveState.infiniteModeActive = !saveState.infiniteModeActive;
      sound.playPortal();
      persistProgress();
      shop_exit.remove();
      shop_container.fade_out(0.2);
      resume();
      if (saveState.infiniteModeActive) {
        load_infinite_world();
      } else {
        load_level(level);
      }
    } else if (coin_counter >= prices.infiniteMap) {
      coin_counter -= prices.infiniteMap;
      saveState.infiniteUnlocked = true;
      saveState.infiniteModeActive = true;
      sound.playPortal();
      updateCoinDisplay();
      refreshShopUI();
      shop_exit.remove();
      shop_container.fade_out(0.2);
      resume();
      load_infinite_world();
    } else {
      toast.makeToast(
        "Need " +
          prices.infiniteMap +
          " coins to unlock Infinite Map! (" +
          coin_counter +
          "/" +
          prices.infiniteMap +
          ")"
      );
    }
  });

  /**
   * Draws an organic, bulky pixel-art hero body silhouette (no square boxes around the hero!).
   * Uses multi-directional 1px/2px pixel-art stamping of the sprite itself to physically thicken
   * the hero's muscles, torso, arms, and hood, plus organic pixel-art shoulder plates, horned crest,
   * and gauntlets integrated directly into the character's pixel body.
   */
  const drawBulkyHeroPixelBody = (
    targetCtx: CanvasRenderingContext2D,
    img: HTMLImageElement,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    centerX: number,
    footY: number,
    baseW: number,
    baseH: number,
    sk: SkinDefinition,
    mirror: boolean,
    maxAllowedSize?: number
  ) => {
    const tier = sk.tier;
    // Grow broader in width and muscularity with each tier while staying inside bounds
    let drawW = Math.round(baseW * (1 + tier * 0.065));
    let drawH = Math.round(baseH * (1 + tier * 0.045));
    if (maxAllowedSize) {
      drawW = Math.min(maxAllowedSize, drawW);
      drawH = Math.min(maxAllowedSize, drawH);
    }
    const drawX = Math.round(centerX - drawW / 2);
    const drawY = Math.round(footY - drawH);

    const blitSpriteAt = (ox: number, oy: number) => {
      if (mirror) {
        targetCtx.save();
        targetCtx.translate(drawX + ox + drawW, drawY + oy);
        targetCtx.scale(-1, 1);
        targetCtx.drawImage(img, sx, sy, sw, sh, 0, 0, drawW, drawH);
        targetCtx.restore();
      } else {
        targetCtx.drawImage(
          img,
          sx,
          sy,
          sw,
          sh,
          drawX + ox,
          drawY + oy,
          drawW,
          drawH
        );
      }
    };

    targetCtx.save();
    targetCtx.imageSmoothingEnabled = false;

    // For Pro/Bulky skins (tier >= 1), stamp lateral muscle expansion offsets so the character's
    // actual pixel body becomes physically wider, brawnier, and heavier without any box!
    if (tier >= 1) {
      const bulkSpread = tier >= 5 ? 2 : 1;
      for (let ox = -bulkSpread; ox <= bulkSpread; ox++) {
        if (ox !== 0) {
          blitSpriteAt(ox, 0);
        }
      }
      if (tier >= 3) {
        blitSpriteAt(0, -1);
      }
    }

    // Core hero sprite body
    blitSpriteAt(0, 0);

    // Organic pixel-art muscle armor details sculpted onto the body (NO boxes!)
    if (tier >= 1) {
      const p = Math.max(1, Math.round(drawW / 14)); // 1 pixel unit
      const dir = mirror ? -1 : 1;

      // Sculpted stepped pixel shoulder muscles (left & right deltoids)
      targetCtx.fillStyle = sk.armorColor;
      const shoulderY = drawY + Math.round(drawH * 0.44);
      const leftShoulderX = drawX - p;
      const rightShoulderX = drawX + drawW - p * 2;

      // Stepped pixel shoulder contour (not a box)
      targetCtx.fillRect(leftShoulderX + p, shoulderY, p * 2, p);
      targetCtx.fillRect(leftShoulderX, shoulderY + p, p * 3, p * 2);
      targetCtx.fillRect(leftShoulderX + p, shoulderY + p * 3, p * 2, p);

      targetCtx.fillRect(rightShoulderX, shoulderY, p * 2, p);
      targetCtx.fillRect(rightShoulderX, shoulderY + p, p * 3, p * 2);
      targetCtx.fillRect(rightShoulderX, shoulderY + p * 3, p * 2, p);

      // Tier 2+: Pixelated Power Belt & Brawler Fist Knuckles
      if (tier >= 2) {
        const beltY = drawY + Math.round(drawH * 0.68);
        targetCtx.fillStyle = "#111";
        targetCtx.fillRect(
          centerX - p * 4,
          beltY,
          p * 8,
          p * 2
        );
        targetCtx.fillStyle = sk.armorColor;
        targetCtx.fillRect(
          centerX - p * 2,
          beltY,
          p * 4,
          p * 2
        );

        // Heavy spiked pixel gauntlet on leading hand
        const fistX = Math.round(centerX + dir * (drawW * 0.36));
        const fistY = drawY + Math.round(drawH * 0.56);
        targetCtx.fillStyle = "#fff";
        targetCtx.fillRect(fistX - p, fistY, p * 2, p * 2);
        targetCtx.fillStyle = sk.armorColor;
        targetCtx.fillRect(fistX - p * 2, fistY + p, p, p);
      }

      // Tier 4+: Pixelated Viking/Titan Horns curving up from the hood
      if (tier >= 4) {
        const hoodTopY = drawY + Math.round(drawH * 0.14);
        const hornColor = tier >= 7 ? "#ffd700" : sk.armorColor;
        targetCtx.fillStyle = hornColor;

        // Left curved pixel horn
        const lhX = centerX - Math.round(drawW * 0.28);
        targetCtx.fillRect(lhX, hoodTopY, p * 2, p);
        targetCtx.fillRect(lhX - p, hoodTopY - p, p * 2, p);
        targetCtx.fillRect(lhX - p * 2, hoodTopY - p * 3, p * 2, p * 2);
        targetCtx.fillStyle = "#fff";
        targetCtx.fillRect(lhX - p * 2, hoodTopY - p * 4, p, p);

        // Right curved pixel horn
        targetCtx.fillStyle = hornColor;
        const rhX = centerX + Math.round(drawW * 0.28) - p * 2;
        targetCtx.fillRect(rhX, hoodTopY, p * 2, p);
        targetCtx.fillRect(rhX + p, hoodTopY - p, p * 2, p);
        targetCtx.fillRect(rhX + p * 2, hoodTopY - p * 3, p * 2, p * 2);
        targetCtx.fillStyle = "#fff";
        targetCtx.fillRect(rhX + p * 3, hoodTopY - p * 4, p, p);
      }

      // Tier 6+: Royal Titan Crown Crest & Rising Pixel Sparks (still no boxes!)
      if (tier >= 6) {
        const crownY = drawY + Math.round(drawH * 0.08);
        targetCtx.fillStyle = "#ffd700";
        targetCtx.fillRect(centerX - p * 3, crownY, p * 6, p);
        targetCtx.fillRect(centerX - p * 3, crownY - p, p, p);
        targetCtx.fillRect(centerX - p, crownY - p * 2, p * 2, p * 2);
        targetCtx.fillRect(centerX + p * 2, crownY - p, p, p);
      }
    }

    targetCtx.restore();
  };

  const previewSheetImg = new Image();
  previewSheetImg.src = link;
  previewSheetImg.onload = () => {
    refreshShopUI();
  };

  const renderSkinPreviewCanvas = (sk: SkinDefinition) => {
    const pctx = skinPreviewCanvas.getContext("2d");
    if (!pctx) return;
    pctx.clearRect(0, 0, 48, 48);

    // Clip strictly to the inner 44x44 area so the character never crosses the preview box
    pctx.save();
    pctx.beginPath();
    pctx.rect(2, 2, 44, 44);
    pctx.clip();

    if (previewSheetImg.complete && previewSheetImg.naturalWidth > 0) {
      const sy = sk.cid * 64 + 1;
      drawBulkyHeroPixelBody(
        pctx,
        previewSheetImg,
        1,
        sy,
        62,
        62,
        24,
        42,
        22,
        22,
        sk,
        false,
        34
      );
    }
    pctx.restore();
  };

  const refreshShopUI = () => {
    const sk = skins[selectedSkinIdx];
    const isUnlocked = saveState.unlockedSkins.includes(sk.cid);
    const isEquipped = saveState.activeSkinCid === sk.cid;

    renderSkinPreviewCanvas(sk);

    shop_skin_action.div.style.color = "#000";
    if (isEquipped) {
      shop_skin_action.text = "ON";
      shop_skin_action.div.style.fontSize = "11px";
    } else if (isUnlocked) {
      shop_skin_action.text = "USE";
      shop_skin_action.div.style.fontSize = "10px";
    } else {
      shop_skin_action.text = sk.cost;
      shop_skin_action.div.style.fontSize =
        String(sk.cost).length >= 4 ? "9px" : "10px";
    }

    const hitKillText = sk.tier === 0 ? "2 Hits/Kill" : "1-Hit Kill";
    shop_skin_label.text =
      sk.name + "<br/>♥ " + sk.maxHp + " HP | ⚔ " + hitKillText;

    if (!saveState.infiniteUnlocked) {
      shop_infinite_btn.text =
        "UNLOCK INFINITE MAP<br/>Cost: " + prices.infiniteMap + " Coins";
      shop_infinite_btn.div.style.color = "#ff0";
    } else if (saveState.infiniteModeActive) {
      shop_infinite_btn.text =
        "INFINITE MAP ACTIVE<br/>Tap for Campaign Mode";
      shop_infinite_btn.div.style.color = "#0f0";
    } else {
      shop_infinite_btn.text =
        "PLAY INFINITE MAP<br/>Endless 4-Way World";
      shop_infinite_btn.div.style.color = "#0ff";
    }
  };

  shop_container.appendChild(shop_mana_container);
  shop_container.appendChild(shop_health_container);
  shop_container.appendChild(shop_skin_container);
  shop_container.appendChild(shop_infinite_btn);
  shop_container.appendChild(shop_exit);

  refreshShopUI();

  /* </Shop> */

  /* <Interval class> */

  class Interval {
    speed: number;
    start: number;
    callback: () => void;

    constructor(callback: () => void, speed: number) {
      this.speed = speed;
      this.start = Date.now();
      this.callback = callback;
    }

    update() {
      const current = Date.now();
      if (current - this.start >= this.speed) {
        this.start = current;
        this.callback();
      }
    }
  }

  /* </Interval class> */

  /* <Sprite class> */

  function Sprite(this: any) {
    this.img = new Image();
    this.img.src = link;
    this.active_data = undefined;
    this.cycle_array = undefined;
    this.interval = undefined;

    this.blit = function (
      x: number,
      y: number,
      m?: boolean,
      customW?: number,
      customH?: number
    ) {
      const d = this.active_data;
      if (!d) return;
      const dw = customW || d[4];
      const dh = customH || d[5];
      if ((d[6] && !m) || (!d[6] && m)) {
        ctx.setTransform(-1, 0, 0, 1, x, y);
        ctx.drawImage(this.img, d[0], d[1], d[2], d[3], -dh, 0, dw, dh);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      } else {
        ctx.drawImage(this.img, d[0], d[1], d[2], d[3], x, y, dw, dh);
      }
    };

    this.set_cycle = function (array: number[], time?: number, mirror?: boolean) {
      const t = time || 150;
      const cycle: any[] = [];
      for (const i in array) {
        let d = (data.tiles[Math.abs(array[i])] as any).slice();
        if (array[i] < 0 || mirror) d = d.concat(true);
        cycle.push(d);
      }

      if (!equals(cycle, this.cycle_array)) {
        this.cycle_array = [-1, cycle];
        const updateCycleFn = () => {
          this.update_cycle(this.cycle_array);
        };
        updateCycleFn();
        this.animation_interval = new Interval(updateCycleFn, t);
      }
    };

    this.update_cycle = function (array: any) {
      const ca = array;
      this.cycle_array[0] = ca[0] > ca[1].length - 2 ? 0 : ca[0] + 1;
      this.active_data = ca[1][this.cycle_array[0]];
    };

    this.get_cycle = function (array: number[]) {
      const cycle: any[] = [];
      for (const i in array) {
        let d = (data.tiles[Math.abs(array[i])] as any).slice();
        if (array[i] < 0) d = d.concat(true);
        cycle.push(d);
      }
      return cycle;
    };

    this.update_animation = function () {
      this.animation_interval.update();
    };

    this.update = function () {
      if (this.interval) this.interval.update();
    };
  }

  /* </Sprite class> */

  /* <Mage (Huck Hero) class> */

  let mage_bullets: any[] = [];

  function Mage(this: any) {
    (Sprite as any).call(this);
    this.vel = { x: 0, y: 0 };
    this.pos = { x: 48, y: 48 };
    this.gravity = { x: 0, y: 0.5 };
    this.friction = { x: 1, y: 1 };
    this.size = 24;
    this.on_ground = false;
    this.at_wall = false;
    this.mirror = false;
    this.shot = false;
    this.invincible = false;
    this.in_double = false;
    this.in_air = true;

    this.draw = function (x: number, y: number) {
      const d = this.active_data;
      if (!d) return;
      const effMirror = Boolean((d[6] && !this.mirror) || (!d[6] && this.mirror));
      drawBulkyHeroPixelBody(
        ctx,
        this.img,
        d[0],
        d[1],
        d[2],
        d[3],
        x,
        y + this.size / 2,
        this.size,
        this.size,
        currentSkin,
        effMirror
      );

      // Orbiting 4-pixel retro sparkles when a temporary Power-Up is active (no boxes!)
      if (activePowerUp && Date.now() < activePowerUp.expiresAt) {
        const t = Date.now() / 140;
        const pColor =
          activePowerUp.type === "shield"
            ? "#00ffcc"
            : activePowerUp.type === "rapid"
              ? "#ff9900"
              : "#ffff00";
        ctx.fillStyle = pColor;
        for (let k = 0; k < 4; k++) {
          const ang = t + (k * Math.PI) / 2;
          const px = Math.round(x + Math.cos(ang) * 14);
          const py = Math.round(y + Math.sin(ang) * 14);
          ctx.fillRect(px - 1, py - 1, 3, 3);
        }
      }
    };

    const min = function (u: number, v: number) {
      return Math.abs(u) < v ? u : u < 0 ? -v : v;
    };

    this.update = function () {
      const keyboard = handle_keyboard(this);

      const dx = keyboard.dx || (joystick.right ? 1 : joystick.left ? -1 : 0);
      const dy = -(keyboard.dy || 0);

      if (use_joystick && !paused) {
        this.vel.x = min(this.vel.x + dx / 3, 3);
        if (dx === 0) this.vel.x *= 0.85;
        if (Math.abs(this.vel.x) < 0.1) this.vel.x = 0;

        if (dx > 0) this.mirror = false;
        if (dx < 0) this.mirror = true;

        if ((joystick.jump || dy > 0) && this.on_ground) {
          this.jump(this.in_air ? 1.5 : 2);
        }

        if (this.vel.y > 0 && !this.in_double && (joystick.jump || dy > 0)) {
          this.in_double = true;
          this.jump(2);
        }

        this.vel.x += this.gravity.x * this.friction.x;

        this.pos.x += this.vel.x;
        this.pos.y += this.vel.y;

        if (!this.on_ground) {
          this.vel.y += this.gravity.y * this.friction.y;
        } else {
          this.in_double = false;
          this.in_air = false;
        }

        if (this.at_wall) {
          this.in_double = false;
          this.in_air = false;
          if ((dx > 0 || joystick.jump || dy > 0) && this.at_wall === "l")
            this.jump(2, 3);
          if ((dx < 0 || joystick.jump || dy > 0) && this.at_wall === "r")
            this.jump(2, -3);
        }

        if (!this.on_ground && !this.at_wall) {
          this.in_air = true;
        }

        if (this.vel.y < 0) this.set_cycle(data.mage.jump);
        if (this.vel.y > 0 && !mage.on_wall) this.set_cycle(data.mage.fall);
        if (this.vel.y > 9 && !mage.on_wall) this.set_cycle(data.mage.fast_fall);
        if (this.on_ground && dx === 0) this.set_cycle(data.mage.idle);
        if (this.at_wall && !this.on_ground) this.set_cycle(data.mage.wall);
        if (this.on_ground && dx !== 0) this.set_cycle(data.mage.walk);

        const rapidActive = isPowerUpActive("rapid");
        const baseCooldown = Math.max(110, 260 - currentSkin.tier * 20);
        const shootCooldown = rapidActive
          ? Math.max(70, Math.round(baseCooldown * 0.5))
          : baseCooldown;
        if (keyboard.shooting || joystick.shoot || this.shot) {
          this.shoot(shootCooldown);
          this.set_cycle(data.mage.shoot);
        }

        if (this.vel.x !== 0 || this.vel.y !== 0) minimap.reposition();
      }
    };

    this.jump = function (sy: number, sx?: number) {
      this.in_air = true;
      sound.playJump();

      let x = Math.abs(sx || 0);
      const y = Math.sqrt((map.tile_size * (map.tile_size * sy)) / 32);
      x = Math.sqrt((map.tile_size * (map.tile_size * x + this.size / 2)) / 32);
      this.vel.y = -y;
      this.vel.x += sx && sx > 0 ? x : sx && sx < 0 ? -x : 0;
    };

    this.shoot = function (cooldown: number) {
      const rapidFreeMana = isPowerUpActive("rapid");
      if (!this.shot && (mana > 0 || rapidFreeMana) && !paused) {
        if (!rapidFreeMana) {
          mana--;
        }
        sound.playShoot();
        update_stats();
        this.shot = true;
        const a = this;
        const reload = function () {
          space_key_down = false;
          a.shot = false;
        };
        setTimeout(reload, cooldown);

        const wpnMode = getActiveWeaponMode();
        if (wpnMode === 1) {
          // DOUBLE TWIN FIREBALL
          mage_bullets.push(
            new (MageBullet as any)(
              { x: this.pos.x, y: this.pos.y - 5 },
              this.mirror,
              currentSkin.tier,
              currentSkin.armorColor,
              wpnMode
            )
          );
          mage_bullets.push(
            new (MageBullet as any)(
              { x: this.pos.x, y: this.pos.y + 5 },
              this.mirror,
              currentSkin.tier,
              currentSkin.armorColor,
              wpnMode
            )
          );
        } else if (wpnMode === 3) {
          // TITAN NOVA (3-shot burst)
          mage_bullets.push(
            new (MageBullet as any)(
              { x: this.pos.x, y: this.pos.y },
              this.mirror,
              currentSkin.tier,
              currentSkin.armorColor,
              wpnMode
            )
          );
          mage_bullets.push(
            new (MageBullet as any)(
              { x: this.pos.x, y: this.pos.y - 7 },
              this.mirror,
              currentSkin.tier,
              currentSkin.armorColor,
              wpnMode
            )
          );
          mage_bullets.push(
            new (MageBullet as any)(
              { x: this.pos.x, y: this.pos.y + 7 },
              this.mirror,
              currentSkin.tier,
              currentSkin.armorColor,
              wpnMode
            )
          );
        } else {
          // SINGLE (0) or PIERCING PLASMA (2)
          mage_bullets.push(
            new (MageBullet as any)(
              this.pos,
              this.mirror,
              currentSkin.tier,
              currentSkin.armorColor,
              wpnMode
            )
          );
        }
      }
    };
  }

  Mage.prototype = Object.create(Sprite.prototype);

  /* </Mage class> */

  /* <Enemy & Giant Stage Boss class (Normal Enemy = 2 HP; Boss = 10 HP with pixel crown & coin shower)> */

  function Enemy(this: any, x: number, y: number, isBoss = false) {
    (Sprite as any).call(this);
    this.isBoss = isBoss;
    this.size = isBoss ? 34 : 24;
    this.maxHp = isBoss ? 10 : 2;
    this.hp = this.maxHp; // Normal hero (1 dmg) needs 2 hits on normal enemy; unlocked skins (2 dmg) destroy normal enemy in 1 hit!
    this.pos = {
      x: (x + 0.5) * map.tile_size + (map.tile_size - this.size) / 2,
      y: (y + 0.5) * map.tile_size + (map.tile_size - this.size) / 2,
    };

    this.mirror = false;
    const color = isBoss ? 0 : Math.floor(4 * Math.random());

    this.create = function () {
      this.id = get_id();
      this.set_cycle(data.enemy[color], isBoss ? 220 : 300);
      map.data.foreground[this.id] = this;

      const a = this;
      this.interval = new Interval(function () {
        const col = block_collisions(a.pos, a.size);
        if (
          (col.bbl && !col.bbr) ||
          (col.bbr && !col.bbl) ||
          col.tr ||
          col.tl
        ) {
          a.mirror = !a.mirror;
        }
        a.pos.x += map.tile_size / (a.mirror ? -20 : 20);
      }, 40);
    };

    this.draw = function (dx: number, dy: number) {
      this.blit(
        dx - this.size / 2,
        dy - this.size / 2,
        this.mirror,
        this.size,
        this.size
      );

      if (this.isBoss) {
        // Draw retro pixel-art golden boss crown on top of Boss head
        const crownY = Math.round(dy - this.size / 2 - 4);
        ctx.fillStyle = "#ffd700";
        ctx.fillRect(Math.round(dx - 7), crownY, 14, 3);
        ctx.fillRect(Math.round(dx - 7), crownY - 3, 3, 3);
        ctx.fillRect(Math.round(dx - 1), crownY - 4, 3, 4);
        ctx.fillRect(Math.round(dx + 4), crownY - 3, 3, 3);
        ctx.fillStyle = "#f00";
        ctx.fillRect(Math.round(dx), crownY, 2, 2);

        // Retro Boss HP Bar
        const barW = 28;
        const barX = Math.round(dx - barW / 2);
        const barY = crownY - 9;
        ctx.fillStyle = "#000";
        ctx.fillRect(barX - 1, barY - 1, barW + 2, 5);
        ctx.fillStyle = "#900";
        ctx.fillRect(barX, barY, barW, 3);
        ctx.fillStyle = "#0f0";
        ctx.fillRect(
          barX,
          barY,
          Math.max(0, Math.round((this.hp / this.maxHp) * barW)),
          3
        );
      } else if (this.hp === 1) {
        // Show subtle damage indicator when normal enemy is wounded (1/2 HP left)
        ctx.fillStyle = "#f00";
        ctx.fillRect(dx - 8, dy - this.size / 2 - 4, 16, 2);
        ctx.fillStyle = "#0f0";
        ctx.fillRect(dx - 8, dy - this.size / 2 - 4, 8, 2);
      }
    };

    this.create();
  }

  Enemy.prototype = Object.create(Sprite.prototype);

  /* </Enemy class> */

  /* <Projectile class (Starter tier 0 deals 1 damage [2 shots/enemy]; tier >= 1 deals 2 damage [1 shot/enemy])> */

  function MageBullet(
    this: any,
    pos: { x: number; y: number },
    mirror: boolean,
    skinTier = 0,
    auraColor = "#f0f",
    weaponMode = 0
  ) {
    (Sprite as any).call(this);
    this.pos = { x: pos.x, y: pos.y };
    this.skinTier = skinTier;
    this.weaponMode = weaponMode;
    this.damage = skinTier === 0 ? 1 : 2; // 1 damage on starter (2 hits to kill), 2 damage after 1st skin (1 hit to kill)
    this.pierceLeft = weaponMode >= 2 ? 2 : 1; // Plasma & Nova shots can pierce through enemies!
    this.auraColor = auraColor;
    this.size = Math.min(34, 22 + skinTier);
    this.mirror = mirror;

    this.create = function () {
      this.id = get_id();
      this.set_cycle(data.bullet.move, 500);
      map.data.foreground[this.id] = this;
      const a = this;
      const speedDivisor = Math.max(1.85, 3.0 - skinTier * 0.12);
      this.interval = new Interval(function () {
        a.pos.x += map.tile_size / (a.mirror ? -speedDivisor : speedDivisor);
      }, 16);
    };

    this.draw = function (x: number, y: number) {
      this.blit(
        x - this.size / 2,
        y - this.size / 2,
        this.mirror,
        this.size,
        this.size
      );
      // Add crisp retro pixel core for Plasma (2) and Titan Nova (3) shots
      if (this.weaponMode >= 2) {
        const tailDir = this.mirror ? 1 : -1;
        ctx.fillStyle = this.weaponMode === 3 ? "#ffd700" : "#00ffff";
        ctx.fillRect(Math.round(x + tailDir * 6) - 2, Math.round(y) - 2, 4, 4);
      }
    };

    this.create();
  }

  MageBullet.prototype = Object.create(Sprite.prototype);

  /* </Projectile class> */

  /* <Coin class> */

  function Coin(this: any, x: number, y: number) {
    (Sprite as any).call(this);
    this.pos = { x: x, y: y };
    this.coords = map.get_coords([y, x]);
    this.size = 24;
    this.id = get_id();
    this.draw = function () {
      const dx = this.coords.x + map.offset.x;
      const dy = this.coords.y + map.offset.y;
      this.blit(dx - this.size / 2, dy - this.size / 2);
    };
  }

  Coin.prototype = Object.create(Sprite.prototype);

  /* </Coin class> */

  /* <Retro Power-Up Pickup class (Magnet 2x Coins, Rapid Fire, Invincible Shield)> */

  function PowerUp(
    this: any,
    worldPxX: number,
    worldPxY: number,
    pType?: "magnet" | "rapid" | "shield"
  ) {
    const types: ("magnet" | "rapid" | "shield")[] = [
      "magnet",
      "rapid",
      "shield",
    ];
    this.type = pType || types[Math.floor(Math.random() * types.length)];
    this.pos = { x: worldPxX, y: worldPxY };
    this.size = 16;
    this.id = get_id();
    this.spawnTime = Date.now();

    this.update_animation = function () {};
    this.update = function () {};

    this.draw = function (dx: number, dy: number) {
      const bob = Math.round(Math.sin((Date.now() - this.spawnTime) / 180) * 3);
      const px = Math.round(dx - 7);
      const py = Math.round(dy - 7 + bob);

      // Retro pixel token icon (no outer boxes, pure 8-bit pixel shape)
      const mainColor =
        this.type === "magnet"
          ? "#ffd700"
          : this.type === "rapid"
            ? "#ff6600"
            : "#00ffcc";

      ctx.fillStyle = "#000";
      ctx.fillRect(px + 2, py, 10, 14);
      ctx.fillRect(px, py + 2, 14, 10);

      ctx.fillStyle = mainColor;
      ctx.fillRect(px + 3, py + 1, 8, 12);
      ctx.fillRect(px + 1, py + 3, 12, 8);

      // 8-bit pixel letter symbol inside pickup (M / R / S)
      ctx.fillStyle = "#000";
      if (this.type === "magnet") {
        // U-shaped pixel magnet
        ctx.fillRect(px + 4, py + 4, 2, 6);
        ctx.fillRect(px + 8, py + 4, 2, 6);
        ctx.fillRect(px + 4, py + 8, 6, 2);
      } else if (this.type === "rapid") {
        // Pixel lightning bolt
        ctx.fillRect(px + 7, py + 3, 3, 3);
        ctx.fillRect(px + 5, py + 6, 4, 2);
        ctx.fillRect(px + 4, py + 8, 3, 3);
      } else {
        // Pixel shield cross
        ctx.fillRect(px + 6, py + 3, 2, 8);
        ctx.fillRect(px + 3, py + 6, 8, 2);
      }
    };

    map.data.foreground[this.id] = this;
  }

  /* </Retro Power-Up Pickup class> */

  /* <Map class (Supports Campaign Maps + Endless 4-Directional Real-Time Chunked Infinite World + Infinite Seamless Background)> */

  interface RenderedInfiniteChunk {
    data: InfiniteChunkData;
    canvas: HTMLCanvasElement;
  }

  let infiniteSessionSeed = 777;

  function Map(this: any) {
    this.tile_size = 32;
    this.width = null;
    this.height = null;
    this.img = new Image();
    this.offset = { x: 0, y: 0 };
    this.data = { foreground: {} };
    this.infiniteChunks = new globalThis.Map<string, RenderedInfiniteChunk>();
    this.spawnedChunkEntities = new Set<string>();

    this.resetInfiniteChunks = function () {
      this.infiniteChunks.clear();
      this.spawnedChunkEntities.clear();
      infiniteSessionSeed = Math.floor(Math.random() * 90000) + 1000;
    };

    this.renderSingleTileToCtx = function (
      drawCtx: CanvasRenderingContext2D,
      tile_id_num: number,
      pixelX: number,
      pixelY: number
    ) {
      let tile_id = tile_id_num;
      if (this.enemy_tile == tile_id) tile_id = 0;
      if (tile_id === 0) return;
      const mirror_tile = tile_id < 0;
      const tileEntry = this.data.tiles[Math.abs(tile_id)];
      if (!tileEntry) return;
      let tile = tileEntry[0];
      if (mirror_tile) tile = this.mirror_tile(tile);

      const height = this.tile_size / tile.length;
      for (const ty in tile) {
        const width = this.tile_size / tile[ty].length;
        for (const tx in tile[ty]) {
          const colorIdx = tile[ty][tx];
          if (colorIdx === 0) continue;
          drawCtx.fillStyle = this.data.colors[colorIdx];
          drawCtx.fillRect(
            pixelX + Number(tx) * width,
            pixelY + Number(ty) * height,
            width,
            height
          );
        }
      }

      // If this is a Secret Treasure Brick (tile 6), draw subtle retro golden pixel flecks
      if (Math.abs(tile_id) === 6) {
        drawCtx.fillStyle = "#ffd700";
        drawCtx.fillRect(pixelX + 6, pixelY + 6, 3, 3);
        drawCtx.fillRect(pixelX + 20, pixelY + 14, 3, 3);
        drawCtx.fillRect(pixelX + 12, pixelY + 22, 3, 3);
      }
    };

    /**
     * Breaks a Secret Treasure Brick (tile 6) at world tile coordinates (tx, ty),
     * turning it into open air (0) and updating the rendered chunk/level canvas.
     */
    this.breakSecretTile = function (tx: number, ty: number): boolean {
      if (saveState.infiniteModeActive) {
        const cx = Math.floor(tx / CHUNK_SIZE);
        const cy = Math.floor(ty / CHUNK_SIZE);
        const lx = ((tx % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
        const ly = ((ty % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
        const chunk = this.ensureInfiniteChunk(cx, cy);
        if (chunk.data.tiles[ly][lx] === 6) {
          chunk.data.tiles[ly][lx] = 0;
          const cctx = chunk.canvas.getContext("2d");
          if (cctx) {
            cctx.clearRect(
              lx * this.tile_size,
              ly * this.tile_size,
              this.tile_size,
              this.tile_size
            );
          }
          return true;
        }
        return false;
      } else {
        const row = this.data.background[ty];
        if (row !== undefined && Number(row[tx]) === 6) {
          if (typeof row === "string") {
            this.data.background[ty] =
              row.slice(0, tx) + "0" + row.slice(tx + 1);
          } else if (Array.isArray(row)) {
            row[tx] = 0;
          }
          this.create();
          return true;
        }
        return false;
      }
    };

    this.ensureInfiniteChunk = function (
      cx: number,
      cy: number
    ): RenderedInfiniteChunk {
      const key = cx + "," + cy;
      let chunk = this.infiniteChunks.get(key);
      if (!chunk) {
        const chunkData = generateInfiniteChunk(cx, cy, infiniteSessionSeed);
        const chunkCanvas = document.createElement("canvas");
        chunkCanvas.width = CHUNK_SIZE * this.tile_size;
        chunkCanvas.height = CHUNK_SIZE * this.tile_size;
        const cctx = chunkCanvas.getContext("2d")!;
        for (let ty = 0; ty < CHUNK_SIZE; ty++) {
          for (let tx = 0; tx < CHUNK_SIZE; tx++) {
            const tid = chunkData.tiles[ty][tx];
            if (tid !== 0) {
              this.renderSingleTileToCtx(
                cctx,
                tid,
                tx * this.tile_size,
                ty * this.tile_size
              );
            }
          }
        }
        chunk = { data: chunkData, canvas: chunkCanvas };
        this.infiniteChunks.set(key, chunk);
      }

      // Spawn coins, enemies, and stage bosses for this chunk the first time the player approaches it
      if (
        saveState.infiniteModeActive &&
        !this.spawnedChunkEntities.has(key)
      ) {
        this.spawnedChunkEntities.add(key);
        for (const cSpawn of chunk.data.coins) {
          const coin = new (Coin as any)(
            cSpawn.worldTileX,
            cSpawn.worldTileY
          );
          coin.set_cycle(
            data.coin.idle,
            150 + Math.floor(Math.random() * 50)
          );
          this.data.foreground[coin.id] = coin;
          coins.push(coin);
        }
        for (const eSpawn of chunk.data.enemies) {
          enemies.push(
            new (Enemy as any)(eSpawn.worldTileX, eSpawn.worldTileY, false)
          );
        }
        for (const bSpawn of chunk.data.bosses) {
          enemies.push(
            new (Enemy as any)(bSpawn.worldTileX, bSpawn.worldTileY, true)
          );
        }
      }

      return chunk;
    };

    this.streamNearbyInfiniteChunks = function () {
      if (!saveState.infiniteModeActive || !mage) return;
      const pTileX = Math.floor(mage.pos.x / this.tile_size);
      const pTileY = Math.floor(mage.pos.y / this.tile_size);
      const pcx = Math.floor(pTileX / CHUNK_SIZE);
      const pcy = Math.floor(pTileY / CHUNK_SIZE);

      // Generate chunks ahead of the player in all 4 directions (up, down, left, right)
      // before they ever enter the screen so the world looks completely seamless and infinite
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          this.ensureInfiniteChunk(pcx + dx, pcy + dy);
        }
      }
    };

    this.create = function () {
      if (saveState.infiniteModeActive) {
        c.width = W;
        c.height = H;
        c.style.width = W + "px";
        c.style.height = H + "px";
        return;
      }
      const h = this.tile_size * this.data.background.length;
      const w = this.tile_size * this.data.background[0].length;
      const offCanvas = document.createElement("canvas");
      offCanvas.width = w;
      offCanvas.height = h;
      const offCtx = offCanvas.getContext("2d")!;
      this.detailed_draw(offCtx);
      this.img.src = offCanvas.toDataURL("image/png");
      c.width = W;
      c.height = H;
      c.style.width = W + "px";
      c.style.height = H + "px";
    };

    /**
     * Draws an infinitely repeating seamless 4-way mirror-tiled background image
     * so the background never ends or shows any black border no matter how far
     * up, down, left, or right the player travels.
     */
    this.drawInfiniteBackground = function () {
      if (
        !this.background_img ||
        !this.background_img.complete ||
        this.background_img.naturalWidth <= 0
      ) {
        return;
      }
      const bw = this.background_img.naturalWidth;
      const bh = this.background_img.naturalHeight;
      if (bw <= 0 || bh <= 0) return;

      const parallaxX = this.offset.x * 0.45;
      const parallaxY = this.offset.y * 0.45;

      const startCol = Math.floor(-parallaxX / bw) - 1;
      const endCol = Math.floor((W - parallaxX) / bw) + 1;
      const startRow = Math.floor(-parallaxY / bh) - 1;
      const endRow = Math.floor((H - parallaxY) / bh) + 1;

      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) {
          const destX = Math.floor(parallaxX + col * bw);
          const destY = Math.floor(parallaxY + row * bh);
          const flipX = Math.abs(col) % 2 === 1;
          const flipY = Math.abs(row) % 2 === 1;

          ctx.save();
          ctx.translate(
            destX + (flipX ? bw : 0),
            destY + (flipY ? bh : 0)
          );
          ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);
          ctx.drawImage(this.background_img, 0, 0, bw, bh);
          ctx.restore();
        }
      }
    };

    this.draw = function () {
      this.drawInfiniteBackground();

      if (saveState.infiniteModeActive) {
        const chunkPx = CHUNK_SIZE * this.tile_size;
        const minCx = Math.floor(-this.offset.x / chunkPx) - 1;
        const maxCx = Math.floor((W - this.offset.x) / chunkPx) + 1;
        const minCy = Math.floor(-this.offset.y / chunkPx) - 1;
        const maxCy = Math.floor((H - this.offset.y) / chunkPx) + 1;

        for (let cy = minCy; cy <= maxCy; cy++) {
          for (let cx = minCx; cx <= maxCx; cx++) {
            const chunk = this.ensureInfiniteChunk(cx, cy);
            ctx.drawImage(
              chunk.canvas,
              Math.floor(cx * chunkPx + this.offset.x),
              Math.floor(cy * chunkPx + this.offset.y)
            );
          }
        }
      } else if (
        this.img &&
        this.img.complete &&
        this.img.naturalWidth > 0
      ) {
        ctx.drawImage(this.img, this.offset.x, this.offset.y);
      }

      for (const i in this.data.foreground) {
        const sprite = this.data.foreground[i];
        sprite.draw(
          sprite.pos.x + this.offset.x,
          sprite.pos.y + this.offset.y
        );
      }
    };

    this.detailed_draw = function (targetCtx?: CanvasRenderingContext2D) {
      const drawCtx = targetCtx || ctx;
      for (const y in this.data.background) {
        for (const x in this.data.background[y]) {
          let tile_id = Number(this.data.background[y][x]);
          if (this.enemy_tile == tile_id) tile_id = 0;
          const mirror_tile = tile_id < 0;
          let tile = this.data.tiles[Math.abs(tile_id)][0];
          if (mirror_tile) tile = this.mirror_tile(tile);

          if (32 % tile.length !== 0)
            throw "Tile SizeError: tile " + tile_id + ": " + tile.length;
          const height = this.tile_size / tile.length;

          for (const ty in tile) {
            if (32 % tile[ty].length !== 0)
              throw "Tile SizeError: tile " + tile_id + ": " + tile[ty].length;
            const width = this.tile_size / tile[ty].length;
            for (const tx in tile[ty]) {
              drawCtx.fillStyle = this.data.colors[tile[ty][tx]];
              drawCtx.fillRect(
                Number(x) * this.tile_size + Number(tx) * width,
                Number(y) * this.tile_size + Number(ty) * height,
                width,
                height
              );
            }
          }
        }
      }
    };

    this.mirror_tile = function (tile: any) {
      const new_tile = JSON.parse(JSON.stringify(tile));
      for (const i in new_tile) new_tile[i].reverse();
      return new_tile;
    };

    this.get_tile = function (x: number, y: number) {
      if (saveState.infiniteModeActive) {
        const cx = Math.floor(x / CHUNK_SIZE);
        const cy = Math.floor(y / CHUNK_SIZE);
        const lx = ((x % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
        const ly = ((y % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
        const chunk = this.ensureInfiniteChunk(cx, cy);
        return chunk.data.tiles[ly][lx];
      }
      if (
        !this.data.background[y] ||
        this.data.background[y][x] === undefined
      ) {
        return 1;
      }
      return this.data.background[y][x];
    };

    this.get_coords = function (a: [number, number]) {
      return {
        x: this.tile_size * a[1] + this.tile_size / 2,
        y: this.tile_size * a[0] + this.tile_size / 2,
      };
    };

    this.update_animation = function () {
      if (!paused) {
        for (const i in this.data.foreground) {
          this.data.foreground[i].update_animation();
        }
      }
    };

    this.update = function () {
      if (!paused) {
        if (saveState.infiniteModeActive) {
          this.streamNearbyInfiniteChunks();
        }
        for (const i in this.data.foreground) {
          this.data.foreground[i].update();
        }
      }
    };
  }

  /* </Map class> */

  /* <Minimap class (Locks zoom & pan in Infinite Mode so on-the-fly chunk edges are never visible)> */

  function Minimap(
    this: any,
    mapRef: any,
    colors: Record<string | number, string>
  ) {
    const width = 188,
      height = 188;

    this.map = mapRef;
    this.offset = { x: 32, y: 32 };
    const mini = document.createElement("div");
    mini.style.width = 32 + "px";
    mini.style.height = 32 + "px";
    mini.style.borderRadius = 5 + "px";
    mini.style.position = "absolute";
    mini.style.zIndex = "2";
    mini.style.cursor = "pointer";
    mini.style.backgroundImage = "url(" + link + ")";
    mini.style.backgroundPosition = "-160px -128px";
    mini.style.backgroundSize = "256px 256px";

    const canvas = document.createElement("canvas");
    const mctx = canvas.getContext("2d")!;
    canvas.width = width;
    canvas.height = height;
    canvas.style.width = width + "px";
    canvas.style.background = "rgba(0,0,0,0.5)";
    canvas.style.height = height + "px";
    canvas.style.borderRadius = 5 + "px";
    canvas.style.border = "1px solid #000";
    canvas.style.zIndex = "1";
    canvas.style.position = "absolute";

    this.reset_layout = function () {
      mini.style.left = W - 72 + "px";
      mini.style.top = "40px";
      canvas.style.left = W - 228 + "px";
      canvas.style.top = "40px";
    };
    this.reset_layout();

    const self = this;

    mini.addEventListener("click", function () {
      if (canvas.parentNode !== stage) stage.appendChild(canvas);
      else stage.removeChild(canvas);

      self.reposition();
    });

    let drag = false,
      map_translate = false,
      map_zoom = false,
      map_pivot: any,
      start_offset = { x: 32, y: 32 },
      start_size = 4,
      tile_size = 4;

    this.reposition = function () {
      if (saveState.infiniteModeActive) {
        tile_size = 4;
        start_size = 4;
      }
      const f = tile_size / self.map.tile_size;
      self.offset.x = -mage.pos.x * f + width / 2;
      self.offset.y = -mage.pos.y * f + height / 2;
      start_offset.x = self.offset.x;
      start_offset.y = self.offset.y;
    };

    const start = function (e: TouchEvent) {
      if (e.target === mini) {
        drag = true;
      } else if (e.target === canvas) {
        // In Infinite Mode, zooming and panning the minimap are disabled
        // so players never see beyond the active generated horizon!
        if (saveState.infiniteModeActive) return;

        if (e.targetTouches.length === 1) {
          map_translate = true;
          const pt = to_virtual_coords(
            e.targetTouches[0].clientX,
            e.targetTouches[0].clientY
          );
          map_pivot = {
            x: pt.x,
            y: pt.y,
          };
        } else if (e.targetTouches.length === 2) {
          if (map_translate) {
            map_translate = false;
            start_offset.x = self.offset.x;
            start_offset.y = self.offset.y;
            drawMinimap();
          }
          map_zoom = true;
          const pt1 = to_virtual_coords(
            e.targetTouches[0].clientX,
            e.targetTouches[0].clientY
          );
          const pt2 = to_virtual_coords(
            e.targetTouches[1].clientX,
            e.targetTouches[1].clientY
          );
          const x1 = pt1.x,
            y1 = pt1.y,
            x2 = pt2.x,
            y2 = pt2.y;
          map_pivot = {
            x: x1 + (x2 - x1) / 2 - parseInt(canvas.style.left),
            y: y1 + (y2 - y1) / 2 - parseInt(canvas.style.top),
            l: Math.sqrt(Math.pow(y2 - y1, 2) + Math.pow(x2 - x1, 2)),
          };
        }
      }
    };

    const move = function (e: TouchEvent) {
      if (!e.targetTouches || !e.targetTouches.length) return;
      const pt1 = to_virtual_coords(
        e.targetTouches[0].clientX,
        e.targetTouches[0].clientY
      );
      const x = pt1.x,
        y = pt1.y;
      if (drag && e.target === mini) {
        const tx = x - 16,
          ty = y - 16;
        mini.style.left = tx + "px";
        mini.style.top = ty + "px";
        canvas.style.left = tx - width + 32 + "px";
        canvas.style.top = ty + "px";
      } else if (!saveState.infiniteModeActive && map_translate) {
        self.offset.x = start_offset.x + x - map_pivot.x;
        self.offset.y = start_offset.y + y - map_pivot.y;
        drawMinimap();
      } else if (
        !saveState.infiniteModeActive &&
        map_zoom &&
        e.targetTouches.length >= 2
      ) {
        const pt2 = to_virtual_coords(
          e.targetTouches[1].clientX,
          e.targetTouches[1].clientY
        );
        const x2 = pt2.x,
          y2 = pt2.y;
        const l = Math.sqrt(Math.pow(y2 - y, 2) + Math.pow(x2 - x, 2));
        const f = l / map_pivot.l;
        tile_size = f * start_size;
        self.offset.x =
          start_offset.x - (f - 1) * (map_pivot.x - start_offset.x);
        self.offset.y =
          start_offset.y - (f - 1) * (map_pivot.y - start_offset.y);

        drawMinimap();
      }
    };

    const stop = function (e: TouchEvent) {
      drag = false;
      if (map_translate && e.target === canvas) {
        map_translate = false;
        start_offset.x = self.offset.x;
        start_offset.y = self.offset.y;
      }
      if (map_zoom && e.target === canvas) {
        map_translate = false;
        map_zoom = false;
        start_size = tile_size;
        start_offset.x = self.offset.x;
        start_offset.y = self.offset.y;
      }
    };

    const img = new Image();
    let img_width = 0,
      img_height = 0;

    this.create = function () {
      if (saveState.infiniteModeActive) {
        tile_size = 4;
        start_size = 4;
        return;
      }
      const h = self.map.tile_size * self.map.data.background.length;
      const w = self.map.tile_size * self.map.data.background[0].length;
      img_width = w;
      img_height = h;
      const offC = document.createElement("canvas");
      offC.width = w;
      offC.height = h;
      const offCtx = offC.getContext("2d")!;
      for (const y in self.map.data.background) {
        for (const x in self.map.data.background[y]) {
          const id = self.map.data.background[y][x];
          offCtx.fillStyle = colors[id] ? colors[id] : "rgba(0,0,0,0)";
          offCtx.fillRect(
            Number(x) * self.map.tile_size,
            Number(y) * self.map.tile_size,
            self.map.tile_size,
            self.map.tile_size
          );
        }
      }
      img.src = offC.toDataURL("image/png");
    };

    this.create();

    const drawMinimap = function () {
      if (saveState.infiniteModeActive) {
        tile_size = 4;
        const f = tile_size / self.map.tile_size;
        self.offset.x = -mage.pos.x * f + width / 2;
        self.offset.y = -mage.pos.y * f + height / 2;
      }

      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.clearRect(0, 0, canvas.width, canvas.height);
      mctx.translate(self.offset.x, self.offset.y);

      const f = tile_size / self.map.tile_size;

      if (saveState.infiniteModeActive) {
        const pTileX = Math.floor(mage.pos.x / self.map.tile_size);
        const pTileY = Math.floor(mage.pos.y / self.map.tile_size);
        const radiusTiles = Math.ceil(width / tile_size / 2) + 2;
        for (let ty = pTileY - radiusTiles; ty <= pTileY + radiusTiles; ty++) {
          for (let tx = pTileX - radiusTiles; tx <= pTileX + radiusTiles; tx++) {
            const tid = self.map.get_tile(tx, ty);
            if (tid && colors[tid]) {
              mctx.fillStyle = colors[tid];
              mctx.fillRect(
                tx * tile_size,
                ty * tile_size,
                tile_size,
                tile_size
              );
            }
          }
        }
      } else if (img.complete && img.naturalWidth > 0) {
        mctx.drawImage(img, 0, 0, f * img_width, f * img_height);
      }

      for (const i in self.map.data.foreground) {
        if (self.map.data.foreground[i] instanceof Mage) {
          const m: any = self.map.data.foreground[i];
          mctx.fillStyle = colors.mage ? colors.mage : "rgba(0,0,0,0)";
          mctx.beginPath();
          mctx.arc(m.pos.x * f, m.pos.y * f, tile_size / 2, 0, 2 * Math.PI);
          mctx.closePath();
          mctx.fill();
        }
      }

      for (const i in self.map.data.foreground) {
        if (self.map.data.foreground[i] instanceof MageBullet) {
          const bullet: any = self.map.data.foreground[i];
          mctx.fillStyle = colors.bullet ? colors.bullet : "rgba(0,0,0,0)";
          mctx.beginPath();
          mctx.arc(
            bullet.pos.x * f,
            bullet.pos.y * f,
            tile_size / 2,
            0,
            2 * Math.PI
          );
          mctx.closePath();
          mctx.fill();
        }
      }

      for (const i in self.map.data.foreground) {
        if (self.map.data.foreground[i] instanceof Enemy) {
          const enemy: any = self.map.data.foreground[i];
          mctx.fillStyle = colors.enemy ? colors.enemy : "rgba(0,0,0,0)";
          mctx.beginPath();
          mctx.arc(
            enemy.pos.x * f,
            enemy.pos.y * f,
            tile_size / 2,
            0,
            2 * Math.PI
          );
          mctx.closePath();
          mctx.fill();
        }
      }

      for (const i in self.map.data.foreground) {
        if (self.map.data.foreground[i] instanceof Coin) {
          const coin: any = self.map.data.foreground[i];
          mctx.fillStyle = colors.coin ? colors.coin : "rgba(0,0,0,0)";
          mctx.beginPath();
          mctx.arc(
            coin.coords.x * f,
            coin.coords.y * f,
            tile_size / 2,
            0,
            2 * Math.PI
          );
          mctx.closePath();
          mctx.fill();
        }
      }
    };

    document.addEventListener("touchstart", start, { passive: true });
    document.addEventListener("touchmove", move, { passive: true });
    document.addEventListener("touchend", stop, { passive: true });
    document.addEventListener("touchcancel", stop, { passive: true });
    stage.appendChild(mini);

    this.draw = function () {
      if (canvas.parentNode === stage) drawMinimap();
    };
  }

  /* </Minimap class> */

  /* <Controls class (Single click under ? toggles move buttons; Double click resets buttons to default)> */

  function Joystick(this: any) {
    let left_div: HTMLDivElement,
      right_div: HTMLDivElement,
      jump_div: HTMLDivElement,
      shoot_div: HTMLDivElement,
      change_div: HTMLDivElement,
      pos: Record<string, any>,
      divs: HTMLDivElement[];

    this.left = false;
    this.right = false;
    this.jump = false;
    this.shoot = false;
    this.drag = false;

    const self = this;

    const apply_design = function (e: HTMLElement, s: Record<string, string>) {
      for (const i in s) (e.style as any)[i] = s[i];
    };

    this.reset_layout = function () {
      if (!divs) return;
      const layout: Record<string, { x: string; y: string }> = {
        left: { x: "55px", y: H - 40 + "px" },
        right: { x: "145px", y: H - 40 + "px" },
        jump: { x: W - 45 + "px", y: H - 40 + "px" },
        shoot: { x: W - 45 + "px", y: H - 100 + "px" },
      };
      for (const i in divs) {
        const name = divs[i].getAttribute("name")!;
        const savedPos = saveState.customControls?.[name];
        if (savedPos) {
          divs[i].style.left = Math.round(savedPos.xRatio * W) + "px";
          divs[i].style.top = Math.round(savedPos.yRatio * H) + "px";
        } else {
          divs[i].style.left = layout[name].x;
          divs[i].style.top = layout[name].y;
        }
      }
    };

    const is_targeted = function (elem: any, target: any): boolean {
      return elem
        ? elem === target || is_targeted(elem.parentNode, target)
        : false;
    };

    const make_draggable = function (elem: HTMLElement) {
      elem.style.transform = "translate(-50%, -50%)";
      elem.style.position = "absolute";

      const updateElemPosition = (clientX: number, clientY: number) => {
        const pt = to_virtual_coords(clientX, clientY);
        elem.style.left = pt.x + "px";
        elem.style.top = pt.y + "px";
        const name = elem.getAttribute("name");
        if (name) {
          saveState.customControls = saveState.customControls || {};
          saveState.customControls[name] = {
            xRatio: pt.x / W,
            yRatio: pt.y / H,
          };
          persistProgress();
        }
      };

      window.addEventListener(
        "touchmove",
        function (e: TouchEvent) {
          if (self.drag && is_targeted(e.target, elem)) {
            updateElemPosition(
              e.targetTouches[0].clientX,
              e.targetTouches[0].clientY
            );
          }
        },
        { passive: true }
      );

      let draggingMouse = false;
      elem.addEventListener("mousedown", function () {
        if (self.drag) draggingMouse = true;
      });
      window.addEventListener("mousemove", function (e: MouseEvent) {
        if (self.drag && draggingMouse) {
          updateElemPosition(e.clientX, e.clientY);
        }
      });
      window.addEventListener("mouseup", function () {
        draggingMouse = false;
      });
    };

    const setupJoystick = function () {
      left_div = document.createElement("div");
      right_div = document.createElement("div");
      jump_div = document.createElement("div");
      shoot_div = document.createElement("div");
      change_div = document.createElement("div");

      left_div.setAttribute("name", "left");
      right_div.setAttribute("name", "right");
      jump_div.setAttribute("name", "jump");
      shoot_div.setAttribute("name", "shoot");
      change_div.setAttribute("name", "change");

      divs = [left_div, right_div, jump_div, shoot_div];

      pos = {
        left: {
          x: "55px",
          y: H - 40 + "px",
          w: 80,
          h: 50,
          svg:
            "<svg width='80'height='50'" +
            "style='background:rgba(0,0,0,0);'><path fill='rgba(0,0,0,0.6)' d='" +
            "M22 25 l15 -15 l0 10 l20 0 l0 10 l-20 0 l0 10 z'></path></svg>",
        },
        right: {
          x: "145px",
          y: H - 40 + "px",
          w: 80,
          h: 50,
          svg:
            "<svg width='80'height='50'" +
            "style='background:rgba(0,0,0,0);'><path fill='rgba(0,0,0,0.6)' d='" +
            "M58 25 l-15 -15 l0 10 l-20 0 l0 10 l20 0 l0 10 z'></path></svg>",
        },
        jump: {
          x: W - 45 + "px",
          y: H - 40 + "px",
          w: 50,
          h: 50,
          svg:
            "<svg width='50'height='50'" +
            "style='background:rgba(0,0,0,0);'><path fill='rgba(0,0,0,0.6)' d='" +
            "M25 10 l15 15 l-10 0 l0 15 l-10 0 l0 -15 l-10 0 z'></path></svg>",
        },
        shoot: {
          x: W - 45 + "px",
          y: H - 100 + "px",
          w: 50,
          h: 50,
          svg:
            "<svg width='50'height='50'" +
            "style='background:rgba(0,0,0,0);'><circle fill='rgba(128,0,255,0.6)'" +
            " cx='25' cy='25', r='15'></circle></svg>",
        },
      };

      for (const i in divs) {
        const name = divs[i].getAttribute("name")!;
        const p = pos[name];
        const savedPos = saveState.customControls?.[name];
        apply_design(divs[i], {
          background: "rgba(255,255,255,0.3)",
          position: "absolute",
          left: savedPos ? Math.round(savedPos.xRatio * W) + "px" : p.x,
          top: savedPos ? Math.round(savedPos.yRatio * H) + "px" : p.y,
          width: p.w + "px",
          height: p.h + "px",
          borderRadius: "10px",
          border: "1px solid black",
          cursor: "pointer",
        });

        divs[i].innerHTML = p.svg;
        stage.appendChild(divs[i]);

        make_draggable(divs[i]);
      }

      const resetControlsToDefault = () => {
        delete saveState.customControls;
        persistProgress();
        self.drag = false;
        resume();
        change_div.style.background = "#000";
        for (const i in divs) {
          divs[i].style.background = "rgba(255,255,255,0.3)";
        }
        self.reset_layout();
        toast.makeToast("Buttons reset to default positions!", 1500);
      };

      let lastChangeTapTime = 0;

      const change_func = function (e: MouseEvent) {
        if (is_targeted(e.target, change_div)) {
          const nowTs = Date.now();
          // Double-click / double-tap detection (within 350ms) resets buttons to default!
          if (nowTs - lastChangeTapTime < 350) {
            lastChangeTapTime = 0;
            resetControlsToDefault();
            return;
          }
          lastChangeTapTime = nowTs;

          self.drag = !self.drag;
          const color = change_div.style.background;
          if (color === "rgb(0, 0, 0)") {
            pause();
            toast.makeToast(
              "Drag buttons to move (Double-click to reset default)",
              2000
            );
            change_div.style.background = "#fff";
            for (const i in divs) divs[i].style.background = "red";
          } else {
            resume();
            change_div.style.background = "#000";
            for (const i in divs)
              divs[i].style.background = "rgba(255,255,255,0.3)";
          }
        }
      };

      const start = function (e: TouchEvent) {
        const trues: string[] = [];

        for (let i = 0; i < e.touches.length; i++) {
          const x = e.touches[i].clientX;
          const y = e.touches[i].clientY;
          const elems = document.elementsFromPoint(x, y);
          for (let j = 0; j < elems.length; j++) {
            const elem = elems[j];
            const name = elem.getAttribute("name");
            if (name !== null && !self.drag && name !== "change") {
              self[name] = true;
              trues.push(name);
            }
          }
        }

        for (let k = 0; k < divs.length; k++) {
          const elem = divs[k];
          const name = elem.getAttribute("name")!;
          if (!trues.includes(name)) self[name] = false;
        }
      };

      let mouse_down_name: string | null = null;
      const on_mouse_down = function (e: MouseEvent) {
        for (let k = 0; k < divs.length; k++) {
          if (is_targeted(e.target, divs[k]) && !self.drag) {
            const name = divs[k].getAttribute("name")!;
            self[name] = true;
            mouse_down_name = name;
          }
        }
      };
      const on_mouse_up = function () {
        if (mouse_down_name) {
          self[mouse_down_name] = false;
          mouse_down_name = null;
        }
      };

      window.addEventListener("click", change_func);
      window.addEventListener("touchstart", start, { passive: true });
      window.addEventListener("touchmove", start, { passive: true });
      window.addEventListener("touchend", start, { passive: true });
      window.addEventListener("touchcancel", start, { passive: true });
      window.addEventListener("mousedown", on_mouse_down);
      window.addEventListener("mouseup", on_mouse_up);

      stage.appendChild(change_div);

      change_div.style.width = "32px";
      change_div.style.height = "32px";
      change_div.style.position = "absolute";
      change_div.style.right = "5px";
      change_div.style.top = "80px";
      change_div.style.background = "#000";
      change_div.style.borderRadius = "10px";
      change_div.style.border = "1px solid white";
      change_div.style.cursor = "pointer";
    };

    setupJoystick();
  }

  /* </Controls class> */

  /* <Class functions> */

  const spawn_enemies = function (v: number | number[]) {
    const indices: [number, number][] = [];
    const m = map.data.background;
    if (!(v instanceof Array)) {
      for (const y in m) {
        for (const x in m[y]) {
          const ny = parseInt(y) + 1;
          if (m[ny] && m[y][x] == 0 && (m[ny][x] == 1 || m[ny][x] == 6)) {
            indices.push([parseInt(x), ny - 1]);
          }
        }
      }

      for (let i = 0; i < v; i++) {
        if (indices.length > 0) {
          const pos = choice(indices);
          enemies.push(new (Enemy as any)(pos[0], pos[1], false));
        }
      }
      // Spawn 1 Stage Boss in Campaign levels on a valid platform
      if (indices.length > 0) {
        const bossPos = indices[Math.floor(indices.length * 0.75)];
        enemies.push(new (Enemy as any)(bossPos[0], bossPos[1], true));
      }
    } else {
      for (const y in m) {
        for (const x in m[y]) {
          if (m[y][x] == map.enemy_tile) {
            indices.push([parseInt(x), parseInt(y)]);
          }
        }
      }

      for (let idx = 0; idx < indices.length; idx++) {
        const isStageBoss = idx === indices.length - 1 && indices.length > 1;
        enemies.push(
          new (Enemy as any)(indices[idx][0], indices[idx][1], isStageBoss)
        );
      }
    }
  };

  const seedCampaignSecretBricks = function (bg: string[]) {
    const candidates: [number, number][] = [];
    for (let y = 2; y < bg.length - 2; y++) {
      const row = bg[y];
      for (let x = 2; x < row.length - 2; x++) {
        if (
          row[x] === "1" &&
          (row[x - 1] === "0" || row[x + 1] === "0") &&
          bg[y - 1][x] === "1"
        ) {
          candidates.push([x, y]);
        }
      }
    }
    const step = Math.max(1, Math.floor(candidates.length / 4));
    let placed = 0;
    for (let i = step; i < candidates.length && placed < 3; i += step) {
      const [sx, sy] = candidates[i];
      const r = bg[sy];
      bg[sy] = r.slice(0, sx) + "6" + r.slice(sx + 1);
      placed++;
    }
  };

  const spawn_coins = function (k: number) {
    if (saveState.infiniteModeActive) return;
    for (let j = 0; j < k; j++) {
      let x = 0,
        y = 0,
        i = 0;
      do {
        i++;
        x = Math.floor(Math.random() * map.data.background[0].length);
        y = Math.floor(Math.random() * map.data.background.length);
      } while (
        i < 1e3 &&
        map.data.solid_tiles.includes(parseInt(map.get_tile(x, y)))
      );
      const coin = new (Coin as any)(x, y);
      coin.set_cycle(data.coin.idle, 150 + Math.floor(Math.random() * 50));
      map.data.foreground[coin.id] = coin;
      coins.push(coin);
    }
  };

  const spawnCoinAtTile = function (tx: number, ty: number) {
    const coin = new (Coin as any)(tx, ty);
    coin.set_cycle(data.coin.idle, 150 + Math.floor(Math.random() * 50));
    map.data.foreground[coin.id] = coin;
    coins.push(coin);
  };

  const delete_all_coins = function () {
    for (const i in coins) {
      delete coins[i].interval;
      delete map.data.foreground[coins[i].id];
    }
    coins = [];
  };

  const delete_all_bullets = function () {
    for (const i in mage_bullets) {
      delete mage_bullets[i].interval;
      delete map.data.foreground[mage_bullets[i].id];
    }
    mage_bullets = [];
  };

  const delete_all_enemies = function () {
    for (const i in enemies) {
      delete enemies[i].interval;
      delete map.data.foreground[enemies[i].id];
    }
    enemies = [];
  };

  const delete_all_powerups = function () {
    for (const i in powerups) {
      delete map.data.foreground[powerups[i].id];
    }
    powerups = [];
  };

  /* </Class functions> */

  /* <Helper Functions> */

  const pause = function () {
    paused = true;
  };

  const resume = function () {
    paused = false;
  };

  const equals = function (c: any, a: any) {
    if (!a || !c) return false;
    for (const i in c) {
      for (const j in c[i]) {
        if (c[i][j] !== a[1][i][j]) return false;
      }
    }
    return true;
  };

  /* <Camera focus> */

  const handle_mage_at_screen_edges = function () {
    const map_pos = map.data.foreground.mage.pos;
    const screen = {
      x: map_pos.x + map.offset.x,
      y: map_pos.y + map.offset.y,
    };
    const border = { x: 1e3, y: 1e3 };
    if (border.x > W / 2 - 50) border.x = W / 2 - 50;
    if (border.y > H / 3) border.y = H / 3;
    if (screen.x < border.x) map.offset.x += border.x - screen.x;
    if (screen.x > W - border.x) map.offset.x += W - border.x - screen.x;
    if (screen.y < border.y) map.offset.y += border.y - screen.y;
    if (screen.y > H - border.y) map.offset.y += H - border.y - screen.y;
  };

  /* </Camera focus> */

  /* <Block effects> */

  const block_collisions = function (
    pos: { x: number; y: number },
    size: number
  ) {
    const idx = get_indices(pos, size);
    const tiles: [number, number][] = [
      [idx.t, idx.r],
      [idx.t, idx.l],
      [idx.b, idx.r],
      [idx.b, idx.l],
      [idx.bb, idx.l],
      [idx.bb, idx.r],
    ];
    const coords = [
      map.get_coords(tiles[0]),
      map.get_coords(tiles[1]),
      map.get_coords(tiles[2]),
      map.get_coords(tiles[3]),
      map.get_coords(tiles[4]),
      map.get_coords(tiles[5]),
    ];
    const collisions: Record<string, boolean> = {};

    for (const k in coords) {
      const i = Number(k);
      const cs = coords[i];
      const index = get_index(cs);
      const tile_data = map.get_tile(index[0], index[1]);
      const d = mage.size / 2 + map.tile_size / 2;
      const dx = pos.x - cs.x;
      const dy = pos.y - cs.y;

      if (map.data.solid_tiles.includes(parseInt(tile_data))) {
        const vy = dy > 0 ? d - dy : -d - dy;
        const vx = dx > 0 ? d - dx : -d - dx;
        if (Math.abs(dx) > Math.abs(dy)) {
          pos.x += vx;
        } else {
          pos.y += vy;
        }
        collisions.tr = Boolean(i == 0 || collisions.tr);
        collisions.tl = Boolean(i == 1 || collisions.tl);
        collisions.br = Boolean(i == 2 || collisions.br);
        collisions.bl = Boolean(i == 3 || collisions.bl);
        collisions.bbr = Boolean(i == 4 || collisions.bbr);
        collisions.bbl = Boolean(i == 5 || collisions.bbl);
      }
    }

    return collisions;
  };

  /* </Block effects> */

  /* <Mage - Block collision> */

  const handle_mage_collisions = function () {
    const idx = get_indices(mage.pos, mage.size);

    const tiles: [number, number][] = [
      [idx.t, idx.r],
      [idx.t, idx.l],
      [idx.b, idx.r],
      [idx.b, idx.l],
      [idx.bb, idx.l],
      [idx.bb, idx.r],
    ];
    const coords = [
      map.get_coords(tiles[0]),
      map.get_coords(tiles[1]),
      map.get_coords(tiles[2]),
      map.get_coords(tiles[3]),
      map.get_coords(tiles[4]),
      map.get_coords(tiles[5]),
    ];
    const collisions: Record<string, any> = {};

    const effects: any[] = [];

    for (const i in coords) {
      const cs = coords[i];
      const index = get_index(cs);
      const tile_data = map.get_tile(index[0], index[1]);
      const d = mage.size / 2 + map.tile_size / 2;
      const dx = mage.pos.x - cs.x;
      const dy = mage.pos.y - cs.y;

      if (map.data.solid_tiles.includes(parseInt(tile_data))) {
        const vy = dy > 0 ? d - dy : -d - dy;
        const vx = dx > 0 ? d - dx : -d - dx;
        if (Math.abs(dx) > Math.abs(dy)) {
          mage.pos.x += vx;
          collisions.x = dx > 0 ? "l" : "r";
        } else {
          mage.pos.y += vy;
          collisions.y = dy > 0 ? "t" : "b";
        }
      }

      if (!effects.includes(tile_data)) effects.push(tile_data);
    }

    const on_ground = collisions.y == "b";
    const head_bump = collisions.y == "t" && collisions.x == null;
    let on_wall: any = collisions.x && collisions.y != "b";
    on_wall = on_wall ? collisions.x : false;

    if (on_ground) {
      mage.vel.y = 0;
      mage.on_ground = true;
      mage.at_wall = false;
    } else {
      mage.on_ground = false;
    }

    if (head_bump) mage.vel.y = 0;

    if (on_wall && mage.vel.y > 0) {
      mage.vel.y *= 0.6;
      if (mage.vel.y === 0.5) mage.vel.y = 0.49;
      mage.at_wall = on_wall;
    } else {
      mage.at_wall = false;
    }

    for (const i in effects) {
      const eff = effects[i];
      if (eff != map.enemy_tile && map.data.tiles[eff]) {
        map.data.tiles[eff][1]();
      }
    }

    return collisions;
  };

  /* </Mage - Block collision> */

  /* <Mage - Coin & Power-Up collision (Supports 2x Coin Magnet pull)> */

  const handle_mage_coins_collisions = function () {
    const mage_pos = get_index(mage.pos);
    const magnetOn = isPowerUpActive("magnet");
    const gainPerCoin = magnetOn ? 2 : 1;

    for (let i = coins.length - 1; i >= 0; i--) {
      const cObj = coins[i];

      // If 2x Coin Magnet is active, pull nearby coins within 165px straight toward Huck
      if (magnetOn && !paused) {
        const dx = mage.pos.x - cObj.coords.x;
        const dy = mage.pos.y - cObj.coords.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < 165 && dist > 4) {
          cObj.coords.x += (dx / dist) * 5.5;
          cObj.coords.y += (dy / dist) * 5.5;
          cObj.pos.x = Math.floor(cObj.coords.x / map.tile_size);
          cObj.pos.y = Math.floor(cObj.coords.y / map.tile_size);
        }
      }

      const coin_pos = [cObj.pos.x, cObj.pos.y];
      if (coin_pos[0] === mage_pos[0] && coin_pos[1] === mage_pos[1]) {
        coin_counter += gainPerCoin;
        sound.playCoin();
        updateCoinDisplay();
        delete map.data.foreground[cObj.id];
        delete cObj.interval;
        coins.splice(i, 1);
        spawn_coins(1);
        break;
      }
    }

    // Check Power-Up pickups
    for (let i = powerups.length - 1; i >= 0; i--) {
      const pObj = powerups[i];
      const dx = Math.abs(mage.pos.x - pObj.pos.x);
      const dy = Math.abs(mage.pos.y - pObj.pos.y);
      if (dx < 24 && dy < 24) {
        activePowerUp = {
          type: pObj.type,
          expiresAt: Date.now() + 10000,
        };
        sound.playPowerUp();
        delete map.data.foreground[pObj.id];
        powerups.splice(i, 1);
        const label =
          pObj.type === "magnet"
            ? "2X COIN MAGNET (10s)!"
            : pObj.type === "rapid"
              ? "RAPID FIRE + FREE PWR (10s)!"
              : "LAVA & ENEMY SHIELD (10s)!";
        toast.makeToast("POWER-UP: " + label, 1800);
      }
    }
  };

  /* </Mage - Coin & Power-Up collision> */

  /* <Projectile collision (Normal hero takes 2 hits per enemy; unlocked skins take 1 hit per enemy; breaks Secret Treasure Bricks)> */

  const handle_bullet_collision = function () {
    for (let i = mage_bullets.length - 1; i >= 0; i--) {
      const m = mage_bullets[i];
      if (!m) continue;
      const index = get_index(m.pos);
      const ix = index[0],
        iy = index[1];

      const hitTile = parseInt(map.get_tile(ix, iy));

      /* Secret Cracked Treasure Brick (Tile 6) shatters when hit by fireball! */
      if (Math.abs(hitTile) === 6) {
        map.breakSecretTile(ix, iy);
        sound.playBreakBrick();
        saveState.secretsFound = (saveState.secretsFound || 0) + 1;
        coin_counter += 8;
        updateCoinDisplay();
        spawnCoinAtTile(ix, iy);
        const pDrop = new (PowerUp as any)(
          (ix + 0.5) * map.tile_size,
          (iy + 0.5) * map.tile_size
        );
        powerups.push(pDrop);
        toast.makeToast("SECRET TREASURE WALL! +8 COINS & POWER-UP!", 1800);

        delete m.interval;
        delete map.data.foreground[m.id];
        mage_bullets.splice(i, 1);
        return;
      }

      /* Solid wall collisions */
      if (map.data.solid_tiles.includes(hitTile)) {
        delete m.interval;
        delete map.data.foreground[m.id];
        mage_bullets.splice(i, 1);
        return;
      }

      /* coin collision */
      for (let j = 0; j < coins.length; j++) {
        if (coins[j].pos.x === ix && coins[j].pos.y === iy) {
          coin_counter += isPowerUpActive("magnet") ? 2 : 1;
          sound.playCoin();
          updateCoinDisplay();
          delete map.data.foreground[coins[j].id];
          delete coins[j].interval;
          coins.splice(j, 1);
          spawn_coins(1);
          break;
        }
      }

      /* enemy & boss collision: 2 hits to destroy normal enemy on starter skin, 1 hit on unlocked skins */
      for (let j = enemies.length - 1; j >= 0; j--) {
        const e = enemies[j];
        const e_pos = get_index(e.pos);
        if (ix === e_pos[0] && iy === e_pos[1]) {
          e.hp -= m.damage;
          m.pierceLeft = (m.pierceLeft || 1) - 1;

          if (m.pierceLeft <= 0) {
            delete m.interval;
            delete map.data.foreground[m.id];
            mage_bullets.splice(i, 1);
          }

          if (e.hp <= 0) {
            const killedBoss = Boolean(e.isBoss);
            const dropX = e.pos.x;
            const dropY = e.pos.y;
            delete map.data.foreground[enemies[j].id];
            delete enemies[j].interval;
            enemies.splice(j, 1);

            saveState.totalKills++;

            if (killedBoss) {
              saveState.bossesDefeated = (saveState.bossesDefeated || 0) + 1;
              coin_counter += 25;
              sound.playBossKill();
              updateCoinDisplay();
              // Boss drops a physical coin shower + guaranteed Power-Up
              for (let ox = -1; ox <= 1; ox++) {
                spawnCoinAtTile(e_pos[0] + ox, e_pos[1]);
              }
              powerups.push(new (PowerUp as any)(dropX, dropY));
              toast.makeToast("BOSS DEFEATED! +25 BONUS COINS!", 2000);
            } else {
              sound.playEnemyKill();
              // 35% chance for normal enemies to drop a Retro Power-Up
              if (Math.random() < 0.35) {
                powerups.push(new (PowerUp as any)(dropX, dropY));
              }
              persistProgress();
            }
          } else {
            sound.playHit();
          }
          return;
        }
      }
    }
  };

  /* </Projectile collision> */

  /* <Enemy collision> */

  const handle_enemy_collision = function () {
    for (let i = enemies.length - 1; i >= 0; i--) {
      const e = enemies[i],
        e_pos = get_index(e.pos),
        m_pos = get_index(mage.pos);
      if (
        e_pos[0] == m_pos[0] &&
        e_pos[1] == m_pos[1] &&
        !mage.invincible &&
        !isPowerUpActive("shield") &&
        !paused
      ) {
        sound.playHit();
        health--;
        update_stats();
        toast.makeToast(
          "Hit! Heart Armor: " + Math.max(0, health) + "/" + max_health + " HP"
        );
        mage.invincible = true;
        setTimeout(function () {
          mage.invincible = false;
        }, 1000);
        break;
      }
    }
  };

  /* </Enemy collision> */

  const get_index = function (pos: { x: number; y: number }): [number, number] {
    const y = Math.floor(pos.y / map.tile_size);
    const x = Math.floor(pos.x / map.tile_size);
    return [x, y];
  };

  const get_indices = function (pos: { x: number; y: number }, size: number) {
    const t = Math.floor((pos.y - size / 2) / map.tile_size);
    const l = Math.floor((pos.x - size / 2) / map.tile_size);
    const b = Math.floor((pos.y + size / 2 - 1) / map.tile_size);
    const r = Math.floor((pos.x + size / 2 - 1) / map.tile_size);
    const bb = Math.floor((pos.y + size / 2) / map.tile_size);

    return {
      t: t,
      l: l,
      b: b,
      r: r,
      bb: bb,
    };
  };

  const choice = function <T>(a: T[]): T {
    return a[Math.floor(a.length * Math.random())];
  };

  const get_id = function () {
    let i = 1;
    while (map.data.foreground[i] !== undefined) {
      i++;
    }
    return i;
  };

  /* <Keyboard controls> */

  let left_key_down = false;
  let right_key_down = false;
  let up_key_down = false;
  let space_key_down = false;

  const handle_keyboard = function (_mage: any) {
    let dx: number | undefined,
      dy: number | undefined,
      shooting: boolean | undefined;
    if (right_key_down) dx = 1;
    if (left_key_down) dx = -1;
    if (up_key_down) dy = -1;
    if (space_key_down) shooting = true;

    return { dx: dx, dy: dy, shooting: shooting };
  };

  const on_viewport_change = function () {
    const prevW = W,
      prevH = H;
    compute_viewport();
    if (c) {
      c.width = W;
      c.height = H;
      c.style.width = W + "px";
      c.style.height = H + "px";
    }
    if (prevW !== W || prevH !== H) {
      if (joystick && joystick.reset_layout) joystick.reset_layout();
      if (minimap && minimap.reset_layout) minimap.reset_layout();
    }
    if (map && map.data && map.data.foreground && map.data.foreground.mage) {
      handle_mage_at_screen_edges();
    }
  };

  const onKeyDown = function (e: KeyboardEvent) {
    if (e.keyCode == 37 || e.keyCode == 65) left_key_down = true;
    if (e.keyCode == 38 || e.keyCode == 87) up_key_down = true;
    if (e.keyCode == 39 || e.keyCode == 68) right_key_down = true;
    if (e.keyCode == 32) space_key_down = true;
  };

  const onKeyUp = function (e: KeyboardEvent) {
    if (e.keyCode == 37 || e.keyCode == 65) left_key_down = false;
    if (e.keyCode == 38 || e.keyCode == 87) up_key_down = false;
    if (e.keyCode == 39 || e.keyCode == 68) right_key_down = false;
    if (e.keyCode == 32) space_key_down = false;
    handle_keyboard(mage);
  };

  const onResize = function () {
    on_viewport_change();
    setTimeout(on_viewport_change, 100);
    setTimeout(on_viewport_change, 350);
  };

  const add_event_listeners = function () {
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
  };

  /* </Keyboard controls> */

  /* <Map initialization> */

  const init_map = function (mapInstance: any) {
    mapInstance.data.foreground.mage = mage;
    mapInstance.data.colors = serverData.mapColors;

    const p = serverData.tilePatterns;
    mapInstance.data.tiles = [
      [p[0], function () {}],
      [p[1], function () {}],
      [
        p[2],
        function () {
          sound.playPortal();
          load_level(level + 1);
        },
      ],
      [
        p[3],
        function () {
          const l = level;
          load_level(level - 1);
          if (l === level + 1) {
            const endPos = data.levels[level - 1].end;
            if (endPos) {
              mage.pos.x = (endPos.x + 0.5) * mapInstance.tile_size;
              mage.pos.y = (endPos.y + 0.5) * mapInstance.tile_size;
            }
          }
        },
      ],
      [
        p[4],
        function () {
          sound.playPortal();
          mage.pos.x = 32 * mapInstance.tile_size;
          mage.pos.y = 43 * mapInstance.tile_size;
        },
      ],
      [
        p[5],
        function () {
          if (isPowerUpActive("shield")) return;
          sound.playHit();
          health--;
          update_stats();
          if (saveState.infiniteModeActive) {
            mage.pos.x = 7.5 * mapInstance.tile_size;
            mage.pos.y = 8.5 * mapInstance.tile_size;
          } else {
            const curLvl = data.levels[level - 1] || {
              start: { x: 7.5, y: 43 },
            };
            mage.pos.x = (curLvl.start.x + 0.5) * mapInstance.tile_size;
            mage.pos.y = (curLvl.start.y + 0.5) * mapInstance.tile_size;
          }
          mage.vel.x = 0;
          mage.vel.y = 0;
        },
      ],
      [p[1], function () {}], // Tile 6: Secret Cracked Treasure Brick
    ];

    mapInstance.data.solid_tiles = [...serverData.solidTiles, 6];
    mapInstance.enemy_tile = serverData.enemyTile;
    const img = new Image();
    img.src = serverData.backgroundUrl;
    mapInstance.background_img = img;
  };

  /* </Map initialization> */

  /* <Level loading & Endless 4-Directional Infinite World loading> */

  const load_infinite_world = function () {
    saveState.infiniteModeActive = true;
    persistProgress();

    delete_all_coins();
    delete_all_enemies();
    delete_all_bullets();
    delete_all_powerups();

    map.resetInfiniteChunks();
    map.offset = { x: 0, y: 0 };
    map.create();
    if (minimap) minimap.create();

    mage.pos.x = 7.5 * map.tile_size;
    mage.pos.y = 8.5 * map.tile_size;
    mage.vel.x = 0;
    mage.vel.y = 0;

    map.streamNearbyInfiniteChunks();
    handle_mage_at_screen_edges();

    mage.invincible = true;
    setTimeout(function () {
      mage.invincible = false;
    }, 1000);
  };

  const load_level = function (id: number) {
    const lvl = data.levels[id - 1];
    if (lvl && (coin_counter >= lvl.cost || lvl.unlocked)) {
      if (!lvl.unlocked) {
        coin_counter -= lvl.cost;
      }
      lvl.unlocked = true;
      if (!saveState.unlockedLevels.includes(id)) {
        saveState.unlockedLevels.push(id);
      }
      saveState.infiniteModeActive = false;

      const freshMap = [...lvl.map];
      seedCampaignSecretBricks(freshMap);
      map.data.background = freshMap;
      level = id;
      updateCoinDisplay();

      map.offset = { x: 0, y: 0 };
      map.create();
      if (minimap) minimap.create();

      mage.pos.x = (lvl.start.x + 0.5) * map.tile_size;
      mage.pos.y = (lvl.start.y + 0.5) * map.tile_size;
      mage.vel.x = 0;
      mage.vel.y = 0;

      delete_all_coins();
      delete_all_enemies();
      delete_all_bullets();
      delete_all_powerups();

      spawn_coins(lvl.coins);
      spawn_enemies(lvl.enemies);

      mage.invincible = true;
      setTimeout(function () {
        mage.invincible = false;
      }, 1000);
    } else if (lvl) {
      toast.makeToast(
        "You need " + lvl.cost + " coins to enter level " + id + "!"
      );
    } else {
      if (saveState.infiniteUnlocked) {
        load_infinite_world();
      } else {
        toast.makeToast(
          "Campaign Complete! Unlock Infinite Map (5000 Coins) in Shop!"
        );
      }
    }
  };

  /* </Level loading> */

  // Also check IndexedDB vault in case browser localStorage was cleared
  hydrateFromIndexedDB((restored) => {
    coin_counter = restored.coins;
    level = restored.level || 1;
    saveState.unlockedSkins = restored.unlockedSkins;
    saveState.activeSkinCid = restored.activeSkinCid;
    saveState.infiniteUnlocked = restored.infiniteUnlocked;
    saveState.totalKills = restored.totalKills;
    saveState.bestCoins = restored.bestCoins;
    saveState.highestInfiniteFloor = restored.highestInfiniteFloor;
    saveState.lastDailyClaimDay = restored.lastDailyClaimDay;
    saveState.dailyStreak = restored.dailyStreak;
    saveState.weaponMode = restored.weaponMode;
    saveState.bossesDefeated = restored.bossesDefeated;
    saveState.secretsFound = restored.secretsFound;
    const sk = getActiveSkin();
    applySkinAttributes(sk, false);
    updateCoinDisplay();
    refreshShopUI();
  });

  const setup = () => {
    map = new (Map as any)();
    joystick = new (Joystick as any)();
    mage = new (Mage as any)();

    init_map(map);

    mage.set_cycle(data.mage.idle);
    add_event_listeners();
    coin_ref = create_coin_counter();

    mana_container.show();
    health_container.show();
    questionmark.show();

    update_stats();

    if (saveState.infiniteModeActive && saveState.infiniteUnlocked) {
      load_infinite_world();
    } else {
      load_level(level);
    }
    minimap = new (Minimap as any)(map, minimap_colors);
  };

  const update = () => {
    map.update();
    handle_mage_at_screen_edges();
    handle_mage_collisions();
    handle_mage_coins_collisions();
    handle_bullet_collision();
    handle_enemy_collision();
  };

  const draw = () => {
    map.update_animation();
    map.draw();
    minimap.draw();
  };

  init_canvas();
  setup();
  main_loop = new Interval(main, 16);
  rafId = requestAnimationFrame(pull_loop);

  return () => {
    destroyed = true;
    sound.stopBgm();
    cancelAnimationFrame(rafId);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("orientationchange", onResize);
  };
}
