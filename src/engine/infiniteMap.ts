/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LevelDefinition } from "../../server/gameData";

/**
 * Generates an endless procedural 64x48 dungeon map for Infinite Mode (unlocked at 5000 coins).
 * Each floor increases coin rewards and enemy challenges, with a portal at the top-right
 * that generates the next infinite dungeon stage seamlessly offline.
 */
export function generateInfiniteLevel(stageNum: number): LevelDefinition {
  const width = 64;
  const height = 40;
  const grid: string[][] = [];

  for (let y = 0; y < height; y++) {
    const row: string[] = [];
    for (let x = 0; x < width; x++) {
      if (y === 0 || y === height - 1 || x === 0 || x === width - 1) {
        row.push("1");
      } else {
        row.push("0");
      }
    }
    grid.push(row);
  }

  // Deterministic-ish seeded random mixed with Math.random so every stage is fresh
  let seed = stageNum * 9301 + 49297;
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return (seed / 233280 + Math.random()) / 2;
  };

  // Build multi-tiered platforms from bottom to top
  for (let y = height - 4; y >= 4; y -= 3) {
    let x = 2;
    while (x < width - 4) {
      const platLen = 4 + Math.floor(rand() * 8);
      const gapLen = 2 + Math.floor(rand() * 4);
      for (let px = x; px < Math.min(width - 2, x + platLen); px++) {
        grid[y][px] = "1";
        // Occasional enemy spawn above solid platform
        if (px > x && px < x + platLen - 1 && y > 5 && rand() < 0.16) {
          grid[y - 1][px] = "9";
        }
      }
      // Occasional lava hazard in middle of long platform
      if (platLen >= 8 && y < height - 6 && rand() < 0.25) {
        const lavaMid = Math.min(width - 4, x + Math.floor(platLen / 2));
        grid[y][lavaMid] = "5";
      }
      x += platLen + gapLen;
    }
  }

  // Safe spawn platform at bottom-left
  const startX = 3;
  const startY = height - 2;
  for (let sx = 1; sx <= 8; sx++) {
    grid[height - 1][sx] = "1";
    grid[height - 2][sx] = "0";
    grid[height - 3][sx] = "0";
  }

  // Exit portal (tile 2) at top-right on a safe platform
  const endX = width - 3;
  const endY = 3;
  for (let ex = width - 9; ex <= width - 2; ex++) {
    grid[4][ex] = "1";
    grid[3][ex] = "0";
    grid[2][ex] = "0";
  }
  grid[endY][endX] = "2";

  return {
    cost: 0,
    unlocked: true,
    start: { x: startX, y: startY },
    end: { x: endX, y: endY },
    coins: Math.min(80, 35 + stageNum * 5),
    enemies: [9],
    map: grid.map((r) => r.join("")),
  };
}
