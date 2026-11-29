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
  let flying_bosses: any[] = [];
  let enemy_bullets: any[] = [];
  let tsar_explosions: {
    x: number;
    y: number;
    ticksLeft: number;
    maxTicks: number;
    maxRadius: number;
    color: string;
  }[] = [];
  let powerups: any[] = [];
  type PowerUpType = "magnet" | "rapid" | "shield" | "fly";
  const POWERUP_DURATION_MS = 60000; // 1 full minute (60 seconds) per power unit

  const activePowerUps: Record<PowerUpType, number> = {
    fly: saveState.activePowerUps?.fly || 0,
    magnet: saveState.activePowerUps?.magnet || 0,
    shield: saveState.activePowerUps?.shield || 0,
    rapid: saveState.activePowerUps?.rapid || 0,
  };

  const getPowerUpRemainingMs = (type: PowerUpType): number => {
    const exp = activePowerUps[type] || 0;
    const rem = exp - Date.now();
    return rem > 0 ? rem : 0;
  };

  const isPowerUpActive = (type: PowerUpType): boolean => {
    return getPowerUpRemainingMs(type) > 0;
  };

  const addPowerUpMinutes = (type: PowerUpType, minutes = 1): number => {
    const now = Date.now();
    const curExp = activePowerUps[type] || 0;
    const base = curExp > now ? curExp : now;
    const nextExp = base + Math.max(1, minutes) * POWERUP_DURATION_MS;
    activePowerUps[type] = nextExp;
    saveState.activePowerUps = { ...activePowerUps };
    persistProgress();
    return Math.ceil((nextExp - now) / 60000);
  };

  const formatPowerTimerShort = (type: PowerUpType): string => {
    const remMs = getPowerUpRemainingMs(type);
    if (remMs <= 0) return "";
    const totalSec = Math.ceil(remMs / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins > 0) {
      return mins + "m" + (secs > 0 ? String(secs).padStart(2, "0") + "s" : "");
    }
    return secs + "s";
  };

  // 5 Logical Shot Types available to all players (paid per shot, or 100% FREE for Obsidian Behemoth & ULTRA TITAN HUCK)
  const WEAPON_NAMES = ["SINGLE", "DOUBLE", "NOVA", "PLASMA", "TSAR"];
  const WEAPON_SHORT_NAMES = ["SNGL", "DBLE", "NOVA", "PLSM", "TSAR"];
  const WEAPON_COSTS = [0, 5, 5, 10, 15]; // Coins per shot: Single=0, Double=5, Nova=5, Plasma=10, Tsar=15

  // Every shot type is 100% FREE for ULTRA TITAN HUCK (tier 7) and OBSIDIAN BEHEMOTH (tier 6)
  const isAllShotsFreeForSkin = (sk: SkinDefinition = currentSkin): boolean => {
    return sk.tier >= 6;
  };

  const getShotCost = (
    mode: number,
    sk: SkinDefinition = currentSkin
  ): number => {
    if (mode <= 0) return 0;
    if (isAllShotsFreeForSkin(sk)) return 0;
    return WEAPON_COSTS[mode] || 0;
  };

  const ensureShotAmmoMap = (): Record<number, number> => {
    if (!saveState.shotAmmo || typeof saveState.shotAmmo !== "object") {
      saveState.shotAmmo = { 1: 0, 2: 0, 3: 0, 4: 0 };
    }
    for (let m = 1; m <= 4; m++) {
      if (typeof saveState.shotAmmo[m] !== "number" || saveState.shotAmmo[m] < 0) {
        saveState.shotAmmo[m] = 0;
      }
    }
    return saveState.shotAmmo;
  };
  ensureShotAmmoMap();

  const getActiveWeaponMode = (): number => {
    if (
      typeof saveState.weaponMode !== "number" ||
      saveState.weaponMode < 0 ||
      saveState.weaponMode > 4
    ) {
      saveState.weaponMode = 0;
    }
    return saveState.weaponMode;
  };

  // Distinct signature projectile color for every Hero Skin (cid 0..7)
  const SKIN_BASE_SHOT_COLORS: Record<number, string> = {
    0: "#ff3b30", // Huck Scout (Crimson Red) & ULTRA TITAN HUCK (Solar Gold override below)
    1: "#30d5c8", // Iron Brawler (Turquoise Steel)
    2: "#ff9500", // Bronze Enforcer (Blazing Amber)
    3: "#bf5af2", // Cobalt Juggernaut (Electric Violet)
    4: "#32d74b", // Emerald Goliath (Venom Emerald)
    5: "#00e5ff", // Cyber Crusher (Neon Cyber Cyan)
    6: "#ff2d55", // Obsidian Behemoth (Obsidian Crimson)
    7: "#ffd60a", // Golden Titan
  };

  // Distinct shot mode core/rim colors so players always recognize which shot they are firing
  const SHOT_MODE_ACCENT_COLORS: Record<number, string> = {
    0: "#ffffff", // SINGLE
    1: "#00ffcc", // DOUBLE
    2: "#ffae00", // NOVA
    3: "#00ffff", // PLASMA
    4: "#ff0055", // TSAR
  };

  const getSkinShotPalette = (
    sk: SkinDefinition = currentSkin,
    mode: number = getActiveWeaponMode()
  ) => {
    const skinPrimary =
      sk.tier >= 7
        ? "#ffd700"
        : SKIN_BASE_SHOT_COLORS[sk.cid] || sk.armorColor || "#ff3b30";
    const modeAccent = SHOT_MODE_ACCENT_COLORS[mode] || "#ffffff";
    // Blend/select distinct button & ball colors so both skin and shot mode are clearly visible
    const buttonColor =
      mode === 0
        ? skinPrimary
        : mode === 1
          ? "#00d4aa"
          : mode === 2
            ? "#ff8800"
            : mode === 3
              ? "#00c8ff"
              : "#ff0044";
    return {
      skinPrimary,
      modeAccent,
      buttonColor,
      btnFill: buttonColor,
      ring: skinPrimary,
      core: modeAccent,
      glow: buttonColor,
    };
  };

  let updateShootButtonVisual: () => void = () => {};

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

  let mana = saveState.mana > 0 ? saveState.mana : max_mana;
  let health = saveState.health > 0 ? saveState.health : max_health;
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
    saveState.activePowerUps = { ...activePowerUps };
    writeOfflineSave(saveState);
  };

  // Retro 8-bit tactile button press animation helper
  const attachRetroPressAnim = (
    el: HTMLElement,
    baseTransform = ""
  ) => {
    el.style.transition = "transform 60ms steps(2), filter 60ms steps(2)";
    const pressIn = () => {
      el.style.transform =
        (baseTransform ? baseTransform + " " : "") + "translateY(2px) scale(0.95)";
      el.style.filter = "brightness(1.25)";
    };
    const releaseOut = () => {
      el.style.transform = baseTransform;
      el.style.filter = "";
    };
    el.addEventListener("pointerdown", pressIn);
    el.addEventListener("pointerup", releaseOut);
    el.addEventListener("pointerleave", releaseOut);
    el.addEventListener("pointercancel", releaseOut);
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
    fontSize: "11px",
    whiteSpace: "nowrap",
    maxWidth: "92%",
    overflow: "hidden",
    textOverflow: "ellipsis",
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

  /* <Coin display (Retro centered text strictly inside the narrow oval coin shape — never crosses border)> */

  const formatCoinInnerHtml = (
    val: string | number,
    isSmall32Coin: boolean
  ): string => {
    const s = String(val);
    const maxW = isSmall32Coin ? 17 : 26;
    let fSize = isSmall32Coin ? 9 : 11;
    if (s.length >= 5) fSize = isSmall32Coin ? 5.5 : 7.5;
    else if (s.length === 4) fSize = isSmall32Coin ? 6.5 : 8.5;
    else if (s.length === 3) fSize = isSmall32Coin ? 7.5 : 9.5;
    else if (s.length === 2) fSize = isSmall32Coin ? 8.5 : 10.5;
    return (
      "<span style='display:block;max-width:" +
      maxW +
      "px;overflow:hidden;white-space:nowrap;text-align:center;font-size:" +
      fSize +
      "px;line-height:1;letter-spacing:-0.5px;color:#000;font-weight:900;pointer-events:none;'>" +
      s +
      "</span>"
    );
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
      paddingTop: "3px",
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
    });
    div.text = formatCoinInnerHtml(coin_counter, true);
    attachRetroPressAnim(div.div);
    div.show();

    div.add_event_listener("click", function () {
      sound.playClick();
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
    coin_ref.text = formatCoinInnerHtml(coin_counter, true);
    persistProgress();
  };

  /* </Coin display> */

  /* <Info & Huck Retro Stats / Device Fingerprint / Offline Menu display (Strictly clipped inside border)> */

  let chestAnimOverlay: HTMLDivElement | null = null;

  const info_panel = new Element({
    width: "260px",
    height: "272px",
    background: "rgba(255,255,255,0.92)",
    borderRadius: "15px",
    position: "absolute",
    left: "50%",
    top: "50%",
    transform: "translate(-50%, -50%)",
    zIndex: "70",
    padding: "10px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "10px",
    border: "2px solid #000",
  });

  const info_exit = new Element({
    width: "24px",
    height: "24px",
    position: "absolute",
    right: "8px",
    top: "8px",
    background: "red",
    color: "#fff",
    borderRadius: "5px",
    cursor: "pointer",
    zIndex: "5",
  });
  info_exit.text =
    "<svg width='24px' height='24px'><path d='M5 5 l14 14 M19 5 L5 19' stroke='white' stroke-width='4'></path></svg>";
  attachRetroPressAnim(info_exit.div);

  info_exit.add_event_listener("click", function () {
    sound.playClick();
    info_panel.remove();
    resume();
  });

  const info_content = new Element({
    width: "236px",
    height: "250px",
    position: "absolute",
    left: "10px",
    top: "8px",
    boxSizing: "border-box",
    overflow: "hidden",
  });
  info_panel.appendChild(info_content);
  info_panel.appendChild(info_exit);

  /**
   * Plays an 8-bit retro animated pixel Treasure Chest opening sequence inside the Offline Vault.
   */
  const playRetroChestOpeningModal = (
    rewardCoins: number,
    streakDays: number,
    onDone: () => void
  ) => {
    if (chestAnimOverlay && chestAnimOverlay.parentNode) {
      chestAnimOverlay.parentNode.removeChild(chestAnimOverlay);
    }
    const overlay = document.createElement("div");
    overlay.style.position = "absolute";
    overlay.style.left = "0";
    overlay.style.top = "0";
    overlay.style.width = "100%";
    overlay.style.height = "100%";
    overlay.style.background = "rgba(0,0,0,0.92)";
    overlay.style.display = "flex";
    overlay.style.flexDirection = "column";
    overlay.style.alignItems = "center";
    overlay.style.justifyContent = "center";
    overlay.style.zIndex = "20";
    overlay.style.fontFamily = "monospace";
    overlay.style.color = "#ffd700";
    overlay.style.textAlign = "center";
    overlay.style.padding = "8px";
    overlay.style.boxSizing = "border-box";

    const chestCanvas = document.createElement("canvas");
    chestCanvas.width = 96;
    chestCanvas.height = 80;
    chestCanvas.style.width = "96px";
    chestCanvas.style.height = "80px";
    chestCanvas.style.imageRendering = "pixelated";
    overlay.appendChild(chestCanvas);

    const statusText = document.createElement("div");
    statusText.style.fontSize = "10px";
    statusText.style.fontWeight = "bold";
    statusText.style.marginTop = "6px";
    statusText.style.color = "#fff";
    statusText.textContent = "OPENING RETRO CHEST...";
    overlay.appendChild(statusText);

    info_panel.div.appendChild(overlay);
    chestAnimOverlay = overlay;
    sound.playChestOpen();

    const cctx = chestCanvas.getContext("2d")!;
    let frame = 0;
    const totalFrames = 28;

    const drawPixelChestFrame = (f: number) => {
      cctx.clearRect(0, 0, 96, 80);
      // Shake offset during frames 0..10
      const shakeX = f < 10 ? (f % 2 === 0 ? -2 : 2) : 0;
      const isOpen = f >= 10;
      const bx = 24 + shakeX;
      const by = 36;

      // Golden rays & rising 8-bit coins when open
      if (isOpen) {
        const openProgress = Math.min(1, (f - 10) / 14);
        cctx.fillStyle = "rgba(255, 215, 0, 0.25)";
        cctx.fillRect(bx - 6, 8, 60, 44);

        // Rising pixel coins
        for (let k = 0; k < 5; k++) {
          const cx = bx + 6 + k * 9;
          const cy = Math.round(
            by - 4 - openProgress * (16 + (k % 2) * 10)
          );
          cctx.fillStyle = "#000";
          cctx.fillRect(cx - 1, cy - 1, 8, 10);
          cctx.fillStyle = "#ffd700";
          cctx.fillRect(cx, cy, 6, 8);
          cctx.fillStyle = "#b8860b";
          cctx.fillRect(cx + 2, cy + 2, 2, 4);
        }
      }

      // Chest Base (8-bit wood & gold trim)
      cctx.fillStyle = "#000";
      cctx.fillRect(bx - 2, by - 2, 52, 32);
      cctx.fillStyle = "#8b4513";
      cctx.fillRect(bx, by, 48, 28);
      // Gold bands
      cctx.fillStyle = "#ffd700";
      cctx.fillRect(bx, by, 48, 4);
      cctx.fillRect(bx, by + 24, 48, 4);
      cctx.fillRect(bx + 4, by, 4, 28);
      cctx.fillRect(bx + 40, by, 4, 28);

      // Chest Lid (closed vs flipped open)
      if (!isOpen) {
        cctx.fillStyle = "#000";
        cctx.fillRect(bx - 2, by - 16, 52, 16);
        cctx.fillStyle = "#a0522d";
        cctx.fillRect(bx, by - 14, 48, 14);
        cctx.fillStyle = "#ffd700";
        cctx.fillRect(bx + 4, by - 14, 4, 14);
        cctx.fillRect(bx + 40, by - 14, 4, 14);
        // Gold lock clasp
        cctx.fillRect(bx + 20, by - 4, 8, 10);
        cctx.fillStyle = "#000";
        cctx.fillRect(bx + 23, by, 2, 4);
      } else {
        // Open dark interior
        cctx.fillStyle = "#220a00";
        cctx.fillRect(bx + 4, by - 6, 40, 8);
        // Raised open lid above
        cctx.fillStyle = "#000";
        cctx.fillRect(bx - 2, by - 26, 52, 12);
        cctx.fillStyle = "#a0522d";
        cctx.fillRect(bx, by - 24, 48, 10);
        cctx.fillStyle = "#ffd700";
        cctx.fillRect(bx, by - 24, 48, 3);
        cctx.fillRect(bx + 20, by - 16, 8, 5);
      }
    };

    const timer = setInterval(() => {
      frame++;
      drawPixelChestFrame(frame);
      if (frame === 10) {
        statusText.innerHTML =
          "<span style='color:#0f0'>+" +
          rewardCoins +
          " COINS!</span><br/><span style='color:#ff0;font-size:9px;'>DAY " +
          streakDays +
          " STREAK</span>";
      }
      if (frame >= totalFrames) {
        clearInterval(timer);
        setTimeout(() => {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          onDone();
        }, 450);
      }
    }, 45);
  };

  const renderInfoPanel = () => {
    const activeSkin = getActiveSkin();
    const modeLabel = saveState.infiniteModeActive
      ? "INFINITE WORLD"
      : "STAGE " + level + "/" + data.levels.length;

    info_content.div.innerHTML = "";

    const headerRow = document.createElement("div");
    headerRow.style.display = "flex";
    headerRow.style.alignItems = "center";
    headerRow.style.gap = "6px";
    headerRow.style.marginBottom = "6px";
    headerRow.style.width = "204px";
    headerRow.style.overflow = "hidden";

    const logoImg = document.createElement("img");
    logoImg.src = serverData.logoUrl || "/huck-logo.png";
    logoImg.style.width = "20px";
    logoImg.style.height = "20px";
    logoImg.style.borderRadius = "4px";
    logoImg.style.flexShrink = "0";
    logoImg.style.imageRendering = "pixelated";
    headerRow.appendChild(logoImg);

    const title = document.createElement("div");
    title.style.fontWeight = "bold";
    title.style.fontSize = "12px";
    title.style.whiteSpace = "nowrap";
    title.style.overflow = "hidden";
    title.style.textOverflow = "ellipsis";
    title.textContent = "HUCK - GAME MENU";
    headerRow.appendChild(title);
    info_content.div.appendChild(headerRow);

    const dmgDesc =
      activeSkin.tier === 0 ? "2 HITS/KILL" : "1 HIT/KILL";
    const wpnMode = getActiveWeaponMode();
    const wpnName = WEAPON_NAMES[wpnMode] || "SINGLE";
    const wpnCost = getShotCost(wpnMode, activeSkin);
    const wpnCostStr = wpnCost === 0 ? "FREE" : wpnCost + "C";

    const activePowersList: string[] = [];
    if (isPowerUpActive("fly"))
      activePowersList.push("FLY " + formatPowerTimerShort("fly"));
    if (isPowerUpActive("magnet"))
      activePowersList.push("2X " + formatPowerTimerShort("magnet"));
    if (isPowerUpActive("shield"))
      activePowersList.push("SHLD " + formatPowerTimerShort("shield"));
    const activePowersText =
      activePowersList.length > 0 ? activePowersList.join(" | ") : "NONE";

    const statsBox = document.createElement("div");
    statsBox.style.background = "rgba(0,0,0,0.9)";
    statsBox.style.color = "#0f0";
    statsBox.style.padding = "7px 8px";
    statsBox.style.borderRadius = "6px";
    statsBox.style.fontSize = "8.5px";
    statsBox.style.lineHeight = "14px";
    statsBox.style.marginBottom = "8px";
    statsBox.style.width = "236px";
    statsBox.style.boxSizing = "border-box";
    statsBox.style.overflow = "hidden";

    const makeStatLine = (html: string) =>
      "<div style='white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:100%;'>" +
      html +
      "</div>";

    statsBox.innerHTML =
      makeStatLine(
        "PLAYER ID: <span style='color:#ff0'>" + deviceFingerprint + "</span>"
      ) +
      makeStatLine("STAGE: " + modeLabel) +
      makeStatLine("HERO: " + activeSkin.name + " (" + dmgDesc + ")") +
      makeStatLine(
        "SHOT: <span style='color:#0ff'>" +
          wpnName +
          " (" +
          wpnCostStr +
          ")</span> | HP: " +
          health +
          "/" +
          max_health
      ) +
      makeStatLine(
        "POWERS: <span style='color:#ff0'>" + activePowersText + "</span>"
      ) +
      makeStatLine(
        "KILLS: " +
          saveState.totalKills +
          " | BOSSES: " +
          (saveState.bossesDefeated || 0)
      );
    info_content.div.appendChild(statsBox);

    const btnGrid = document.createElement("div");
    btnGrid.style.display = "grid";
    btnGrid.style.gridTemplateColumns = "1fr 1fr";
    btnGrid.style.gap = "6px";
    btnGrid.style.width = "236px";
    btnGrid.style.boxSizing = "border-box";

    const makeRetroBtn = (label: string, bg: string, onClick: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.style.background = bg;
      b.style.color = "#fff";
      b.style.border = "2px solid #000";
      b.style.boxShadow =
        "inset -1px -1px 0 rgba(0,0,0,0.5), inset 1px 1px 0 rgba(255,255,255,0.25)";
      b.style.borderRadius = "6px";
      b.style.padding = "7px 4px";
      b.style.fontFamily = "monospace";
      b.style.fontSize = "8.5px";
      b.style.fontWeight = "bold";
      b.style.cursor = "pointer";
      b.style.width = "100%";
      b.style.boxSizing = "border-box";
      b.style.whiteSpace = "nowrap";
      b.style.overflow = "hidden";
      b.style.textOverflow = "ellipsis";
      attachRetroPressAnim(b);
      b.addEventListener("click", () => {
        sound.playClick();
        onClick();
      });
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
        dailyReady ? "OPEN CHEST!" : "STREAK: " + streakNum + "D",
        dailyReady ? "#b8860b" : "#444",
        () => {
          const nowKey = getTodayDateKey();
          if (saveState.lastDailyClaimDay === nowKey) {
            toast.makeToast(
              "Daily Chest already opened today! (Streak: " +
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
          updateCoinDisplay();
          playRetroChestOpeningModal(rewardCoins, nextStreak, () => {
            renderInfoPanel();
            toast.makeToast(
              "DAILY CHEST! +" +
                rewardCoins +
                " COINS (DAY " +
                nextStreak +
                " STREAK)!",
              2200
            );
          });
        }
      )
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
  attachRetroPressAnim(questionmark.div);

  questionmark.add_event_listener("click", function () {
    sound.playClick();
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
    cursor: "pointer",
  });
  // Clicking the PWR bar also cycles the active shot type conveniently!
  mana_container.add_event_listener("click", function () {
    sound.playClick();
    saveState.weaponMode = ((saveState.weaponMode || 0) + 1) % 5;
    update_stats();
    if (updateShootButtonVisual) updateShootButtonVisual();
    refreshShopUI();
    const m = getActiveWeaponMode();
    const cost = getShotCost(m);
    toast.makeToast(
      "SHOT: " +
        WEAPON_NAMES[m] +
        (cost === 0 ? " (FREE)" : " (" + cost + " Coins/Shot)"),
      1400
    );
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
    width: "66px",
    height: "14px",
    left: "15px",
    top: "9px",
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    whiteSpace: "nowrap",
    textAlign: "center",
    fontFamily: "monospace",
    fontSize: "7.5px",
    fontWeight: "bold",
    color: "#fff",
    textShadow:
      "1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000",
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
    width: "66px",
    height: "14px",
    left: "15px",
    top: "9px",
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    whiteSpace: "nowrap",
    textAlign: "center",
    fontFamily: "monospace",
    fontSize: "7.5px",
    fontWeight: "bold",
    color: "#fff",
    textShadow:
      "1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000",
    pointerEvents: "none",
  });

  health_container.appendChild(health_left);
  health_container.appendChild(health_middle);
  health_container.appendChild(health_right);
  health_container.appendChild(health_label);

  const set_mana = function (currentVal: number) {
    const mode = getActiveWeaponMode();
    const ammoMap = ensureShotAmmoMap();
    const freeAll = isAllShotsFreeForSkin(currentSkin);

    let barRatio = 1;
    let labelStr = "";

    if (mode === 0) {
      barRatio = max_mana > 0 ? currentVal / max_mana : 0;
      labelStr = Math.max(0, currentVal) + "/" + max_mana + " PWR";
    } else if (freeAll) {
      barRatio = 1;
      labelStr = "FREE " + WEAPON_NAMES[mode];
    } else {
      const qty = ammoMap[mode] || 0;
      const affordableFloor = Math.floor(
        coin_counter / Math.max(1, getShotCost(mode))
      );
      const effectiveQty = qty > 0 ? qty : affordableFloor;
      barRatio = Math.min(1, effectiveQty / 10);
      labelStr =
        qty > 0
          ? qty + "x " + WEAPON_NAMES[mode]
          : WEAPON_NAMES[mode] + " " + getShotCost(mode) + "C";
    }

    const scaled =
      barRatio <= 0 ? 0 : Math.max(1, Math.min(8, Math.round(barRatio * 8)));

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
    mana_label.text = labelStr;
    mana_label.div.style.fontSize =
      labelStr.length > 10 ? "6.5px" : labelStr.length > 8 ? "7px" : "7.5px";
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
    health_label.div.style.fontSize =
      labelStr.length > 10 ? "6.5px" : labelStr.length > 8 ? "7px" : "7.5px";
  };

  const applySkinAttributes = (sk: SkinDefinition, refillStats: boolean) => {
    currentSkin = sk;
    max_health = sk.maxHp;
    max_mana = sk.maxMp;
    if (refillStats) {
      // Preserve any stacked bulk HP/PWR if already higher than the skin's base max!
      health = Math.max(health, max_health);
      mana = Math.max(mana, max_mana);
    } else {
      health = Math.max(1, health);
      mana = Math.max(1, mana);
    }
    data.mage = getMageCycles(sk.cid);
    if (mage) {
      mage.set_cycle(data.mage.idle);
    }
    if (updateShootButtonVisual) updateShootButtonVisual();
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

  /* <Shop (Simple & Visual Retro Shop: Bulk x1/x5/x10 | Heart HP & PWR | All 5 Shot Balls | All 3 Power Balls | Hero Skins | Infinite Map)> */

  let shopBulkQty = 1; // 1, 5, or 10 (applies to HP, PWR, Shot Balls, and Power Minutes!)

  const shop_exit = new Element({
    width: "24px",
    height: "24px",
    position: "absolute",
    right: "6px",
    top: "6px",
    background: "#e11d48",
    color: "#fff",
    borderRadius: "5px",
    border: "2px solid #000",
    boxShadow: "inset -1px -1px 0 #881337, inset 1px 1px 0 #fda4af",
    cursor: "pointer",
    zIndex: "15",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  });
  shop_exit.text =
    "<svg width='16px' height='16px'><path" +
    " d='M3 3 l10 10 M13 3 L3 13' stroke='white' stroke-width" +
    "='3'></path></svg>";
  attachRetroPressAnim(shop_exit.div);

  shop_exit.add_event_listener("click", function () {
    sound.playClick();
    shop_exit.remove();
    shop_container.fade_out(0.2);
    resume();
  });

  const shop_container = new Element({
    width: "252px",
    height: "306px",
    background: "rgba(255,255,255,0.92)",
    borderRadius: "14px",
    border: "3px solid #000",
    boxShadow: "0 6px 0 rgba(0,0,0,0.45)",
    boxSizing: "border-box",
    overflow: "hidden",
    position: "absolute",
    left: "50%",
    top: "50%",
    transform: "translate(-50%, -50%)",
    zIndex: "60",
    fontFamily: "monospace",
  });

  // Top Header + Bulk Multiplier Selector (x1, x5, x10)
  const shop_header = new Element({
    position: "absolute",
    left: "8px",
    top: "6px",
    width: "206px",
    height: "24px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    boxSizing: "border-box",
  });

  const shop_title = new Element({
    color: "#000",
    fontFamily: "monospace",
    fontSize: "10px",
    fontWeight: "900",
    letterSpacing: "0.5px",
  });
  shop_title.text = "HUCK SHOP";
  shop_header.appendChild(shop_title);

  const bulk_bar = new Element({
    display: "flex",
    alignItems: "center",
    gap: "3px",
  });

  const bulk_label = new Element({
    color: "#111",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "bold",
    marginRight: "2px",
  });
  bulk_label.text = "BULK:";
  bulk_bar.appendChild(bulk_label);

  const bulkValues = [1, 5, 10];
  const bulkBtns: Element[] = [];
  bulkValues.forEach((bVal) => {
    const bBtn = new Element({
      width: "26px",
      height: "20px",
      background: bVal === shopBulkQty ? "#ff0" : "#111",
      color: bVal === shopBulkQty ? "#000" : "#fff",
      border: "2px solid #000",
      borderRadius: "4px",
      fontFamily: "monospace",
      fontSize: "8.5px",
      fontWeight: "900",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",
      boxSizing: "border-box",
    });
    bBtn.text = "x" + bVal;
    attachRetroPressAnim(bBtn.div);
    bBtn.add_event_listener("click", function () {
      sound.playClick();
      shopBulkQty = bVal;
      refreshShopUI();
    });
    bulkBtns.push(bBtn);
    bulk_bar.appendChild(bBtn);
  });
  shop_header.appendChild(bulk_bar);

  // Helper to create small 16x16 Gold Coin price badge with centered black text
  const makeMiniCoinHtml = (priceLabel: string | number) => {
    const s = String(priceLabel);
    const fs = s.length >= 4 ? "6.5px" : s.length === 3 ? "7.5px" : "8.5px";
    return (
      "<div style='display:inline-flex;align-items:center;justify-content:center;background:#ffd700;border:1.5px solid #000;border-radius:8px;padding:0 4px;height:14px;min-width:22px;color:#000;font-weight:900;font-size:" +
      fs +
      ";line-height:11px;box-sizing:border-box;box-shadow:inset -1px -1px 0 #b45309;'>" +
      s +
      "</div>"
    );
  };

  /* SECTION 1 (Top Row, y=34): Bulk Heart HP (+HP anytime) & Bulk Kill PWR (+PWR anytime) */
  const shop_vitals_row = new Element({
    position: "absolute",
    left: "8px",
    top: "33px",
    width: "236px",
    height: "44px",
    display: "flex",
    justifyContent: "space-between",
    gap: "6px",
    boxSizing: "border-box",
  });

  // Left Card: Heart HP Bulk Buy (5 coins per +1 HP, works anytime even above max_health!)
  const shop_hp_card = new Element({
    width: "115px",
    height: "44px",
    background: "#1e1b2e",
    border: "2px solid #000",
    borderRadius: "8px",
    boxShadow: "inset -1px -1px 0 #000, inset 1px 1px 0 #4c1d95",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "2px 5px",
    boxSizing: "border-box",
    cursor: "pointer",
    position: "relative",
    overflow: "hidden",
  });
  attachRetroPressAnim(shop_hp_card.div);

  const shop_hp_icon = new Element({
    width: "34px",
    height: "36px",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "560px 560px",
    backgroundPosition: "0 -385px",
    flexShrink: "0",
  });
  const shop_hp_info = new Element({
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    justifyContent: "center",
    color: "#fff",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "bold",
    lineHeight: "11px",
    textAlign: "right",
  });
  shop_hp_card.appendChild(shop_hp_icon);
  shop_hp_card.appendChild(shop_hp_info);

  shop_hp_card.add_event_listener("click", function () {
    sound.playClick();
    const cost = shopBulkQty * prices.hp; // 5 coins per HP
    if (coin_counter >= cost) {
      coin_counter -= cost;
      health += shopBulkQty; // Can buy anytime in bulk! Stacks above base max_health
      sound.playBuy();
      update_stats();
      updateCoinDisplay();
      refreshShopUI();
      toast.makeToast("+" + shopBulkQty + " HEART HP (" + health + " HP)!", 1400);
    } else {
      toast.makeToast("Need " + cost + " coins for +" + shopBulkQty + " HP!", 1500);
    }
  });

  // Right Card: Kill PWR Bulk Buy (1 coin per +1 PWR, works anytime even above max_mana!)
  const shop_pwr_card = new Element({
    width: "115px",
    height: "44px",
    background: "#172554",
    border: "2px solid #000",
    borderRadius: "8px",
    boxShadow: "inset -1px -1px 0 #000, inset 1px 1px 0 #1d4ed8",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "2px 5px",
    boxSizing: "border-box",
    cursor: "pointer",
    position: "relative",
    overflow: "hidden",
  });
  attachRetroPressAnim(shop_pwr_card.div);

  const shop_pwr_icon = new Element({
    width: "34px",
    height: "36px",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "560px 560px",
    backgroundPosition: "0 -350px",
    flexShrink: "0",
  });
  const shop_pwr_info = new Element({
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    justifyContent: "center",
    color: "#fff",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "bold",
    lineHeight: "11px",
    textAlign: "right",
  });
  shop_pwr_card.appendChild(shop_pwr_icon);
  shop_pwr_card.appendChild(shop_pwr_info);

  shop_pwr_card.add_event_listener("click", function () {
    sound.playClick();
    const cost = shopBulkQty * prices.mp; // 1 coin per PWR
    if (coin_counter >= cost) {
      coin_counter -= cost;
      mana += shopBulkQty; // Can buy anytime in bulk! Stacks above base max_mana
      sound.playBuy();
      update_stats();
      updateCoinDisplay();
      refreshShopUI();
      toast.makeToast("+" + shopBulkQty + " KILL PWR (" + mana + " PWR)!", 1400);
    } else {
      toast.makeToast("Need " + cost + " coins for +" + shopBulkQty + " PWR!", 1500);
    }
  });

  shop_vitals_row.appendChild(shop_hp_card);
  shop_vitals_row.appendChild(shop_pwr_card);

  /* SECTION 2 (y=80): ALL 5 SHOT BALLS VISIBLY DISPLAYED FOR DIRECT SELECTION & BULK AMMO */
  const shop_shots_label = new Element({
    position: "absolute",
    left: "8px",
    top: "80px",
    width: "236px",
    height: "11px",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "900",
    lineHeight: "11px",
  });
  shop_shots_label.text = "SHOT BALLS (TAP TO SELECT / BUY AMMO):";

  const shop_shots_row = new Element({
    position: "absolute",
    left: "8px",
    top: "92px",
    width: "236px",
    height: "54px",
    display: "flex",
    justifyContent: "space-between",
    gap: "3px",
    boxSizing: "border-box",
  });

  const shotBallColors = ["#00e5ff", "#ff9100", "#d500f9", "#00e676", "#ff1744"];
  const shotShortNames = ["SINGLE", "DOUBLE", "NOVA", "PLASMA", "TSAR"];
  const shotCards: Element[] = [];

  for (let mIdx = 0; mIdx < 5; mIdx++) {
    const sCard = new Element({
      width: "44px",
      height: "54px",
      background: "#111",
      border: "2px solid #000",
      borderRadius: "7px",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "space-between",
      padding: "3px 1px",
      boxSizing: "border-box",
      cursor: "pointer",
      overflow: "hidden",
    });
    attachRetroPressAnim(sCard.div);

    sCard.add_event_listener("click", function () {
      sound.playClick();
      saveState.weaponMode = mIdx;
      if (updateShootButtonVisual) updateShootButtonVisual();

      if (mIdx === 0) {
        update_stats();
        refreshShopUI();
        toast.makeToast("SINGLE SHOT BALL SELECTED (FREE)!", 1300);
        return;
      }

      if (isAllShotsFreeForSkin(currentSkin)) {
        sound.playBuy();
        update_stats();
        refreshShopUI();
        toast.makeToast(
          WEAPON_NAMES[mIdx] + " BALL EQUIPPED (FREE FOR " + currentSkin.name + ")!",
          1500
        );
        return;
      }

      const unitCost = getShotCost(mIdx);
      const totalCost = shopBulkQty * unitCost;
      const ammo = ensureShotAmmoMap();

      if (coin_counter >= totalCost) {
        coin_counter -= totalCost;
        ammo[mIdx] = (ammo[mIdx] || 0) + shopBulkQty;
        sound.playBuy();
        update_stats();
        updateCoinDisplay();
        refreshShopUI();
        toast.makeToast(
          "+" +
            shopBulkQty +
            " " +
            WEAPON_NAMES[mIdx] +
            " BALLS (" +
            ammo[mIdx] +
            " READY)!",
          1500
        );
      } else if ((ammo[mIdx] || 0) > 0) {
        update_stats();
        refreshShopUI();
        toast.makeToast(
          WEAPON_NAMES[mIdx] + " BALL SELECTED (" + ammo[mIdx] + " READY)!",
          1400
        );
      } else {
        update_stats();
        refreshShopUI();
        toast.makeToast(
          "Need " + totalCost + " coins for " + shopBulkQty + "x " + WEAPON_NAMES[mIdx] + "!",
          1500
        );
      }
    });

    shotCards.push(sCard);
    shop_shots_row.appendChild(sCard);
  }

  /* SECTION 3 (y=149): ALL 3 POWER BALLS VISIBLY DISPLAYED (MULTI-POWER + BULK MINUTES) */
  const shop_powers_label = new Element({
    position: "absolute",
    left: "8px",
    top: "149px",
    width: "236px",
    height: "11px",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "900",
    lineHeight: "11px",
  });
  shop_powers_label.text = "POWER BALLS (USE ALL AT ONCE | +BULK MIN):";

  const shop_powers_row = new Element({
    position: "absolute",
    left: "8px",
    top: "161px",
    width: "236px",
    height: "44px",
    display: "flex",
    justifyContent: "space-between",
    gap: "5px",
    boxSizing: "border-box",
  });

  const powerItemsMeta: {
    type: PowerUpType;
    title: string;
    ballColor: string;
    ringColor: string;
    glyph: string;
  }[] = [
    {
      type: "fly",
      title: "FLY WINGS",
      ballColor: "#ffffff",
      ringColor: "#38bdf8",
      glyph: "W",
    },
    {
      type: "magnet",
      title: "2X COINS",
      ballColor: "#ffd700",
      ringColor: "#f59e0b",
      glyph: "2X",
    },
    {
      type: "shield",
      title: "SHIELD",
      ballColor: "#00ffcc",
      ringColor: "#10b981",
      glyph: "S",
    },
  ];

  const powerCards: Element[] = [];
  powerItemsMeta.forEach((pMeta) => {
    const pCard = new Element({
      width: "75px",
      height: "44px",
      background: "#111",
      border: "2px solid #000",
      borderRadius: "8px",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      padding: "2px 4px",
      boxSizing: "border-box",
      cursor: "pointer",
      overflow: "hidden",
    });
    attachRetroPressAnim(pCard.div);

    pCard.add_event_listener("click", function () {
      sound.playClick();
      const totalCost = 30 * shopBulkQty; // 30 coins per minute, supports bulk 1m / 5m / 10m!
      if (coin_counter >= totalCost) {
        coin_counter -= totalCost;
        addPowerUpMinutes(pMeta.type, shopBulkQty);
        sound.playPowerUp();
        updateCoinDisplay();
        refreshShopUI();
        const remText = formatPowerTimerShort(pMeta.type);
        toast.makeToast(
          "+" + shopBulkQty + " MIN " + pMeta.title + " (" + remText + " ACTIVE)!",
          1800
        );
      } else {
        toast.makeToast(
          "Need " + totalCost + " coins for +" + shopBulkQty + "m " + pMeta.title + "!",
          1500
        );
      }
    });

    powerCards.push(pCard);
    shop_powers_row.appendChild(pCard);
  });

  /* SECTION 4 (y=209): HERO BODY SKINS (< PREVIEW > + COIN BUY/USE) */
  let selectedSkinIdx = Math.max(
    0,
    skins.findIndex((s) => s.cid === saveState.activeSkinCid)
  );

  const shop_skin_container = new Element({
    height: "54px",
    width: "236px",
    position: "absolute",
    left: "8px",
    top: "209px",
    background: "rgba(0,0,0,0.12)",
    borderRadius: "8px",
    border: "1.5px solid #000",
    boxSizing: "border-box",
    overflow: "hidden",
  });

  const shop_skin_prev = new Element({
    width: "22px",
    height: "44px",
    left: "3px",
    top: "3px",
    position: "absolute",
    background: "#111",
    color: "#ff0",
    borderRadius: "5px",
    border: "2px solid #000",
    boxShadow: "inset -1px -1px 0 #000, inset 1px 1px 0 #555",
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "monospace",
    fontSize: "13px",
    fontWeight: "bold",
    cursor: "pointer",
  });
  shop_skin_prev.text = "&lt;";
  attachRetroPressAnim(shop_skin_prev.div);
  shop_skin_prev.add_event_listener("click", function () {
    sound.playClick();
    selectedSkinIdx = (selectedSkinIdx - 1 + skins.length) % skins.length;
    refreshShopUI();
  });

  const skinPreviewCanvas = document.createElement("canvas");
  skinPreviewCanvas.width = 44;
  skinPreviewCanvas.height = 44;
  skinPreviewCanvas.style.width = "44px";
  skinPreviewCanvas.style.height = "44px";
  skinPreviewCanvas.style.position = "absolute";
  skinPreviewCanvas.style.left = "27px";
  skinPreviewCanvas.style.top = "3px";
  skinPreviewCanvas.style.background = "rgba(0,0,0,0.75)";
  skinPreviewCanvas.style.borderRadius = "6px";
  skinPreviewCanvas.style.border = "2px solid #000";
  skinPreviewCanvas.style.boxSizing = "border-box";
  skinPreviewCanvas.style.overflow = "hidden";
  skinPreviewCanvas.style.cursor = "pointer";
  skinPreviewCanvas.style.imageRendering = "pixelated";
  attachRetroPressAnim(skinPreviewCanvas);

  skinPreviewCanvas.addEventListener("click", function () {
    sound.playClick();
    selectedSkinIdx = (selectedSkinIdx + 1) % skins.length;
    refreshShopUI();
  });

  const shop_skin_next = new Element({
    width: "22px",
    height: "44px",
    left: "73px",
    top: "3px",
    position: "absolute",
    background: "#111",
    color: "#ff0",
    borderRadius: "5px",
    border: "2px solid #000",
    boxShadow: "inset -1px -1px 0 #000, inset 1px 1px 0 #555",
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "monospace",
    fontSize: "13px",
    fontWeight: "bold",
    cursor: "pointer",
  });
  shop_skin_next.text = "&gt;";
  attachRetroPressAnim(shop_skin_next.div);
  shop_skin_next.add_event_listener("click", function () {
    sound.playClick();
    selectedSkinIdx = (selectedSkinIdx + 1) % skins.length;
    refreshShopUI();
  });

  const shop_skin_label = new Element({
    width: "90px",
    height: "44px",
    left: "97px",
    top: "4px",
    position: "absolute",
    color: "#000",
    fontFamily: "monospace",
    fontSize: "8px",
    fontWeight: "bold",
    lineHeight: "11px",
    textAlign: "left",
    boxSizing: "border-box",
    overflow: "hidden",
  });

  const shop_skin_action = new Element({
    width: "44px",
    height: "44px",
    right: "3px",
    top: "3px",
    position: "absolute",
    backgroundImage: "url(" + link + ")",
    backgroundSize: "704px 704px",
    backgroundPosition: "0 -352px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: "4px",
    boxSizing: "border-box",
    overflow: "hidden",
    color: "#000",
    fontFamily: "monospace",
    textAlign: "center",
    fontWeight: "bolder",
    cursor: "pointer",
  });
  attachRetroPressAnim(shop_skin_action.div);

  shop_skin_action.add_event_listener("click", function () {
    sound.playClick();
    const sk = skins[selectedSkinIdx];
    const isUnlocked = saveState.unlockedSkins.includes(sk.cid);
    if (isUnlocked) {
      saveState.activeSkinCid = sk.cid;
      applySkinAttributes(sk, true);
      sound.playBuy();
      persistProgress();
      refreshShopUI();
      toast.makeToast(
        "Equipped " +
          sk.name +
          " (" +
          sk.maxHp +
          " HP" +
          (isAllShotsFreeForSkin(sk) ? " | ALL SHOTS FREE!" : "") +
          ")!"
      );
    } else if (coin_counter >= sk.cost) {
      coin_counter -= sk.cost;
      saveState.unlockedSkins.push(sk.cid);
      saveState.activeSkinCid = sk.cid;
      applySkinAttributes(sk, true);
      sound.playBuy();
      updateCoinDisplay();
      refreshShopUI();
      toast.makeToast(
        "Unlocked " +
          sk.name +
          "! Heart: " +
          sk.maxHp +
          " HP" +
          (isAllShotsFreeForSkin(sk) ? " | ALL SHOTS FREE!" : " | 1-Hit Kill!")
      );
    } else {
      toast.makeToast("Need " + sk.cost + " coins for " + sk.name + "!");
    }
  });

  shop_skin_container.appendChild(shop_skin_prev);
  shop_skin_container.div.appendChild(skinPreviewCanvas);
  shop_skin_container.appendChild(shop_skin_next);
  shop_skin_container.appendChild(shop_skin_label);
  shop_skin_container.appendChild(shop_skin_action);

  /* SECTION 5 (y=267): 5000-Coin Endless Infinite Map Unlock & Launch */
  const shop_infinite_btn = new Element({
    width: "236px",
    height: "31px",
    left: "8px",
    top: "267px",
    position: "absolute",
    background: "rgba(0,0,0,0.9)",
    color: "#ff0",
    borderRadius: "8px",
    border: "2px solid #000",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    overflow: "hidden",
    whiteSpace: "nowrap",
    textAlign: "center",
    fontFamily: "monospace",
    fontSize: "8.5px",
    fontWeight: "bold",
    cursor: "pointer",
  });
  attachRetroPressAnim(shop_infinite_btn.div);

  shop_infinite_btn.add_event_listener("click", function () {
    sound.playClick();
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
        targetCtx.fillRect(centerX - p * 4, beltY, p * 8, p * 2);
        targetCtx.fillStyle = sk.armorColor;
        targetCtx.fillRect(centerX - p * 2, beltY, p * 4, p * 2);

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
    pctx.clearRect(0, 0, 44, 44);

    // Clip strictly to the inner 40x40 area so the character never crosses the preview box
    pctx.save();
    pctx.beginPath();
    pctx.rect(2, 2, 40, 40);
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
        22,
        39,
        20,
        20,
        sk,
        false,
        32
      );
    }
    pctx.restore();
  };

  const refreshShopUI = () => {
    // Update Bulk Multiplier Buttons (x1, x5, x10)
    bulkValues.forEach((bVal, idx) => {
      const btn = bulkBtns[idx];
      if (!btn) return;
      const isAct = bVal === shopBulkQty;
      btn.div.style.background = isAct ? "#ff0" : "#111";
      btn.div.style.color = isAct ? "#000" : "#fff";
    });

    // Section 1: Bulk Heart HP & Bulk Kill PWR cards (buy anytime!)
    const hpCost = shopBulkQty * prices.hp;
    shop_hp_info.text =
      "<div style='color:#ff6b81;font-size:8.5px;font-weight:900;'>HEART +" +
      shopBulkQty +
      " HP</div>" +
      "<div style='color:#ccc;font-size:7px;'>NOW: " +
      health +
      " HP</div>" +
      "<div style='margin-top:1px;'>" +
      makeMiniCoinHtml(hpCost + "C") +
      "</div>";

    const pwrCost = shopBulkQty * prices.mp;
    shop_pwr_info.text =
      "<div style='color:#38bdf8;font-size:8.5px;font-weight:900;'>PWR +" +
      shopBulkQty +
      "</div>" +
      "<div style='color:#ccc;font-size:7px;'>NOW: " +
      mana +
      " PWR</div>" +
      "<div style='margin-top:1px;'>" +
      makeMiniCoinHtml(pwrCost + "C") +
      "</div>";

    // Section 2: All 5 Shot Ball Cards visible at once
    const activeShotMode = getActiveWeaponMode();
    const ammo = ensureShotAmmoMap();
    const freeAllShots = isAllShotsFreeForSkin(currentSkin);
    const skinPrimary = getSkinShotPalette(currentSkin, activeShotMode).skinPrimary;

    for (let mIdx = 0; mIdx < 5; mIdx++) {
      const sCard = shotCards[mIdx];
      if (!sCard) continue;
      const isSelected = activeShotMode === mIdx;
      const bColor = shotBallColors[mIdx];
      sCard.div.style.border = isSelected
        ? "2px solid #ff0"
        : "2px solid #000";
      sCard.div.style.background = isSelected ? "#1e293b" : "#111";
      sCard.div.style.boxShadow = isSelected
        ? "0 0 0 1px #000, inset 0 0 6px " + bColor
        : "none";

      let priceBadge = "FREE";
      let countSub = "INF";
      if (mIdx > 0) {
        if (freeAllShots) {
          priceBadge = "FREE";
          countSub = "INF";
        } else {
          const uCost = getShotCost(mIdx);
          priceBadge = shopBulkQty * uCost + "C";
          countSub = (ammo[mIdx] || 0) + "x";
        }
      }

      // Visual pixel-art shot ball icon + shot name + ammo count + gold coin price
      const ballHtml =
        "<div style='display:flex;align-items:center;justify-content:center;gap:2px;height:16px;'>" +
        "<div style='width:13px;height:13px;border-radius:50%;background:" +
        bColor +
        ";border:1.5px solid " +
        skinPrimary +
        ";box-shadow:inset -2px -2px 0 rgba(0,0,0,0.45), 0 0 4px " +
        bColor +
        ";display:flex;align-items:center;justify-content:center;'>" +
        "<div style='width:4px;height:4px;background:#fff;border-radius:50%;'></div>" +
        "</div>" +
        "<span style='color:#fff;font-size:6.5px;font-weight:bold;'>" +
        countSub +
        "</span>" +
        "</div>";

      sCard.text =
        "<div style='color:" +
        (isSelected ? "#ff0" : bColor) +
        ";font-size:7px;font-weight:900;line-height:8px;white-space:nowrap;'>" +
        shotShortNames[mIdx] +
        "</div>" +
        ballHtml +
        makeMiniCoinHtml(priceBadge);
    }

    // Section 3: All 3 Power Ball Cards visible at once (can activate multiple simultaneously + bulk minutes!)
    powerItemsMeta.forEach((pMeta, idx) => {
      const pCard = powerCards[idx];
      if (!pCard) return;
      const isAct = isPowerUpActive(pMeta.type);
      const timerTxt = formatPowerTimerShort(pMeta.type);
      const costTotal = 30 * shopBulkQty;

      pCard.div.style.border = isAct
        ? "2px solid #00ff66"
        : "2px solid #000";
      pCard.div.style.background = isAct ? "#064e3b" : "#111";

      const orbHtml =
        "<div style='width:22px;height:22px;border-radius:50%;background:" +
        pMeta.ballColor +
        ";border:2px solid " +
        pMeta.ringColor +
        ";box-shadow:inset -2px -2px 0 rgba(0,0,0,0.35), 0 0 5px " +
        pMeta.ballColor +
        ";display:flex;align-items:center;justify-content:center;color:#000;font-weight:900;font-size:8px;flex-shrink:0;'>" +
        pMeta.glyph +
        "</div>";

      const rightInfoHtml =
        "<div style='display:flex;flex-direction:column;align-items:flex-end;justify-content:center;line-height:10px;'>" +
        "<div style='color:" +
        pMeta.ballColor +
        ";font-size:7px;font-weight:900;white-space:nowrap;'>" +
        pMeta.title +
        "</div>" +
        "<div style='color:" +
        (isAct ? "#00ff66" : "#aaa") +
        ";font-size:6.5px;font-weight:bold;'>" +
        (isAct ? "ON " + timerTxt : "+" + shopBulkQty + " MIN") +
        "</div>" +
        "<div style='margin-top:1px;'>" +
        makeMiniCoinHtml(costTotal + "C") +
        "</div>" +
        "</div>";

      pCard.text = orbHtml + rightInfoHtml;
    });

    // Section 4: Hero Skins
    const sk = skins[selectedSkinIdx];
    const isUnlocked = saveState.unlockedSkins.includes(sk.cid);
    const isEquipped = saveState.activeSkinCid === sk.cid;

    renderSkinPreviewCanvas(sk);

    if (isEquipped) {
      shop_skin_action.text = formatCoinInnerHtml("ON", false);
    } else if (isUnlocked) {
      shop_skin_action.text = formatCoinInnerHtml("USE", false);
    } else {
      shop_skin_action.text = formatCoinInnerHtml(sk.cost, false);
    }

    const hitKillText = isAllShotsFreeForSkin(sk)
      ? "FREE SHOTS"
      : sk.tier === 0
        ? "2-Hit Kill"
        : "1-Hit Kill";
    shop_skin_label.text =
      "<div style='font-size:8.5px;font-weight:900;color:#000;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'>" +
      sk.name +
      "</div>" +
      "<div style='font-size:7.5px;color:#b91c1c;font-weight:900;white-space:nowrap;'>♥ " +
      sk.maxHp +
      " HP | ⚡ " +
      sk.maxMp +
      "</div>" +
      "<div style='font-size:7px;color:#111;font-weight:bold;white-space:nowrap;'>⚔ " +
      hitKillText +
      "</div>";

    // Section 5: Infinite Map
    if (!saveState.infiniteUnlocked) {
      shop_infinite_btn.text =
        "UNLOCK INFINITE MAP (" + prices.infiniteMap + " COINS)";
      shop_infinite_btn.div.style.color = "#ff0";
    } else if (saveState.infiniteModeActive) {
      shop_infinite_btn.text = "INFINITE MAP ACTIVE (TAP FOR CAMPAIGN)";
      shop_infinite_btn.div.style.color = "#0f0";
    } else {
      shop_infinite_btn.text = "PLAY INFINITE MAP (ENDLESS 4-WAY WORLD)";
      shop_infinite_btn.div.style.color = "#0ff";
    }
  };

  shop_container.appendChild(shop_header);
  shop_container.appendChild(shop_vitals_row);
  shop_container.appendChild(shop_shots_label);
  shop_container.appendChild(shop_shots_row);
  shop_container.appendChild(shop_powers_label);
  shop_container.appendChild(shop_powers_row);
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

      // Draw 8-bit Pixel Wings on Huck's back when 1-Minute Flying Power ("fly") is active!
      if (isPowerUpActive("fly")) {
        const flap = Math.round(Math.sin(Date.now() / 75) * 4);
        ctx.save();
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(Math.round(x - 16), Math.round(y - 6 + flap), 8, 4);
        ctx.fillRect(Math.round(x - 19), Math.round(y - 10 + flap), 7, 4);
        ctx.fillStyle = "#cceeff";
        ctx.fillRect(Math.round(x - 14), Math.round(y - 2 + flap), 6, 3);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(Math.round(x + 8), Math.round(y - 6 + flap), 8, 4);
        ctx.fillRect(Math.round(x + 12), Math.round(y - 10 + flap), 7, 4);
        ctx.fillStyle = "#cceeff";
        ctx.fillRect(Math.round(x + 8), Math.round(y - 2 + flap), 6, 3);
        ctx.restore();
      }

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

      // Orbiting 4-pixel retro sparkles for all active powers simultaneously (no boxes!)
      const activePwrList: { type: PowerUpType; color: string }[] = [];
      if (isPowerUpActive("fly"))
        activePwrList.push({ type: "fly", color: "#ffffff" });
      if (isPowerUpActive("magnet"))
        activePwrList.push({ type: "magnet", color: "#ffd700" });
      if (isPowerUpActive("shield"))
        activePwrList.push({ type: "shield", color: "#00ffcc" });
      if (isPowerUpActive("rapid"))
        activePwrList.push({ type: "rapid", color: "#ff9900" });

      if (activePwrList.length > 0) {
        const t = Date.now() / 135;
        const totalOrbs = Math.max(4, activePwrList.length * 2);
        for (let k = 0; k < totalOrbs; k++) {
          const pEntry = activePwrList[k % activePwrList.length];
          const ang = t + (k * Math.PI * 2) / totalOrbs;
          const px = Math.round(x + Math.cos(ang) * 14);
          const py = Math.round(y + Math.sin(ang) * 14);
          ctx.fillStyle = pEntry.color;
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
      const flyingActive = isPowerUpActive("fly");

      if (use_joystick && !paused) {
        this.vel.x = min(this.vel.x + dx / 3, 3);
        if (dx === 0) this.vel.x *= 0.85;
        if (Math.abs(this.vel.x) < 0.1) this.vel.x = 0;

        if (dx > 0) this.mirror = false;
        if (dx < 0) this.mirror = true;

        if (flyingActive) {
          // 1-Minute Flight mode: holding Jump or Up flies smoothly upward, releasing glides gently
          if (joystick.jump || dy > 0) {
            this.vel.y = -3.4;
            this.in_air = true;
          } else if (!this.on_ground) {
            this.vel.y = Math.min(this.vel.y + 0.16, 1.35);
          }
        } else {
          if ((joystick.jump || dy > 0) && this.on_ground) {
            this.jump(this.in_air ? 1.5 : 2);
          }

          if (
            this.vel.y > 0 &&
            !this.in_double &&
            (joystick.jump || dy > 0)
          ) {
            this.in_double = true;
            this.jump(2);
          }
        }

        this.vel.x += this.gravity.x * this.friction.x;

        this.pos.x += this.vel.x;
        this.pos.y += this.vel.y;

        if (!this.on_ground) {
          if (!flyingActive) {
            this.vel.y += this.gravity.y * this.friction.y;
          }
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
        if (this.vel.y > 9 && !mage.on_wall)
          this.set_cycle(data.mage.fast_fall);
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

        maybeSpawnCampaignFlyingBoss();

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

    this.fireWeapon = function (targetWorldPos?: { x: number; y: number }) {
      const rapidActive = isPowerUpActive("rapid");
      const baseCooldown = Math.max(110, 260 - currentSkin.tier * 20);
      const shootCooldown = rapidActive
        ? Math.max(70, Math.round(baseCooldown * 0.5))
        : baseCooldown;
      this.shoot(shootCooldown, targetWorldPos);
      this.set_cycle(data.mage.shoot);
    };

    this.shoot = function (
      cooldown: number,
      targetWorldPos?: { x: number; y: number }
    ) {
      if (this.shot || paused) return;

      const wpnMode = getActiveWeaponMode();
      const rapidFree = isPowerUpActive("rapid");
      const freeAll = isAllShotsFreeForSkin(currentSkin);
      const ammoMap = ensureShotAmmoMap();
      const shotCost = getShotCost(wpnMode, currentSkin);

      if (wpnMode === 0) {
        if (!rapidFree && !freeAll) {
          if (mana <= 0) {
            toast.makeToast("Out of PWR! Refill in Coins Shop!", 1200);
            return;
          }
          mana--;
        }
      } else if (!freeAll && !rapidFree) {
        if ((ammoMap[wpnMode] || 0) > 0) {
          ammoMap[wpnMode]--;
        } else if (coin_counter >= shotCost) {
          coin_counter -= shotCost;
          updateCoinDisplay();
        } else {
          toast.makeToast(
            "Need " +
              shotCost +
              " Coins for " +
              WEAPON_NAMES[wpnMode] +
              " shot! Switched to SINGLE.",
            1600
          );
          saveState.weaponMode = 0;
          if (updateShootButtonVisual) updateShootButtonVisual();
          update_stats();
          return;
        }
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

      const palette = getSkinShotPalette(currentSkin, wpnMode);

      if (wpnMode === 1) {
        // DOUBLE: 5 coins per shot
        mage_bullets.push(
          new (MageBullet as any)(
            { x: this.pos.x, y: this.pos.y - 5 },
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode
          )
        );
        mage_bullets.push(
          new (MageBullet as any)(
            { x: this.pos.x, y: this.pos.y + 5 },
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode
          )
        );
      } else if (wpnMode === 2) {
        // NOVA: 5 coins per shot
        mage_bullets.push(
          new (MageBullet as any)(
            { x: this.pos.x, y: this.pos.y },
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode
          )
        );
        mage_bullets.push(
          new (MageBullet as any)(
            { x: this.pos.x, y: this.pos.y - 7 },
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode
          )
        );
        mage_bullets.push(
          new (MageBullet as any)(
            { x: this.pos.x, y: this.pos.y + 7 },
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode
          )
        );
      } else if (wpnMode === 4) {
        // TSAR: 15 coins per shot — Targeted strike that hits any selected place on screen or auto-targets Flying Dragon Bosses!
        let targetPt = targetWorldPos;
        if (!targetPt) {
          let bestDist = Infinity;
          for (const fb of flying_bosses) {
            const d = Math.hypot(fb.pos.x - this.pos.x, fb.pos.y - this.pos.y);
            if (d < bestDist) {
              bestDist = d;
              targetPt = { x: fb.pos.x, y: fb.pos.y };
            }
          }
          if (!targetPt) {
            for (const en of enemies) {
              const d = Math.hypot(
                en.pos.x - this.pos.x,
                en.pos.y - this.pos.y
              );
              if (d < 280 && d < bestDist) {
                bestDist = d;
                targetPt = { x: en.pos.x, y: en.pos.y };
              }
            }
          }
          if (!targetPt) {
            targetPt = {
              x: this.pos.x + (this.mirror ? -160 : 160),
              y: this.pos.y - 20,
            };
          }
        }
        if (targetPt.x < this.pos.x) this.mirror = true;
        if (targetPt.x > this.pos.x) this.mirror = false;

        mage_bullets.push(
          new (MageBullet as any)(
            { x: this.pos.x, y: this.pos.y },
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode,
            targetPt
          )
        );
      } else {
        // SINGLE (0: free) or PLASMA (3: 10 coins per shot)
        mage_bullets.push(
          new (MageBullet as any)(
            this.pos,
            this.mirror,
            currentSkin.tier,
            palette.skinPrimary,
            palette.modeAccent,
            wpnMode
          )
        );
      }
    };
  }

  Mage.prototype = Object.create(Sprite.prototype);

  /* </Mage class> */

  /* <Enemy & Ground Stage Boss class (Boss attacks with 5 HP Plasma Balls when player is anywhere on their brick stair)> */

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
    this.lastPlasmaShotAt = 0;

    this.mirror = false;
    const color = isBoss ? 0 : Math.floor(4 * Math.random());

    this.create = function () {
      this.id = get_id();
      this.set_cycle(data.enemy[color], isBoss ? 220 : 300);
      map.data.foreground[this.id] = this;

      const a = this;
      this.interval = new Interval(function () {
        if (paused) return;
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

        // Ground Boss Plasma Ball Attack (5 HP damage):
        // Attacks whenever player is anywhere on their whole brick stair!
        if (a.isBoss && mage && !paused) {
          const dyStair = Math.abs(mage.pos.y - a.pos.y);
          const dxStair = Math.abs(mage.pos.x - a.pos.x);
          const now = Date.now();
          if (
            dyStair <= 44 &&
            dxStair <= 360 &&
            now - a.lastPlasmaShotAt >= 1650
          ) {
            a.lastPlasmaShotAt = now;
            a.mirror = mage.pos.x < a.pos.x;
            const dirX = mage.pos.x < a.pos.x ? -1 : 1;
            sound.playBossShoot();
            enemy_bullets.push(
              new (EnemyBullet as any)(
                { x: a.pos.x + dirX * 14, y: a.pos.y },
                { x: dirX * 4.2, y: 0 },
                5, // 5 HP damage
                false
              )
            );
          }
        }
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

  /* <Flying Dragon Boss class (Appears at the upper side of the map, shoots 10 HP dragon mouth fireballs, defeated ONLY by 2 Tsar shots, drops White 1-Minute Flight Coin)> */

  function FlyingBoss(this: any, tileX: number, tileY: number) {
    this.id = get_id();
    this.size = 42;
    this.maxHp = 2; // Defeated by 2 shots of TSAR!
    this.hp = this.maxHp;
    this.anchorX = (tileX + 0.5) * map.tile_size;
    this.anchorY = (tileY + 0.5) * map.tile_size;
    this.pos = { x: this.anchorX, y: this.anchorY };
    this.spawnTime = Date.now();
    this.lastDragonBreathAt = Date.now() + 600;
    this.mirror = false;
    this.mouthOpenUntil = 0;

    this.update_animation = function () {};

    this.update = function () {
      if (paused || !mage) return;
      const t = (Date.now() - this.spawnTime) / 480;
      this.pos.x = this.anchorX + Math.sin(t) * 68;
      this.pos.y = this.anchorY + Math.cos(t * 1.4) * 20;
      this.mirror = mage.pos.x < this.pos.x;

      // Dragon Mouth Fireball Attack (10 HP damage)
      const dist = Math.hypot(
        mage.pos.x - this.pos.x,
        mage.pos.y - this.pos.y
      );
      const now = Date.now();
      if (dist <= 350 && now - this.lastDragonBreathAt >= 2100) {
        this.lastDragonBreathAt = now;
        this.mouthOpenUntil = now + 520;
        const dir = this.mirror ? -1 : 1;
        const mouthX = this.pos.x + dir * 24;
        const mouthY = this.pos.y - 3;
        const angle = Math.atan2(mage.pos.y - mouthY, mage.pos.x - mouthX);
        const speed = 3.9;
        sound.playBossShoot();
        enemy_bullets.push(
          new (EnemyBullet as any)(
            { x: mouthX, y: mouthY },
            { x: Math.cos(angle) * speed, y: Math.sin(angle) * speed },
            10, // 10 HP Dragon Mouth Hit!
            true
          )
        );
      }
    };

    this.draw = function (dx: number, dy: number) {
      const cx = Math.round(dx);
      const cy = Math.round(dy);
      const dir = this.mirror ? -1 : 1;
      const now = Date.now();
      const wingCycle = Math.sin(now / 95);
      const wingY = Math.round(wingCycle * 8);
      const tailWave = Math.round(Math.sin(now / 120) * 4);
      const mouthOpen = now < this.mouthOpenUntil;

      ctx.save();

      // Helper to draw directional pixel block relative to (cx, cy) so dragon flips cleanly left/right
      const pxRect = (
        relX: number,
        relY: number,
        w: number,
        h: number,
        color: string
      ) => {
        ctx.fillStyle = color;
        if (dir === 1) {
          ctx.fillRect(cx + relX, cy + relY, w, h);
        } else {
          ctx.fillRect(cx - relX - w, cy + relY, w, h);
        }
      };

      // 1. REAR BAT-WING (behind dragon body for 3D pixel depth)
      pxRect(-8, -14 + Math.round(wingY * 0.7), 14, 10, "#450a0a");
      pxRect(-6, -12 + Math.round(wingY * 0.7), 10, 7, "#7f1d1d");

      // 2. MULTI-SEGMENT WHIPPING SPIKED DRAGON TAIL (extending behind body)
      const t1Y = Math.round(tailWave * 0.4);
      const t2Y = Math.round(tailWave * 0.8);
      const t3Y = tailWave;
      // Tail segment 1
      pxRect(-17, 1 + t1Y, 7, 6, "#111111");
      pxRect(-16, 2 + t1Y, 6, 4, "#b91c1c");
      pxRect(-15, -1 + t1Y, 2, 2, "#ffd700"); // dorsal tail spine
      // Tail segment 2
      pxRect(-23, 2 + t2Y, 7, 5, "#111111");
      pxRect(-22, 3 + t2Y, 5, 3, "#991b1b");
      pxRect(-21, 0 + t2Y, 2, 2, "#ffd700"); // dorsal tail spine
      // Tail segment 3 + Barbed Spade Tip
      pxRect(-29, 1 + t3Y, 7, 4, "#111111");
      pxRect(-28, 2 + t3Y, 5, 2, "#dc2626");
      // Arrowhead dragon tail barb
      pxRect(-33, -1 + t3Y, 5, 6, "#ffd700");
      pxRect(-35, 1 + t3Y, 3, 2, "#ffffff");

      // 3. REPTILIAN ARMORED TORSO & GOLDEN RIBBED UNDERBELLY SCALES
      pxRect(-12, -6, 22, 15, "#111111"); // black pixel outline
      pxRect(-11, -5, 20, 13, "#b91c1c"); // crimson dragon scales
      pxRect(-9, -3, 15, 8, "#dc2626"); // bright upper scales
      // Golden segmented dragon belly plates
      pxRect(-8, 4, 16, 4, "#f59e0b");
      pxRect(-6, 5, 3, 3, "#fde047");
      pxRect(-1, 5, 3, 3, "#fde047");
      pxRect(4, 5, 3, 3, "#fde047");

      // Dorsal spine ridge spikes along the dragon's back
      pxRect(-9, -9, 3, 3, "#ffd700");
      pxRect(-4, -10, 3, 4, "#ffd700");
      pxRect(1, -9, 3, 3, "#ffd700");

      // 4. HIND & FRONT CLAWED DRAGON LEGS / TALONS
      // Hind leg + 3 sharp white talons
      pxRect(-9, 8, 6, 5, "#7f1d1d");
      pxRect(-10, 12, 2, 3, "#ffffff");
      pxRect(-7, 12, 2, 3, "#ffffff");
      pxRect(-4, 12, 2, 2, "#ffffff");
      // Front leg + talons
      pxRect(4, 8, 5, 5, "#991b1b");
      pxRect(4, 12, 2, 3, "#ffffff");
      pxRect(7, 12, 2, 3, "#ffffff");

      // 5. LARGE FOREGROUND BAT-MEMBRANE DRAGON WING (flapping with wing-claw & finger struts)
      const wy = -16 + wingY;
      // Wing bone leading edge & thumb claw
      pxRect(-10, wy, 20, 3, "#111111");
      pxRect(-9, wy + 1, 18, 2, "#f59e0b");
      pxRect(8, wy - 2, 3, 3, "#ffffff"); // wing tip talon
      // Scalloped bat-wing membrane
      pxRect(-12, wy + 3, 21, 10, "#111111");
      pxRect(-11, wy + 3, 19, 8, "#dc2626");
      pxRect(-9, wy + 5, 15, 5, "#991b1b");
      // Wing finger bone struts
      pxRect(-6, wy + 3, 2, 9, "#f59e0b");
      pxRect(0, wy + 3, 2, 8, "#f59e0b");
      pxRect(5, wy + 3, 2, 7, "#f59e0b");

      // 6. SERPENTINE ARCHED DRAGON NECK
      pxRect(7, -10, 8, 9, "#111111");
      pxRect(8, -9, 6, 7, "#b91c1c");
      pxRect(11, -7, 3, 5, "#f59e0b"); // throat scales

      // 7. AUTHENTIC PIXEL DRAGON HEAD, SWEPT HORNS, SNOUT, FANGS & FLAME JAW
      // Swept-back curved twin dragon horns
      pxRect(5, -16, 7, 3, "#111111");
      pxRect(6, -15, 6, 2, "#fbbf24");
      pxRect(2, -19, 5, 3, "#fde047");
      pxRect(0, -20, 2, 2, "#ffffff"); // horn tip

      // Cranium & fierce brow ridge
      pxRect(10, -14, 11, 8, "#111111");
      pxRect(11, -13, 9, 6, "#dc2626");
      pxRect(13, -14, 6, 2, "#f59e0b"); // armored brow

      // Elongated Dragon Upper Snout & Nostril
      pxRect(18, -12, 10, 6, "#111111");
      pxRect(18, -11, 9, 4, "#ef4444");
      pxRect(25, -13, 2, 2, "#ffd700"); // nasal horn spike
      pxRect(24, -10, 2, 2, "#111111"); // dragon nostril

      // Glowing Slitted Reptile Eye
      pxRect(14, -11, 4, 3, "#fef08a");
      pxRect(16, -11, 1, 3, "#000000"); // vertical reptile slit pupil

      // Upper Jagged White Dragon Fangs
      pxRect(19, -6, 2, 2, "#ffffff");
      pxRect(22, -6, 2, 3, "#ffffff");
      pxRect(25, -6, 2, 2, "#ffffff");

      // Lower Dragon Jaw (hinges wide open with furnace fire when breathing 10 HP fireballs!)
      if (mouthOpen) {
        // Inner furnace fire glow inside open dragon jaws
        pxRect(17, -6, 10, 5, "#ff4500");
        pxRect(19, -5, 8, 3, "#fde047");
        pxRect(24, -5, 6, 3, "#ffffff"); // fireball ignition spark
        // Dropped lower jaw + bottom fangs
        pxRect(14, -2, 12, 4, "#111111");
        pxRect(15, -1, 10, 2, "#991b1b");
        pxRect(20, -3, 2, 2, "#ffffff");
        pxRect(24, -3, 2, 2, "#ffffff");
      } else {
        // Closed lower jaw + smoke puff from nostril
        pxRect(15, -6, 11, 4, "#111111");
        pxRect(16, -5, 9, 2, "#991b1b");
        if (Math.floor(now / 250) % 2 === 0) {
          pxRect(27, -13, 2, 2, "#cbd5e1");
        }
      }

      // Retro 2-Hit Tsar HP Bar above Flying Dragon Boss
      const barW = 34;
      const barX = cx - 17;
      const barY = cy - 26;
      ctx.fillStyle = "#000";
      ctx.fillRect(barX - 1, barY - 1, barW + 2, 5);
      ctx.fillStyle = "#450a0a";
      ctx.fillRect(barX, barY, barW, 3);
      ctx.fillStyle = "#ff0055";
      ctx.fillRect(
        barX,
        barY,
        Math.max(0, Math.round((this.hp / this.maxHp) * barW)),
        3
      );

      // Retro pixel targeting reticle on Flying Dragon Boss when TSAR is selected
      if (getActiveWeaponMode() === 4) {
        const pulse = Math.round(Math.sin(now / 110) * 2);
        const r = 21 + pulse;
        ctx.fillStyle = "#ff0055";
        ctx.fillRect(cx - r, cy - 1, 6, 2);
        ctx.fillRect(cx + r - 6, cy - 1, 6, 2);
        ctx.fillRect(cx - 1, cy - r, 2, 6);
        ctx.fillRect(cx - 1, cy + r - 6, 2, 6);
      }

      ctx.restore();
    };

    map.data.foreground[this.id] = this;
  }

  /* </Flying Dragon Boss class> */

  /* <EnemyBullet class (Ground Boss 5 HP Plasma Ball & Flying Dragon Boss 10 HP Mouth Fireball)> */

  function EnemyBullet(
    this: any,
    startPos: { x: number; y: number },
    vel: { x: number; y: number },
    damage: number,
    isDragonBreath: boolean
  ) {
    this.id = get_id();
    this.pos = { x: startPos.x, y: startPos.y };
    this.vel = { x: vel.x, y: vel.y };
    this.damage = damage;
    this.isDragonBreath = isDragonBreath;
    this.kind = isDragonBreath ? "dragon_fire" : "boss_plasma";
    this.size = isDragonBreath ? 16 : 14;
    this.spawnTime = Date.now();

    this.update_animation = function () {};

    this.update = function () {
      if (paused) return;
      this.pos.x += this.vel.x;
      this.pos.y += this.vel.y;
    };

    this.draw = function (dx: number, dy: number) {
      const cx = Math.round(dx);
      const cy = Math.round(dy);
      ctx.save();
      if (this.isDragonBreath) {
        // 10 HP Dragon Mouth Fireball
        ctx.fillStyle = "#000";
        ctx.fillRect(cx - 7, cy - 7, 14, 14);
        ctx.fillStyle = "#ff2200";
        ctx.fillRect(cx - 6, cy - 6, 12, 12);
        ctx.fillStyle = "#ffaa00";
        ctx.fillRect(cx - 4, cy - 4, 8, 8);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(cx - 2, cy - 2, 4, 4);
      } else {
        // 5 HP Ground Boss Plasma Ball
        ctx.fillStyle = "#000";
        ctx.fillRect(cx - 6, cy - 6, 12, 12);
        ctx.fillStyle = "#9900ff";
        ctx.fillRect(cx - 5, cy - 5, 10, 10);
        ctx.fillStyle = "#00ffff";
        ctx.fillRect(cx - 3, cy - 3, 6, 6);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(cx - 1, cy - 1, 2, 2);
      }
      ctx.restore();
    };

    map.data.foreground[this.id] = this;
  }

  /* </EnemyBullet class> */

  /* <Projectile class (Distinct ball color per Hero Skin AND per Shot Type + Targeted TSAR Shot)> */

  function MageBullet(
    this: any,
    pos: { x: number; y: number },
    mirror: boolean,
    skinTier = 0,
    skinPrimaryColor = "#ff3b30",
    modeAccentColor = "#ffffff",
    weaponMode = 0,
    targetPos?: { x: number; y: number }
  ) {
    (Sprite as any).call(this);
    this.pos = { x: pos.x, y: pos.y };
    this.skinTier = skinTier;
    this.weaponMode = weaponMode;
    this.skinPrimaryColor = skinPrimaryColor;
    this.modeAccentColor = modeAccentColor;
    this.palette = {
      ring: skinPrimaryColor,
      core: modeAccentColor,
    };
    this.targetPos = targetPos ? { x: targetPos.x, y: targetPos.y } : null;
    this.targetX = targetPos ? targetPos.x : undefined;
    this.targetY = targetPos ? targetPos.y : undefined;
    this.damage =
      weaponMode === 4
        ? 10
        : weaponMode === 3
          ? 4
          : skinTier === 0
            ? 1
            : 2;
    this.pierceLeft = weaponMode === 4 ? 3 : weaponMode >= 2 ? 2 : 1;
    this.size = weaponMode === 4 ? 28 : Math.min(34, 22 + skinTier);
    this.mirror = mirror;

    const speedDivisor = Math.max(1.85, 3.0 - skinTier * 0.12);
    const baseSpeed = map.tile_size / speedDivisor;
    if (this.weaponMode === 4 && this.targetPos) {
      const ang = Math.atan2(
        this.targetPos.y - this.pos.y,
        this.targetPos.x - this.pos.x
      );
      this.vx = Math.cos(ang) * (baseSpeed * 1.15);
      this.vy = Math.sin(ang) * (baseSpeed * 1.15);
    } else {
      this.vx = this.mirror ? -baseSpeed : baseSpeed;
      this.vy = 0;
    }

    this.create = function () {
      this.id = get_id();
      this.set_cycle(data.bullet.move, 500);
      map.data.foreground[this.id] = this;
      const a = this;
      this.interval = new Interval(function () {
        if (paused) return;
        a.pos.x += a.vx;
        a.pos.y += a.vy;
      }, 16);
    };

    this.draw = function (x: number, y: number) {
      const cx = Math.round(x);
      const cy = Math.round(y);

      this.blit(
        cx - this.size / 2,
        cy - this.size / 2,
        this.mirror,
        this.size,
        this.size
      );

      // Distinct per-Skin AND per-Shot-Type 8-bit pixel ball aura & core
      ctx.save();
      const r =
        this.weaponMode === 4
          ? 8
          : this.weaponMode === 3
            ? 6
            : this.weaponMode >= 1
              ? 5
              : 4;

      ctx.fillStyle = "#000000";
      ctx.fillRect(cx - r - 1, cy - r - 1, (r + 1) * 2, (r + 1) * 2);
      ctx.fillStyle = this.skinPrimaryColor;
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

      const coreR = Math.max(2, r - 2);
      ctx.fillStyle = this.modeAccentColor;
      ctx.fillRect(cx - coreR, cy - coreR, coreR * 2, coreR * 2);

      if (this.weaponMode === 4) {
        ctx.fillStyle = "#ffd700";
        ctx.fillRect(cx - 2, cy - 2, 4, 4);
        if (this.targetPos) {
          const tx = Math.round(this.targetPos.x + map.offset.x);
          const ty = Math.round(this.targetPos.y + map.offset.y);
          ctx.fillStyle = "#ff0055";
          ctx.fillRect(tx - 8, ty - 1, 16, 2);
          ctx.fillRect(tx - 1, ty - 8, 2, 16);
        }
      }
      ctx.restore();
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

  /* <Retro Power-Up Pickup class (White Flight Coin "fly" from Flying Bosses + 2x Coin Collector "magnet" + Shield "shield" + Rapid "rapid" — all last 1 Minute)> */

  function PowerUp(
    this: any,
    worldPxX: number,
    worldPxY: number,
    pType?: "magnet" | "rapid" | "shield" | "fly"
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

      if (this.type === "fly") {
        // Small White Coin like 2x Coin Collector coin type, dropped by Flying Dragon Bosses (grants 1 Minute Flight!)
        ctx.fillStyle = "#000000";
        ctx.fillRect(px + 2, py, 10, 14);
        ctx.fillRect(px, py + 2, 14, 10);

        ctx.fillStyle = "#ffffff";
        ctx.fillRect(px + 3, py + 1, 8, 12);
        ctx.fillRect(px + 1, py + 3, 12, 8);

        ctx.fillStyle = "#88ccff";
        ctx.fillRect(px + 6, py + 3, 2, 8);
        ctx.fillStyle = "#000000";
        ctx.fillRect(px + 4, py + 5, 2, 4);
        ctx.fillRect(px + 8, py + 5, 2, 4);
        return;
      }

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
        ctx.fillRect(px + 4, py + 4, 2, 6);
        ctx.fillRect(px + 8, py + 4, 2, 6);
        ctx.fillRect(px + 4, py + 8, 6, 2);
      } else if (this.type === "rapid") {
        ctx.fillRect(px + 7, py + 3, 3, 3);
        ctx.fillRect(px + 5, py + 6, 4, 2);
        ctx.fillRect(px + 4, py + 8, 3, 3);
      } else {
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
  let campaignFlyingBossSpawnedForStage = false;

  const maybeSpawnCampaignFlyingBoss = () => {
    if (
      saveState.infiniteModeActive ||
      campaignFlyingBossSpawnedForStage ||
      !mage ||
      !map ||
      !map.data ||
      !map.data.background
    ) {
      return;
    }
    const totalRows = map.data.background.length || 0;
    if (totalRows <= 0) return;
    const playerTileY = mage.pos.y / map.tile_size;
    // When player climbs to the upper side of the map, a Flying Dragon Boss appears!
    if (playerTileY < totalRows * 0.55) {
      campaignFlyingBossSpawnedForStage = true;
      const spawnTileX = Math.max(
        4,
        Math.floor(mage.pos.x / map.tile_size) + 3
      );
      const spawnTileY = Math.max(3, Math.floor(playerTileY) - 3);
      flying_bosses.push(new (FlyingBoss as any)(spawnTileX, spawnTileY));
      toast.makeToast(
        "FLYING DRAGON BOSS ABOVE! Use TSAR shot (15c) & tap to defeat (2 hits)!",
        2400
      );
    }
  };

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

      // Spawn coins, enemies, ground bosses, and upper-sky Flying Dragon Bosses for this chunk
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
        if (chunk.data.flyingBosses) {
          for (const fbSpawn of chunk.data.flyingBosses) {
            flying_bosses.push(
              new (FlyingBoss as any)(
                fbSpawn.worldTileX,
                fbSpawn.worldTileY
              )
            );
          }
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

      // Draw retro Tsar strike shockwave explosions
      for (let ei = tsar_explosions.length - 1; ei >= 0; ei--) {
        const ex = tsar_explosions[ei];
        const sx = ex.x + this.offset.x;
        const sy = ex.y + this.offset.y;
        const progress = 1 - ex.ticksLeft / ex.maxTicks;
        const radius = Math.max(4, Math.floor(ex.maxRadius * progress));

        ctx.save();
        ctx.strokeStyle = ex.ticksLeft % 2 === 0 ? "#ffffff" : ex.color;
        ctx.lineWidth = 4;
        ctx.strokeRect(sx - radius, sy - radius, radius * 2, radius * 2);

        ctx.fillStyle =
          ex.ticksLeft % 2 === 0
            ? "rgba(255, 255, 255, 0.45)"
            : "rgba(255, 34, 0, 0.38)";
        ctx.fillRect(
          sx - Math.floor(radius * 0.65),
          sy - Math.floor(radius * 0.65),
          Math.floor(radius * 1.3),
          Math.floor(radius * 1.3)
        );
        ctx.restore();

        if (!paused) {
          ex.ticksLeft--;
          if (ex.ticksLeft <= 0) {
            tsar_explosions.splice(ei, 1);
          }
        }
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
        maybeSpawnCampaignFlyingBoss();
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
        if (
          self.map.data.foreground[i] instanceof Enemy ||
          self.map.data.foreground[i] instanceof FlyingBoss
        ) {
          const enemy: any = self.map.data.foreground[i];
          mctx.fillStyle =
            enemy instanceof FlyingBoss
              ? "#ff3300"
              : colors.enemy
                ? colors.enemy
                : "rgba(0,0,0,0)";
          mctx.beginPath();
          mctx.arc(
            enemy.pos.x * f,
            enemy.pos.y * f,
            enemy instanceof FlyingBoss ? tile_size * 0.85 : tile_size / 2,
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

  /* <Controls class (Single click under ? toggles move buttons; Double click resets buttons to default; Shoot button color changes per skin & shot type)> */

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

      const renderShootBtnSvg = () => {
        const mode = getActiveWeaponMode();
        const pal = getSkinShotPalette(currentSkin, mode);
        if (mode === 4) {
          // TSAR targeted crosshair button graphic in the skin+shot palette
          return (
            "<svg width='50' height='50' style='background:rgba(0,0,0,0);'>" +
            "<circle fill='" +
            pal.btnFill +
            "' stroke='" +
            pal.ring +
            "' stroke-width='2.5' cx='25' cy='25' r='16'></circle>" +
            "<circle fill='" +
            pal.core +
            "' cx='25' cy='25' r='5'></circle>" +
            "<line x1='25' y1='4' x2='25' y2='14' stroke='" +
            pal.core +
            "' stroke-width='2'/>" +
            "<line x1='25' y1='36' x2='25' y2='46' stroke='" +
            pal.core +
            "' stroke-width='2'/>" +
            "<line x1='4' y1='25' x2='14' y2='25' stroke='" +
            pal.core +
            "' stroke-width='2'/>" +
            "<line x1='36' y1='25' x2='46' y2='25' stroke='" +
            pal.core +
            "' stroke-width='2'/>" +
            "</svg>"
          );
        }
        return (
          "<svg width='50' height='50' style='background:rgba(0,0,0,0);'>" +
          "<circle fill='" +
          pal.btnFill +
          "' stroke='" +
          pal.ring +
          "' stroke-width='2.5' cx='25' cy='25' r='15'></circle>" +
          "<circle fill='" +
          pal.core +
          "' cx='25' cy='25' r='6'></circle>" +
          "</svg>"
        );
      };

      updateShootButtonVisual = () => {
        if (!shoot_div) return;
        const mode = getActiveWeaponMode();
        const pal = getSkinShotPalette(currentSkin, mode);
        shoot_div.innerHTML = renderShootBtnSvg();
        if (!self.drag) {
          shoot_div.style.borderColor = pal.ring;
          shoot_div.style.boxShadow = "0 0 8px " + pal.glow;
        }
      };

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
          svg: renderShootBtnSvg(),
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

      updateShootButtonVisual();

      // Tap / Click anywhere on the game canvas to aim & fire TSAR directly at that spot!
      c.addEventListener("pointerdown", function (ev: PointerEvent) {
        if (paused || self.drag || !mage || !map) return;
        if (getActiveWeaponMode() === 4) {
          const pt = to_virtual_coords(ev.clientX, ev.clientY);
          const worldX = pt.x - map.offset.x;
          const worldY = pt.y - map.offset.y;
          mage.fireWeapon({ x: worldX, y: worldY });
        }
      });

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
        updateShootButtonVisual();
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
            updateShootButtonVisual();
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
    for (const i in enemy_bullets) {
      delete map.data.foreground[enemy_bullets[i].id];
    }
    enemy_bullets = [];
    tsar_explosions = [];
  };

  const delete_all_enemies = function () {
    for (const i in enemies) {
      delete enemies[i].interval;
      delete map.data.foreground[enemies[i].id];
    }
    enemies = [];
    for (const i in flying_bosses) {
      delete map.data.foreground[flying_bosses[i].id];
    }
    flying_bosses = [];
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

  /* <Mage - Coin & Power-Up collision (All Power-Ups last 1 Full Minute = 60,000ms, including White Flight Coin)> */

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

    // Check Power-Up pickups (1 full minute = 60,000ms duration, stacks & works alongside all other powers!)
    for (let i = powerups.length - 1; i >= 0; i--) {
      const pObj = powerups[i];
      const dx = Math.abs(mage.pos.x - pObj.pos.x);
      const dy = Math.abs(mage.pos.y - pObj.pos.y);
      if (dx < 24 && dy < 24) {
        addPowerUpMinutes(pObj.type, 1);
        sound.playPowerUp();
        delete map.data.foreground[pObj.id];
        powerups.splice(i, 1);
        const remText = formatPowerTimerShort(pObj.type);
        const label =
          pObj.type === "fly"
            ? "WHITE FLIGHT COIN: FLY (" + remText + ")!"
            : pObj.type === "magnet"
              ? "2X COIN COLLECTOR (" + remText + ")!"
              : pObj.type === "rapid"
                ? "RAPID FIRE + FREE PWR (" + remText + ")!"
                : "ENEMY & LAVA SHIELD (" + remText + ")!";
        toast.makeToast("POWER-UP: " + label, 2200);
      }
    }
  };

  /* </Mage - Coin & Power-Up collision> */

  /* <Projectile collision (Flying Dragon Bosses defeated ONLY by 2 shots of TSAR, dropping White Flight Coin; Normal hero takes 2 hits per enemy, pro skins 1 hit)> */

  const defeatFlyingBoss = function (fbIndex: number) {
    const fb = flying_bosses[fbIndex];
    if (!fb) return;
    const dropX = fb.pos.x;
    const dropY = fb.pos.y;
    delete map.data.foreground[fb.id];
    flying_bosses.splice(fbIndex, 1);

    saveState.totalKills++;
    saveState.bossesDefeated = (saveState.bossesDefeated || 0) + 1;
    coin_counter += 35;
    sound.playBossKill();
    updateCoinDisplay();

    // Guaranteed White Flight Coin drop that lets the player fly for 1 minute!
    powerups.push(new (PowerUp as any)(dropX, dropY, "fly"));
    toast.makeToast(
      "FLYING DRAGON DEFEATED! WHITE 1-MIN FLIGHT COIN DROPPED!",
      2400
    );
  };

  const triggerTsarDetonation = function (
    wx: number,
    wy: number,
    color: string,
    directFbIndex: number = -1
  ) {
    sound.playTsarBoom();
    tsar_explosions.push({
      x: wx,
      y: wy,
      ticksLeft: 16,
      maxTicks: 16,
      maxRadius: 56,
      color: color || "#ff2200",
    });

    // Hit Flying Dragon Bosses in the Tsar blast radius (2 Tsar shots defeat a Flying Dragon Boss)
    for (let fbi = flying_bosses.length - 1; fbi >= 0; fbi--) {
      const fb = flying_bosses[fbi];
      const dist = Math.hypot(fb.pos.x - wx, fb.pos.y - wy);
      if (fbi === directFbIndex || dist <= 64) {
        fb.hp -= 1;
        if (fb.hp <= 0) {
          defeatFlyingBoss(fbi);
        } else {
          sound.playHit();
          toast.makeToast(
            "TSAR HIT FLYING DRAGON! (" + fb.hp + "/2 TSAR LEFT)",
            1600
          );
        }
      }
    }

    // Also obliterate any ground enemies/bosses caught in the Tsar blast radius
    for (let j = enemies.length - 1; j >= 0; j--) {
      const e = enemies[j];
      const dist = Math.hypot(e.pos.x - wx, e.pos.y - wy);
      if (dist <= 56) {
        e.hp -= 12;
        if (e.hp <= 0) {
          const killedBoss = Boolean(e.isBoss);
          const dropX = e.pos.x;
          const dropY = e.pos.y;
          const e_pos = get_index(e.pos);
          delete map.data.foreground[e.id];
          delete e.interval;
          enemies.splice(j, 1);
          saveState.totalKills++;
          if (killedBoss) {
            saveState.bossesDefeated = (saveState.bossesDefeated || 0) + 1;
            coin_counter += 25;
            sound.playBossKill();
            updateCoinDisplay();
            for (let ox = -1; ox <= 1; ox++) {
              spawnCoinAtTile(e_pos[0] + ox, e_pos[1]);
            }
            powerups.push(new (PowerUp as any)(dropX, dropY));
          } else {
            sound.playEnemyKill();
            persistProgress();
          }
        }
      }
    }
  };

  const handle_bullet_collision = function () {
    for (let i = mage_bullets.length - 1; i >= 0; i--) {
      const m = mage_bullets[i];
      if (!m) continue;

      // 1. Check if a TSAR shot reached its player-selected target spot
      if (
        m.weaponMode === 4 &&
        m.targetX !== undefined &&
        m.targetY !== undefined
      ) {
        const distToTarget = Math.hypot(
          m.pos.x - m.targetX,
          m.pos.y - m.targetY
        );
        if (distToTarget <= 12) {
          const bx = m.targetX;
          const by = m.targetY;
          const bColor = m.palette?.ring || "#ff2200";
          delete m.interval;
          delete map.data.foreground[m.id];
          mage_bullets.splice(i, 1);
          triggerTsarDetonation(bx, by, bColor, -1);
          continue;
        }
      }

      // 2. Check collision with Flying Dragon Bosses (ONLY defeated by TSAR shots!)
      let hitFlyingBoss = false;
      for (let fbi = flying_bosses.length - 1; fbi >= 0; fbi--) {
        const fb = flying_bosses[fbi];
        const dist = Math.hypot(m.pos.x - fb.pos.x, m.pos.y - fb.pos.y);
        if (dist <= 26) {
          const bx = fb.pos.x;
          const by = fb.pos.y;
          const bColor = m.palette?.ring || "#ff2200";
          const isTsar = m.weaponMode === 4;
          delete m.interval;
          delete map.data.foreground[m.id];
          mage_bullets.splice(i, 1);

          if (isTsar) {
            triggerTsarDetonation(bx, by, bColor, fbi);
          } else {
            sound.playHit();
            toast.makeToast(
              "Flying Dragon Scales! Select TSAR shot (15c) to defeat!",
              1600
            );
          }
          hitFlyingBoss = true;
          break;
        }
      }
      if (hitFlyingBoss) continue;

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

        if (m.weaponMode === 4) {
          triggerTsarDetonation(m.pos.x, m.pos.y, m.palette?.ring || "#ff2200");
        }
        delete m.interval;
        delete map.data.foreground[m.id];
        mage_bullets.splice(i, 1);
        return;
      }

      /* Solid wall collisions (TSAR passes through air until target or detonates on impact) */
      if (map.data.solid_tiles.includes(hitTile)) {
        if (m.weaponMode === 4) {
          triggerTsarDetonation(m.pos.x, m.pos.y, m.palette?.ring || "#ff2200");
        }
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
          if (m.weaponMode === 4) {
            const bx = e.pos.x;
            const by = e.pos.y;
            const bColor = m.palette?.ring || "#ff2200";
            delete m.interval;
            delete map.data.foreground[m.id];
            mage_bullets.splice(i, 1);
            triggerTsarDetonation(bx, by, bColor, -1);
            return;
          }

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

  /* <Enemy, Boss Plasma Ball (5 HP), and Flying Dragon Fireball (10 HP) collision> */

  const handle_enemy_collision = function () {
    if (paused) return;

    // 1. Check Boss Plasma Balls (5 HP) & Flying Dragon Boss Mouth Fireballs (10 HP)
    for (let i = enemy_bullets.length - 1; i >= 0; i--) {
      const eb = enemy_bullets[i];
      if (!eb) continue;
      const dist = Math.hypot(eb.pos.x - mage.pos.x, eb.pos.y - mage.pos.y);
      const hitRadius = eb.kind === "dragon_fire" ? 20 : 17;
      if (dist <= hitRadius) {
        const dmg = eb.damage || (eb.kind === "dragon_fire" ? 10 : 5);
        const isDragon = eb.kind === "dragon_fire";
        delete map.data.foreground[eb.id];
        enemy_bullets.splice(i, 1);

        if (!mage.invincible && !isPowerUpActive("shield")) {
          sound.playHit();
          health -= dmg;
          update_stats();
          toast.makeToast(
            (isDragon
              ? "Dragon Mouth Fire! -" + dmg + " HP! ("
              : "Boss Plasma Hit! -" + dmg + " HP! (") +
              Math.max(0, health) +
              "/" +
              max_health +
              " HP)",
            1800
          );
          mage.invincible = true;
          setTimeout(function () {
            mage.invincible = false;
          }, 1000);
        }
        return;
      }
    }

    // 2. Check Flying Dragon Boss direct body collision (10 HP)
    for (let i = flying_bosses.length - 1; i >= 0; i--) {
      const fb = flying_bosses[i];
      const dist = Math.hypot(fb.pos.x - mage.pos.x, fb.pos.y - mage.pos.y);
      if (
        dist <= 24 &&
        !mage.invincible &&
        !isPowerUpActive("shield")
      ) {
        sound.playHit();
        health -= 10;
        update_stats();
        toast.makeToast(
          "Flying Dragon Strike! -10 HP! (" +
            Math.max(0, health) +
            "/" +
            max_health +
            " HP)",
          1800
        );
        mage.invincible = true;
        setTimeout(function () {
          mage.invincible = false;
        }, 1000);
        return;
      }
    }

    // 3. Check Ground Enemies & Ground Boss contact
    for (let i = enemies.length - 1; i >= 0; i--) {
      const e = enemies[i],
        e_pos = get_index(e.pos),
        m_pos = get_index(mage.pos);
      if (
        e_pos[0] == m_pos[0] &&
        e_pos[1] == m_pos[1] &&
        !mage.invincible &&
        !isPowerUpActive("shield")
      ) {
        sound.playHit();
        const contactDmg = e.isBoss ? 5 : 1;
        health -= contactDmg;
        update_stats();
        toast.makeToast(
          (e.isBoss ? "Boss Hit! -5 HP! " : "Hit! ") +
            "Heart Armor: " +
            Math.max(0, health) +
            "/" +
            max_health +
            " HP"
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
    health = restored.health || health;
    mana = restored.mana || mana;
    saveState.unlockedSkins = restored.unlockedSkins;
    saveState.activeSkinCid = restored.activeSkinCid;
    saveState.infiniteUnlocked = restored.infiniteUnlocked;
    saveState.totalKills = restored.totalKills;
    saveState.bestCoins = restored.bestCoins;
    saveState.highestInfiniteFloor = restored.highestInfiniteFloor;
    saveState.lastDailyClaimDay = restored.lastDailyClaimDay;
    saveState.dailyStreak = restored.dailyStreak;
    saveState.weaponMode = restored.weaponMode;
    saveState.shotAmmo = restored.shotAmmo || { 1: 0, 2: 0, 3: 0, 4: 0 };
    saveState.activePowerUps = restored.activePowerUps || {};
    if (restored.activePowerUps) {
      activePowerUps.fly = Number(restored.activePowerUps.fly || 0);
      activePowerUps.magnet = Number(restored.activePowerUps.magnet || 0);
      activePowerUps.shield = Number(restored.activePowerUps.shield || 0);
      activePowerUps.rapid = Number(restored.activePowerUps.rapid || 0);
    }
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
