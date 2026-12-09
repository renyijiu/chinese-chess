import {
  BOARD_FILE_POSITIONS,
  BOARD_RANK_POSITIONS,
  BOARD_SPACING,
} from "../runtime/board-coordinates";

export type BoardPoint = readonly [x: number, z: number];
export type BoardSegment = readonly [start: BoardPoint, end: BoardPoint];
export type BoardOrnamentKind = "brick-impression" | "gate-cue" | "tile-medallion" | "water-swirl";

export type BoardOrnamentPlacement = Readonly<{
  footprintRadius: number;
  interactive: false;
  kind: BoardOrnamentKind;
  position: BoardPoint;
  rotation: number;
  scale: readonly [x: number, z: number];
}>;
export type ClayTilePlacement = Readonly<{ position: BoardPoint; rotation: number }>;
export type EnclosureWallPlacement = Readonly<{
  position: BoardPoint;
  scale: readonly [x: number, y: number, z: number];
}>;

export const BOARD_HIT_RADIUS = 0.52;
export const PIECE_FOOTPRINT_DIAMETER = 0.98;
export const BOARD_ORNAMENT_MARGIN = 0.06;

const FILE_MIN = Math.min(...BOARD_FILE_POSITIONS);
const FILE_MAX = Math.max(...BOARD_FILE_POSITIONS);
const RANK_MIN = Math.min(...BOARD_RANK_POSITIONS);
const RANK_MAX = Math.max(...BOARD_RANK_POSITIONS);
const ASCENDING_RANKS = [...BOARD_RANK_POSITIONS].sort((a, b) => a - b);
const SOUTH_RIVER_BANK = ASCENDING_RANKS[4] ?? -BOARD_SPACING / 2;
const NORTH_RIVER_BANK = ASCENDING_RANKS[5] ?? BOARD_SPACING / 2;
const SOUTH_PALACE_RANK = ASCENDING_RANKS[2] ?? RANK_MIN + 2 * BOARD_SPACING;
const NORTH_PALACE_RANK = ASCENDING_RANKS[7] ?? RANK_MAX - 2 * BOARD_SPACING;

function addCornerMark(segments: BoardSegment[], x: number, z: number, xd: -1 | 1, zd: -1 | 1) {
  const cx = x + xd * 0.17;
  const cz = z + zd * 0.17;
  segments.push(
    [
      [cx, cz],
      [cx - xd * 0.12, cz],
    ],
    [
      [cx, cz],
      [cx, cz - zd * 0.12],
    ],
  );
}

/** Pure, rule-correct Xiangqi line topology in scene-space X/Z coordinates. */
export function makeBoardSegments(): BoardSegment[] {
  const segments: BoardSegment[] = ASCENDING_RANKS.map((z) => [
    [FILE_MIN, z],
    [FILE_MAX, z],
  ]);
  BOARD_FILE_POSITIONS.forEach((x, index) => {
    if (index === 0 || index === BOARD_FILE_POSITIONS.length - 1) {
      segments.push([
        [x, RANK_MIN],
        [x, RANK_MAX],
      ]);
    } else {
      segments.push(
        [
          [x, RANK_MIN],
          [x, SOUTH_RIVER_BANK],
        ],
        [
          [x, NORTH_RIVER_BANK],
          [x, RANK_MAX],
        ],
      );
    }
  });
  segments.push(
    [
      [-BOARD_SPACING, RANK_MIN],
      [BOARD_SPACING, SOUTH_PALACE_RANK],
    ],
    [
      [BOARD_SPACING, RANK_MIN],
      [-BOARD_SPACING, SOUTH_PALACE_RANK],
    ],
    [
      [-BOARD_SPACING, NORTH_PALACE_RANK],
      [BOARD_SPACING, RANK_MAX],
    ],
    [
      [BOARD_SPACING, NORTH_PALACE_RANK],
      [-BOARD_SPACING, RANK_MAX],
    ],
  );

  const marked = [
    ...[-3, 3].flatMap((f) => [-2.5, 2.5].map((r) => [f * BOARD_SPACING, r * BOARD_SPACING])),
    ...[-4, -2, 0, 2, 4].flatMap((f) =>
      [-1.5, 1.5].map((r) => [f * BOARD_SPACING, r * BOARD_SPACING]),
    ),
  ] as Array<[number, number]>;
  for (const [x, z] of marked) {
    const xDirs: Array<-1 | 1> = x === FILE_MIN ? [1] : x === FILE_MAX ? [-1] : [-1, 1];
    for (const xd of xDirs) {
      addCornerMark(segments, x, z, xd, -1);
      addCornerMark(segments, x, z, xd, 1);
    }
  }
  return segments;
}

