/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export const CHUNK_SIZE = 16; // 16x16 tiles per chunk (512x512 px)

export interface InfiniteChunkSpawn {
  worldTileX: number;
  worldTileY: number;
}

export interface InfiniteChunkData {
  cx: number;
  cy: number;
  tiles: number[][]; // 16x16 tile IDs (0 = air, 1 = brick, 5 = lava, 6 = secret treasure brick)
  coins: InfiniteChunkSpawn[];
  enemies: InfiniteChunkSpawn[];
  bosses: InfiniteChunkSpawn[];
  flyingBosses: InfiniteChunkSpawn[];
}

/**
 * Deterministic 2D hash so chunk (cx, cy) has consistent, engaging Gen-Z retro
 * dungeon platforms, climbable staircases, treasure pockets, and enemy patrols.
 */
function hashCoords(cx: number, cy: number, salt: number): number {
  let h =
    Math.imul(cx, 374761393) ^
    Math.imul(cy, 668265263) ^
    Math.imul(salt, 1442695041);
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Dynamically generates a 16x16 tile chunk at any (cx, cy) coordinate in infinite 2D space
 * (up, down, left, or right) as the player approaches it.
 * All 4 borders have guaranteed open passages and stepping ledges so the player can
 * travel endlessly in every direction without ever hitting a boundary wall.
 */
export function generateInfiniteChunk(
  cx: number,
  cy: number,
  sessionSeed = 777
): InfiniteChunkData {
  const tiles: number[][] = [];
  for (let y = 0; y < CHUNK_SIZE; y++) {
    const row: number[] = [];
    for (let x = 0; x < CHUNK_SIZE; x++) {
      row.push(0);
    }
    tiles.push(row);
  }

  const coins: InfiniteChunkSpawn[] = [];
  const enemies: InfiniteChunkSpawn[] = [];
  const bosses: InfiniteChunkSpawn[] = [];
  const flyingBosses: InfiniteChunkSpawn[] = [];

  let step = 1;
  const rand = () => {
    step++;
    return hashCoords(cx, cy, sessionSeed + step * 31);
  };

  // Origin chunk (0, 0) has a welcoming central platform where Huck spawns
  if (cx === 0 && cy === 0) {
    for (let x = 3; x <= 12; x++) {
      tiles[10][x] = 1;
    }
    for (let x = 1; x <= 4; x++) {
      tiles[6][x] = 1;
    }
    // One secret breakable treasure brick on origin chunk so players can test it immediately
    tiles[6][4] = 6;
    for (let x = 11; x <= 14; x++) {
      tiles[6][x] = 1;
    }
    for (let x = 5; x <= 10; x++) {
      tiles[3][x] = 1;
    }
    for (let x = 2; x <= 6; x++) {
      tiles[14][x] = 1;
    }
    for (let x = 9; x <= 13; x++) {
      tiles[14][x] = 1;
    }
    coins.push(
      { worldTileX: 5, worldTileY: 2 },
      { worldTileX: 8, worldTileY: 2 },
      { worldTileX: 10, worldTileY: 2 },
      { worldTileX: 2, worldTileY: 5 },
      { worldTileX: 13, worldTileY: 5 }
    );
    return { cx, cy, tiles, coins, enemies, bosses, flyingBosses };
  }

  const chunkDist = Math.abs(cx) + Math.abs(cy);
  let bossSpawnedInChunk = false;

  // When player goes UP (cy <= -1), Flying Dragon Bosses always patrol the upper skies!
  if (cy <= -1) {
    flyingBosses.push({
      worldTileX: cx * CHUNK_SIZE + 8,
      worldTileY: cy * CHUNK_SIZE + 5,
    });
  }

  // Build 4 vertical tiers per chunk (rows 3, 7, 11, 14) so jumping up/down is always reachable
  const rows = [3, 7, 11, 14];
  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const ry = rows[rIdx];
    let x = 1 + Math.floor(rand() * 2);
    while (x < CHUNK_SIZE - 2) {
      const platLen = 3 + Math.floor(rand() * 5);
      const gapLen = 2 + Math.floor(rand() * 3);
      const endX = Math.min(CHUNK_SIZE - 1, x + platLen);

      for (let px = x; px < endX; px++) {
        tiles[ry][px] = 1;
      }

      // Add occasional vertical wall pillar with a breakable Secret Treasure Brick (tile 6)
      if (platLen >= 5 && ry >= 7 && rand() < 0.38) {
        const pillarX = x + Math.floor(platLen / 2);
        tiles[ry - 1][pillarX] = rand() < 0.55 ? 6 : 1;
        tiles[ry - 2][pillarX] = 1;
      } else if (platLen >= 4 && rand() < 0.25) {
        // Occasional secret treasure block embedded in platform edge
        tiles[ry][x] = 6;
      }

      // Add occasional glowing lava block in the middle of long platforms
      if (platLen >= 6 && rand() < 0.22) {
        const lavaX = x + Math.floor(platLen / 2);
        tiles[ry][lavaX] = 5;
      }

      // Spawn coins along or above platforms
      if (rand() < 0.75) {
        const coinX = cx * CHUNK_SIZE + x + Math.floor((endX - x) / 2);
        const coinY = cy * CHUNK_SIZE + (ry - 1);
        coins.push({ worldTileX: coinX, worldTileY: coinY });
      }
      if (platLen >= 5 && rand() < 0.55) {
        const coinX2 = cx * CHUNK_SIZE + x + 1;
        const coinY2 = cy * CHUNK_SIZE + (ry - 2);
        coins.push({ worldTileX: coinX2, worldTileY: coinY2 });
      }

      // Spawn Giant Stage Boss on wide platforms
      if (
        !bossSpawnedInChunk &&
        chunkDist >= 1 &&
        platLen >= 5 &&
        ry >= 7 &&
        rand() < 0.65
      ) {
        const bossLocalX = x + Math.floor(platLen / 2);
        if (tiles[ry][bossLocalX] === 1 && tiles[ry - 1][bossLocalX] === 0) {
          bosses.push({
            worldTileX: cx * CHUNK_SIZE + bossLocalX,
            worldTileY: cy * CHUNK_SIZE + (ry - 1),
          });
          bossSpawnedInChunk = true;
        }
      } else if (platLen >= 4 && rand() < 0.52) {
        // Spawn patrolling enemy on solid platform (never on lava)
        const enemyLocalX = x + 1;
        if (tiles[ry][enemyLocalX] === 1 && tiles[ry - 1][enemyLocalX] === 0) {
          enemies.push({
            worldTileX: cx * CHUNK_SIZE + enemyLocalX,
            worldTileY: cy * CHUNK_SIZE + (ry - 1),
          });
        }
      }

      x += platLen + gapLen;
    }
  }

  // Ensure smooth cross-chunk connectors on left/right/top/bottom edges so player can always climb & cross
  tiles[7][0] = 1;
  tiles[7][CHUNK_SIZE - 1] = 1;
  tiles[14][0] = 1;
  tiles[14][CHUNK_SIZE - 1] = 1;

  return { cx, cy, tiles, coins, enemies, bosses, flyingBosses };
}