function randomSequence(seed: number) {
  let value = seed;
  return () => {
    value = (value * 16807) % 2147483647;
    return value / 2147483647;
  };
}

/** Deterministic tile variation keeps the clay field handmade without texture noise. */
export function makeClayTilePlacements(): ClayTilePlacement[] {
  const random = randomSequence(41);
  const placements: ClayTilePlacement[] = [];
  for (let file = 0; file < 8; file += 1) {
    for (const rankInterval of [-4, -3, -2, -1, 1, 2, 3, 4]) {
      placements.push({
        position: [(file - 3.5) * BOARD_SPACING, rankInterval * BOARD_SPACING],
        rotation: (random() - 0.5) * 0.018,
      });
    }
  }
  return placements;
}

/** Rounded wall runs for the Qin mausoleum's rectangular double enclosure and four axial gates. */
export function makeEnclosureWallPlacements(): EnclosureWallPlacement[] {
  const placements: EnclosureWallPlacement[] = [];
  for (const e of [
    { gate: 0.72, hd: 6.82, hw: 6.08, h: 0.34, t: 0.28 },
    { gate: 0.62, hd: 6.28, hw: 5.54, h: 0.25, t: 0.2 },
  ]) {
    const hLen = e.hw - e.gate;
    const hCenter = (e.hw + e.gate) / 2;
    const vLen = e.hd - e.gate;
    const vCenter = (e.hd + e.gate) / 2;
    for (const z of [-e.hd, e.hd]) {
      for (const x of [-hCenter, hCenter])
        placements.push({ position: [x, z], scale: [hLen, e.h, e.t] });
    }
    for (const x of [-e.hw, e.hw]) {
      for (const z of [-vCenter, vCenter])
        placements.push({ position: [x, z], scale: [e.t, e.h, vLen] });
    }
  }
  return placements;
}

const ornament = (
  kind: BoardOrnamentKind,
  position: BoardPoint,
  footprintRadius: number,
  scale: readonly [number, number],
  rotation = 0,
): BoardOrnamentPlacement => ({
  footprintRadius,
  interactive: false,
  kind,
  position,
  rotation,
  scale,
});

/** Sparse impressions remain in the enclosure apron, beyond every piece and pointer footprint. */
export function makeBoardOrnamentPlacements(): BoardOrnamentPlacement[] {
  const random = randomSequence(1729);
  const placements: BoardOrnamentPlacement[] = [
    ornament("gate-cue", [0, -6.82], 0.34, [0.68, 0.3]),
    ornament("gate-cue", [0, 6.82], 0.34, [0.68, 0.3]),
    ornament("gate-cue", [-6.08, 0], 0.34, [0.3, 0.68], Math.PI / 2),
    ornament("gate-cue", [6.08, 0], 0.34, [0.3, 0.68], Math.PI / 2),
    ornament("tile-medallion", [-5.68, -6.38], 0.23, [0.23, 0.23]),
    ornament("tile-medallion", [5.68, -6.38], 0.23, [0.23, 0.23], Math.PI / 4),
    ornament("tile-medallion", [-5.68, 6.38], 0.23, [0.23, 0.23], Math.PI / 2),
    ornament("tile-medallion", [5.68, 6.38], 0.23, [0.23, 0.23], Math.PI * 0.75),
    ornament("water-swirl", [-5.38, -0.64], 0.18, [0.18, 0.18], -Math.PI / 5),
    ornament("water-swirl", [5.38, 0.64], 0.18, [0.18, 0.18], Math.PI * 0.8),
  ];

  for (const x of [-4.2, -2.8, -1.4, 1.4, 2.8, 4.2]) {
    const j = (random() - 0.5) * 0.08;
    const r = (random() - 0.5) * 0.16;
    placements.push(
      ornament("brick-impression", [x + j, -5.9], 0.09, [0.23, 0.08], r),
      ornament("brick-impression", [-x + j, 5.9], 0.09, [0.23, 0.08], -r),
    );
  }
  for (const z of [-4, -2.6, 2.6, 4]) {
    const j = (random() - 0.5) * 0.08;
    const r = (random() - 0.5) * 0.16;
    placements.push(
      ornament("brick-impression", [-5.32, z + j], 0.09, [0.08, 0.23], r),
      ornament("brick-impression", [5.32, -z + j], 0.09, [0.08, 0.23], -r),
    );
  }
  return placements;
}
