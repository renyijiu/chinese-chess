import type { PositionState, Role } from "../types";
import { LIGHTWEIGHT_TIER_LIMITS } from "./search-limits";
import type { CandidateMove, LightweightTier } from "./types";

const MATE_SCORE = 1_000_000;
const NEG_INF = -2_000_000;
const POS_INF = 2_000_000;
const CHECK_SCORE = 45;
export const LIGHTWEIGHT_BATCH_NODES = 128;

// Compact piece encoding: 0 = empty, RED = 8 (9..15), BLACK = 16 (17..23).
const RED = 8;
const BLACK = 16;
const R_GENERAL = 1;
const R_ADVISOR = 2;
const R_ELEPHANT = 3;
const R_CHARIOT = 4;
const R_HORSE = 5;
const R_CANNON = 6;
const R_SOLDIER = 7;
const ROLE_TO_ID: Readonly<Record<Role, number>> = {
  general: 1,
  advisor: 2,
  elephant: 3,
  chariot: 4,
  horse: 5,
  cannon: 6,
  soldier: 7,
};
const MAT_BY_ROLE = new Int32Array([0, 100_000, 200, 220, 900, 420, 450, 100]);
const MOVER_COST_10 = new Int32Array([0, 10_000, 20, 22, 90, 42, 45, 10]);

const FILE_OF = new Uint8Array(90);
const RANK_OF = new Uint8Array(90);
const RAY_STOP = new Int16Array(360);
const PIECE_SQ_VAL = new Int32Array(24 * 128);
const ZOBRIST_1 = new Int32Array(24 * 128);
const ZOBRIST_2 = new Int32Array(24 * 128);
const RAY_STEP = new Int8Array([9, -9, 1, -1]);
let ZOBRIST_SIDE_1 = 0;
let ZOBRIST_SIDE_2 = 0;

interface JumpTable {
  readonly off: Uint16Array;
  readonly dst: Uint8Array;
  readonly mid: Uint8Array | null;
}

const inBoard = (f: number, r: number) => f >= 0 && f < 9 && r >= 0 && r < 10;
const inPalace = (isRed: boolean, f: number, r: number) =>
  f >= 3 && f <= 5 && (isRed ? r >= 0 && r <= 2 : r >= 7 && r <= 9);

function buildTable(
  withMid: boolean,
  gen: (
    f: number,
    r: number,
    push: (nf: number, nr: number, mf?: number, mr?: number) => void,
  ) => void,
): JumpTable {
  const off = new Uint16Array(91);
  const dst: number[] = [];
  const mid: number[] = [];
  for (let sq = 0; sq < 90; sq += 1) {
    off[sq] = dst.length;
    const items: Array<[number, number]> = [];
    gen(sq % 9, (sq / 9) | 0, (nf, nr, mf = 0, mr = 0) => {
      if (inBoard(nf, nr) && (!withMid || inBoard(mf, mr))) items.push([nr * 9 + nf, mr * 9 + mf]);
    });
    items.sort((a, b) => a[0] - b[0]);
    for (const [d, m] of items) {
      dst.push(d);
      if (withMid) mid.push(m);
    }
  }
  off[90] = dst.length;
  return { off, dst: new Uint8Array(dst), mid: withMid ? new Uint8Array(mid) : null };
}

{
  let seed = 0x243f6a88;
  const rand = () => {
    seed = (seed + 0x9e3779b9) | 0;
    let z = Math.imul(seed ^ (seed >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) | 0;
  };
  ZOBRIST_SIDE_1 = rand();
  ZOBRIST_SIDE_2 = rand();
  for (let sq = 0; sq < 90; sq += 1) {
    const f = sq % 9;
    const r = (sq / 9) | 0;
    FILE_OF[sq] = f;
    RANK_OF[sq] = r;
    const base = sq << 2;
    RAY_STOP[base] = 90 + f;
    RAY_STOP[base + 1] = f - 9;
    RAY_STOP[base + 2] = r * 9 + 9;
    RAY_STOP[base + 3] = r * 9 - 1;
    const center = 4 - Math.abs(4 - f);
    for (let role = 1; role <= 7; role += 1) {
      for (const side of [RED, BLACK]) {
        const prog = side === RED ? r : 9 - r;
        const pos =
          role === R_SOLDIER
            ? prog * 12 + (prog >= 5 ? center * 3 : 0)
            : role === R_HORSE
              ? center * 5
              : role === R_CANNON
                ? center * 2
                : role === R_CHARIOT
                  ? center
                  : 0;
        const idx = ((side | role) << 7) + sq;
        PIECE_SQ_VAL[idx] = side === RED ? MAT_BY_ROLE[role]! + pos : -(MAT_BY_ROLE[role]! + pos);
        ZOBRIST_1[idx] = rand();
        ZOBRIST_2[idx] = rand();
      }
    }
  }
}

const ORTHO_D = [
  [0, 1],
  [1, 0],
  [0, -1],
  [-1, 0],
] as const;
const DIAG_D = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
] as const;
const HORSE_TBL = buildTable(true, (f, r, push) => {
  for (const [df, dr] of DIAG_D) {
    push(f + df, r + dr * 2, f, r + dr);
    push(f + df * 2, r + dr, f + df, r);
  }
});
const HCHK_TBL = buildTable(true, (f, r, push) => {
  for (const [df, dr] of DIAG_D) {
    push(f + df, r + dr * 2, f + df, r + dr);
    push(f + df * 2, r + dr, f + df, r + dr);
  }
});
const HCHK_OFF = HCHK_TBL.off;
const HCHK_DST = HCHK_TBL.dst;
const HCHK_MID = HCHK_TBL.mid!;

const TABLES: JumpTable[] = [];
const SCHK_TBL: JumpTable[] = [];
for (const isRed of [true, false]) {
  const off = isRed ? 0 : 8;
  TABLES[off | R_GENERAL] = buildTable(false, (f, r, push) => {
    for (const [df, dr] of ORTHO_D) if (inPalace(isRed, f + df, r + dr)) push(f + df, r + dr);
  });
  TABLES[off | R_ADVISOR] = buildTable(false, (f, r, push) => {
    for (const [df, dr] of DIAG_D) if (inPalace(isRed, f + df, r + dr)) push(f + df, r + dr);
  });
  TABLES[off | R_ELEPHANT] = buildTable(true, (f, r, push) => {
    for (const [df, dr] of DIAG_D) {
      if (isRed ? r + dr * 2 <= 4 : r + dr * 2 >= 5) push(f + df * 2, r + dr * 2, f + df, r + dr);
    }
  });
  TABLES[off | R_HORSE] = HORSE_TBL;
  const makeSoldier = (step: number) =>
    buildTable(false, (f, r, push) => {
      push(f, r + step);
      if (isRed ? r >= 5 : r <= 4) {
        push(f - 1, r);
        push(f + 1, r);
      }
    });
  TABLES[off | R_SOLDIER] = makeSoldier(isRed ? 1 : -1);
  SCHK_TBL[isRed ? 0 : 1] = makeSoldier(isRed ? -1 : 1);
}

export interface LightweightSearchOptions {
  readonly tier: LightweightTier;
  readonly seed: string;
  readonly nodeBudget?: number;
  readonly depthCeiling?: number;
  readonly safetyDeadlineMs?: number;
  readonly now?: () => number;
}
export type LightweightSearchReason = "complete" | "budget" | "deadline" | "cancelled";
export interface LightweightSearchResult {
  readonly candidate: CandidateMove | null;
  readonly completedDepth: number;
  readonly nodes: number;
  readonly score: number;
  readonly source: "search" | "fallback" | "none";
  readonly reason: LightweightSearchReason;
}
export interface LightweightSearchProgress {
  readonly done: boolean;
  readonly completedDepth: number;
  readonly nodes: number;
}
export interface BatchedLightweightSearchOptions extends LightweightSearchOptions {
  readonly batchNodes?: number;
  readonly yieldTask?: () => Promise<void>;
  readonly isCancelled: () => boolean;
}

const unpackMove = (packed: number): CandidateMove => {
  const from = (packed >> 8) & 0x7f;
  const to = (packed >> 1) & 0x7f;
  return {
    from: { file: FILE_OF[from]!, rank: RANK_OF[from]! },
    to: { file: FILE_OF[to]!, rank: RANK_OF[to]! },
  };
};

function hashSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) hash = Math.imul(hash ^ seed.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

interface RootRepTable {
  readonly mask: number;
  readonly h1: Int32Array;
  readonly h2: Int32Array;
  readonly cnt: Int32Array;
  readonly maxCount: number;
}
const EMPTY_REP_TABLE: RootRepTable = {
  mask: 0,
  h1: new Int32Array(1),
  h2: new Int32Array(1),
  cnt: new Int32Array(1),
  maxCount: 0,
};

function buildRootRepTable(state: PositionState, depthCeiling: number): RootRepTable {
  let maxRaw = 0;
  for (const key in state.repetitionCounts) {
    if (state.repetitionCounts[key]! > maxRaw) maxRaw = state.repetitionCounts[key]!;
  }
  if (maxRaw === 0 || (maxRaw <= 1 && depthCeiling < 5)) return EMPTY_REP_TABLE;

  const entries = Object.entries(state.repetitionCounts);
  let cap = 16;
  while (cap < entries.length * 4) cap <<= 1;
  const mask = cap - 1;
  const h1 = new Int32Array(cap);
  const h2 = new Int32Array(cap);
  const cnt = new Int32Array(cap);
  const prefix = `${state.rulesetId}|`;
  let maxCount = 0;

  for (const [key, count] of entries) {
    if (count <= 0 || !key.startsWith(prefix)) continue;
    const sep = key.indexOf("|", prefix.length);
    const sideStr = sep < 0 || key.length - sep !== 270 ? "" : key.slice(prefix.length, sep);
    if (sideStr !== "red" && sideStr !== "black") continue;
    let k1 = sideStr === "black" ? ZOBRIST_SIDE_1 : 0;
    let k2 = sideStr === "black" ? ZOBRIST_SIDE_2 : 0;
    let valid = true;
    for (let sq = 0; sq < 90; sq += 1) {
      const pos = sep + 1 + sq * 3;
      const c0 = key.charCodeAt(pos);
      if (c0 === 45) continue;
      const side = c0 === 114 ? RED : c0 === 98 ? BLACK : 0;
      const role = "GAERHCS".indexOf(key[pos + 1]!) + 1;
      if (side === 0 || role === 0) {
        valid = false;
        break;
      }
      const zIdx = ((side | role) << 7) + sq;
      k1 ^= ZOBRIST_1[zIdx]!;
      k2 ^= ZOBRIST_2[zIdx]!;
    }
    if (!valid) continue;
    let slot = k1 & mask;
    while (cnt[slot]! !== 0 && (h1[slot] !== k1 || h2[slot] !== k2)) slot = (slot + 1) & mask;
    h1[slot] = k1;
    h2[slot] = k2;
    cnt[slot] = count;
    if (count > maxCount) maxCount = count;
  }
  return maxCount > 0 ? { mask, h1, h2, cnt, maxCount } : EMPTY_REP_TABLE;
}

function sortSlice(buf: Int32Array, start: number, end: number): void {
  for (let i = start + 1; i < end; i += 1) {
    const val = buf[i]!;
    let j = i - 1;
    while (j >= start && buf[j]! > val) {
      buf[j + 1] = buf[j]!;
      j -= 1;
    }
    buf[j + 1] = val;
  }
}

const PIN_STAMP = new Int32Array(90);
const SELF_SCREEN_STAMP = new Int32Array(90);
const DISC_CHK_STAMP = new Int32Array(90);
const GIVE_SCREEN_STAMP = new Int32Array(90);
const CHARIOT_CHK_STAMP = new Int32Array(90);
const CANNON_CHK_STAMP = new Int32Array(90);
const HORSE_CHK_STAMP = new Int32Array(90);
const SOLDIER_CHK_STAMP = new Int32Array(90);
const STAMPS = [
  PIN_STAMP,
  SELF_SCREEN_STAMP,
  DISC_CHK_STAMP,
  GIVE_SCREEN_STAMP,
  CHARIOT_CHK_STAMP,
  CANNON_CHK_STAMP,
  HORSE_CHK_STAMP,
  SOLDIER_CHK_STAMP,
];
let GEN_STAMP = 1;

class FastBoard {
  readonly board = new Int8Array(90);
  readonly slotAt = new Int8Array(90);
  readonly redList = new Int8Array(90);
  readonly blkList = new Int8Array(90);
  redCount = 0;
  blkCount = 0;
  redGenSq = -1;
  blkGenSq = -1;
  side = RED;
  redMinusBlack = 0;
  h1 = 0;
  h2 = 0;
  noCapturePlies = 0;
  lastTactEnd = 0;
  lastQuietEnd = 0;

  constructor(state: PositionState, trackHash: boolean) {
    this.slotAt.fill(-1);
    this.side = state.sideToMove === "red" ? RED : BLACK;
    this.noCapturePlies = state.noCapturePlies;
    if (trackHash && this.side === BLACK) {
      this.h1 = ZOBRIST_SIDE_1;
      this.h2 = ZOBRIST_SIDE_2;
    }
    for (let sq = 0; sq < 90; sq += 1) {
      const p = state.board[sq];
      if (!p) continue;
      const isRed = p.side === "red";
      const role = ROLE_TO_ID[p.role];
      const code = (isRed ? RED : BLACK) | role;
      this.board[sq] = code;
      if (isRed) this.redList[this.redCount++] = sq;
      else this.blkList[this.blkCount++] = sq;
      if (
        role === R_GENERAL &&
        ((isRed ? this.redGenSq : this.blkGenSq) < 0 || inPalace(isRed, FILE_OF[sq]!, RANK_OF[sq]!))
      ) {
        if (isRed) this.redGenSq = sq;
        else this.blkGenSq = sq;
      }
      const idx = (code << 7) + sq;
      this.redMinusBlack += PIECE_SQ_VAL[idx]!;
      if (trackHash) {
        this.h1 ^= ZOBRIST_1[idx]!;
        this.h2 ^= ZOBRIST_2[idx]!;
      }
    }
    this.#sortPieceList(this.redList, this.redCount);
    this.#sortPieceList(this.blkList, this.blkCount);
  }

  #sortPieceList(list: Int8Array, count: number): void {
    const b = this.board;
    for (let i = 1; i < count; i += 1) {
      const sq = list[i]!;
      const key = (MOVER_COST_10[b[sq]! & 7]! << 7) | sq;
      let j = i - 1;
      while (j >= 0 && ((MOVER_COST_10[b[list[j]!]! & 7]! << 7) | list[j]!) > key) {
        list[j + 1] = list[j]!;
        j -= 1;
      }
      list[j + 1] = sq;
    }
    for (let i = 0; i < count; i += 1) this.slotAt[list[i]!] = i;
  }

  isGeneralInCheck(side: number): boolean {
    const genSq = side === RED ? this.redGenSq : this.blkGenSq;
    if (genSq < 0) return true;
    const b = this.board;
    const enemy = side ^ 24;
    const gf = FILE_OF[genSq]!;
    const gr = RANK_OF[genSq]!;

    const rBase = genSq << 2;
    for (let dir = 0; dir < 4; dir += 1) {
      const step = RAY_STEP[dir]!;
      const stop = RAY_STOP[rBase + dir]!;
      for (let s = genSq + step; s !== stop; s += step) {
        const p = b[s]!;
        if (p === 0) continue;
        if (
          p === (enemy | R_CHARIOT) ||
          (p === (enemy | R_GENERAL) &&
            (dir < 2 || (s === genSq + step && inPalace(enemy === RED, gf, gr))))
        ) {
          return true;
        }
        for (s += step; s !== stop; s += step) {
          if (b[s] !== 0) {
            if (b[s] === (enemy | R_CANNON)) return true;
            break;
          }
        }
        break;
      }
    }

    const sTbl = SCHK_TBL[enemy === RED ? 0 : 1]!;
    for (let i = sTbl.off[genSq]!, end = sTbl.off[genSq + 1]!; i < end; i += 1) {
      if (b[sTbl.dst[i]!] === (enemy | R_SOLDIER)) return true;
    }
    for (let i = HCHK_OFF[genSq]!, end = HCHK_OFF[genSq + 1]!; i < end; i += 1) {
      if (b[HCHK_DST[i]!] === (enemy | R_HORSE) && b[HCHK_MID[i]!] === 0) return true;
    }
    if (side === RED ? genSq >= 45 : genSq < 45) {
      const advOk = inPalace(enemy === RED, gf, gr);
      for (const [df, dr] of DIAG_D) {
        if (
          advOk &&
          inBoard(gf + df, gr + dr) &&
          b[(gr + dr) * 9 + gf + df] === (enemy | R_ADVISOR)
        )
          return true;
        if (
          inBoard(gf + df * 2, gr + dr * 2) &&
          b[(gr + dr * 2) * 9 + gf + df * 2] === (enemy | R_ELEPHANT) &&
          b[(gr + dr) * 9 + gf + df] === 0
        ) {
          return true;
        }
      }
    }
    return false;
  }

  #stampRays(stamp: number, ownGenSq: number, eneGenSq: number, inCheck: boolean): number {
    const b = this.board;
    const side = this.side;
    const enemy = side ^ 24;
    let flags = 0;

    if (ownGenSq >= 0 && !inCheck) {
      const eC = enemy | R_CHARIOT;
      const eK = enemy | R_CANNON;
      const eG = enemy | R_GENERAL;
      const rBase = ownGenSq << 2;
      for (let dir = 0; dir < 4; dir += 1) {
        const step = RAY_STEP[dir]!;
        const stop = RAY_STOP[rBase + dir]!;
        let p1Sq = -1;
        let p1 = 0;
        let p2Sq = -1;
        let p2 = 0;
        for (let s = ownGenSq + step; s !== stop; s += step) {
          const p = b[s]!;
          if (p === 0) continue;
          if (p1Sq < 0) {
            p1Sq = s;
            p1 = p;
            if (p === eK) {
              for (let fill = ownGenSq + step; fill !== p1Sq; fill += step) {
                SELF_SCREEN_STAMP[fill] = stamp;
              }
              flags |= 1;
            }
          } else if (p2Sq < 0) {
            p2Sq = s;
            p2 = p;
            if ((p === eC || (dir < 2 && p === eG)) && (p1 & side) !== 0) PIN_STAMP[p1Sq] = stamp;
          } else {
            if (p === eK) {
              if ((p1 & side) !== 0) PIN_STAMP[p1Sq] = stamp;
              if ((p2 & side) !== 0) PIN_STAMP[p2Sq] = stamp;
            }
            break;
          }
        }
      }
      const eH = enemy | R_HORSE;
      for (let i = HCHK_OFF[ownGenSq]!, end = HCHK_OFF[ownGenSq + 1]!; i < end; i += 1) {
        const leg = HCHK_MID[i]!;
        if ((b[leg]! & side) !== 0 && b[HCHK_DST[i]!] === eH) PIN_STAMP[leg] = stamp;
      }
    }

    if (eneGenSq >= 0) {
      const sC = side | R_CHARIOT;
      const sK = side | R_CANNON;
      const sG = side | R_GENERAL;
      const rBase = eneGenSq << 2;
      for (let dir = 0; dir < 4; dir += 1) {
        const step = RAY_STEP[dir]!;
        const stop = RAY_STOP[rBase + dir]!;
        let p1Sq = -1;
        let p1 = 0;
        let p2Sq = -1;
        let p2 = 0;
        for (let s = eneGenSq + step; s !== stop; s += step) {
          const p = b[s]!;
          if (p1Sq < 0) {
            CHARIOT_CHK_STAMP[s] = stamp;
            if (p !== 0) {
              p1Sq = s;
              p1 = p;
              if (p === sK) {
                for (let fill = eneGenSq + step; fill !== p1Sq; fill += step) {
                  GIVE_SCREEN_STAMP[fill] = stamp;
                }
                DISC_CHK_STAMP[p1Sq] = stamp;
                flags |= 2;
              } else if (p === sC) {
                DISC_CHK_STAMP[p1Sq] = stamp;
              }
            }
          } else if (p2Sq < 0) {
            CANNON_CHK_STAMP[s] = stamp;
            if (p !== 0) {
              p2Sq = s;
              p2 = p;
              if (p === sC || p === sK || (dir < 2 && p === sG)) {
                if ((p1 & side) !== 0) DISC_CHK_STAMP[p1Sq] = stamp;
                if (p === sK) DISC_CHK_STAMP[p2Sq] = stamp;
              }
            }
          } else if (p !== 0) {
            if (p === sK) {
              if ((p1 & side) !== 0) DISC_CHK_STAMP[p1Sq] = stamp;
              if ((p2 & side) !== 0) DISC_CHK_STAMP[p2Sq] = stamp;
            }
            break;
          }
        }
      }
      const sH = side | R_HORSE;
      for (let i = HCHK_OFF[eneGenSq]!, end = HCHK_OFF[eneGenSq + 1]!; i < end; i += 1) {
        const leg = HCHK_MID[i]!;
        const legP = b[leg]!;
        if (legP === 0) HORSE_CHK_STAMP[HCHK_DST[i]!] = stamp;
        else if ((legP & side) !== 0 && b[HCHK_DST[i]!] === sH) DISC_CHK_STAMP[leg] = stamp;
      }
      const sTbl = SCHK_TBL[side === RED ? 0 : 1]!;
      for (let i = sTbl.off[eneGenSq]!, end = sTbl.off[eneGenSq + 1]!; i < end; i += 1) {
        SOLDIER_CHK_STAMP[sTbl.dst[i]!] = stamp;
      }
    }

    return flags;
  }

  #verifySlow(from: number, to: number, mask: number): number {
    const b = this.board;
    const piece = b[from]!;
    const occ = b[to]!;
    const side = this.side;
    const isGen = (piece & 7) === R_GENERAL;
    b[from] = 0;
    b[to] = piece;
    if (isGen) {
      if (side === RED) this.redGenSq = to;
      else this.blkGenSq = to;
    }
    const illegal = (mask & 1) !== 0 && this.isGeneralInCheck(side);
    const gives = !illegal && (mask & 2) !== 0 && this.isGeneralInCheck(side ^ 24) ? 1 : 0;
    b[from] = piece;
    b[to] = occ;
    if (isGen) {
      if (side === RED) this.redGenSq = from;
      else this.blkGenSq = from;
    }
    return illegal ? -1 : gives;
  }

  #slowCheck(
    from: number,
    to: number,
    occ: number,
    stamp: number,
    fromPinned: boolean,
    fromDisc: boolean,
    hasSelfScreen: boolean,
    dChk: boolean,
  ): number {
    if (occ === 0 && !fromPinned && hasSelfScreen && SELF_SCREEN_STAMP[to] === stamp) return -1;
    if (fromPinned || fromDisc) {
      return this.#verifySlow(from, to, (fromPinned ? 1 : 0) | (fromDisc || dChk ? 2 : 0));
    }
    return dChk ? 1 : 0;
  }

  generateNonGeneralMoves(out: Int32Array, start: number, inCheck: boolean): number {
    const b = this.board;
    const side = this.side;
    const sideOff = side === RED ? 0 : 8;
    const eGeneral = (side ^ 24) | R_GENERAL;
    const ownGenSq = side === RED ? this.redGenSq : this.blkGenSq;
    const eneGenSq = side === RED ? this.blkGenSq : this.redGenSq;

    if (++GEN_STAMP === 0x7fffffff) {
      for (const s of STAMPS) s.fill(0);
      GEN_STAMP = 1;
    }
    const stamp = GEN_STAMP;
    const flags = this.#stampRays(stamp, ownGenSq, eneGenSq, inCheck);
    const hasSelfScreen = (flags & 1) !== 0;
    const hasGiveScreen = (flags & 2) !== 0;
    const unusualGen =
      ownGenSq < 0 ||
      eneGenSq < 0 ||
      (side === RED ? ownGenSq >= 45 || eneGenSq < 45 : ownGenSq < 45 || eneGenSq >= 45);
    const list = side === RED ? this.redList : this.blkList;
    const count = side === RED ? this.redCount : this.blkCount;
    let tact = start;
    const qStart = start + 128;
    let quiet = qStart;

    for (let li = 0; li < count; li += 1) {
      const from = list[li]!;
      if (from < 0) continue;
      const role = b[from]! & 7;
      if (role === R_GENERAL) continue;
      const baseInv = 1600 + MOVER_COST_10[role]!;
      const fromShift = from << 8;
      const quietBase = (baseInv << 15) | fromShift;
      const checkBase = ((baseInv - 500) << 15) | fromShift;
      const fromPinned = inCheck || unusualGen || PIN_STAMP[from] === stamp;
      const fromDisc = unusualGen || DISC_CHK_STAMP[from] === stamp;
      const fastPath = !fromPinned && !fromDisc && !hasSelfScreen && !hasGiveScreen;

      if (role === R_CHARIOT || role === R_CANNON) {
        const isCannon = role === R_CANNON;
        const chkStamp = isCannon ? CANNON_CHK_STAMP : CHARIOT_CHK_STAMP;
        const rBase = from << 2;
        for (let dir = 0; dir < 4; dir += 1) {
          const step = RAY_STEP[dir]!;
          const stop = RAY_STOP[rBase + dir]!;
          for (let to = from + step; to !== stop; to += step) {
            if (b[to] === 0) {
              const dChk =
                chkStamp[to] === stamp || (hasGiveScreen && GIVE_SCREEN_STAMP[to] === stamp);
              const g = fastPath
                ? dChk
                  ? 1
                  : 0
                : this.#slowCheck(from, to, 0, stamp, fromPinned, fromDisc, hasSelfScreen, dChk);
              if (g < 0) continue;
              if (g !== 0) out[tact++] = checkBase | (to << 1) | 1;
              else out[quiet++] = quietBase | (to << 1);
            } else {
              let capSq = to;
              if (isCannon) {
                capSq = -1;
                for (let s = to + step; s !== stop; s += step) {
                  if (b[s] !== 0) {
                    capSq = s;
                    break;
                  }
                }
              }
              const target = capSq >= 0 ? b[capSq]! : 0;
              if (target !== 0 && (target & side) === 0 && target !== eGeneral) {
                const dChk = chkStamp[capSq] === stamp;
                const g =
                  fromPinned || fromDisc
                    ? this.#verifySlow(
                        from,
                        capSq,
                        (fromPinned ? 1 : 0) | (fromDisc || dChk ? 2 : 0),
                      )
                    : dChk
                      ? 1
                      : 0;
                if (g >= 0) {
                  out[tact++] =
                    ((baseInv - MAT_BY_ROLE[target & 7]! - (g !== 0 ? 500 : 0)) << 15) |
                    fromShift |
                    (capSq << 1) |
                    g;
                }
              }
              break;
            }
          }
        }
      } else {
        const tbl = TABLES[sideOff | role]!;
        const mid = tbl.mid;
        const dst = tbl.dst;
        const chkStamp =
          role === R_HORSE ? HORSE_CHK_STAMP : role === R_SOLDIER ? SOLDIER_CHK_STAMP : null;
        for (let i = tbl.off[from]!, end = tbl.off[from + 1]!; i < end; i += 1) {
          if (mid !== null && b[mid[i]!] !== 0) continue;
          const to = dst[i]!;
          const occ = b[to]!;
          if ((occ & side) !== 0 || occ === eGeneral) continue;
          const dChk =
            (chkStamp !== null && chkStamp[to] === stamp) ||
            (occ === 0 && hasGiveScreen && GIVE_SCREEN_STAMP[to] === stamp);
          const g = fastPath
            ? dChk
              ? 1
              : 0
            : this.#slowCheck(from, to, occ, stamp, fromPinned, fromDisc, hasSelfScreen, dChk);
          if (g < 0) continue;
          if (occ !== 0 || g !== 0) {
            out[tact++] =
              ((baseInv - (occ !== 0 ? MAT_BY_ROLE[occ & 7]! : 0) - (g !== 0 ? 500 : 0)) << 15) |
              fromShift |
              (to << 1) |
              g;
          } else {
            out[quiet++] = quietBase | (to << 1);
          }
        }
      }
    }

    sortSlice(out, start, tact);
    this.lastTactEnd = tact;
    this.lastQuietEnd = quiet;
    return tact - start + (quiet - qStart);
  }

  appendGeneralMoves(out: Int32Array, write: number): number {
    const side = this.side;
    const from = side === RED ? this.redGenSq : this.blkGenSq;
    if (from < 0) return write;
    const b = this.board;
    const eGeneral = (side ^ 24) | R_GENERAL;
    const tbl = TABLES[(side === RED ? 0 : 8) | R_GENERAL]!;
    const baseInv = 1600 + MOVER_COST_10[R_GENERAL]!;
    const start = write;
    for (let i = tbl.off[from]!, end = tbl.off[from + 1]!; i < end; i += 1) {
      const to = tbl.dst[i]!;
      const occ = b[to]!;
      if ((occ & side) !== 0 || occ === eGeneral) continue;
      const g = this.#verifySlow(from, to, 3);
      if (g < 0) continue;
      out[write++] =
        ((baseInv - (occ !== 0 ? MAT_BY_ROLE[occ & 7]! : 0) - (g !== 0 ? 500 : 0)) << 15) |
        (from << 8) |
        (to << 1) |
        g;
    }
    sortSlice(out, start, write);
    return write;
  }

  findWitnessMove(side: number): number {
    const genSq = side === RED ? this.redGenSq : this.blkGenSq;
    if (genSq < 0) return -1;
    const b = this.board;
    const eGeneral = (side ^ 24) | R_GENERAL;
    const gf = FILE_OF[genSq]!;
    const gr = RANK_OF[genSq]!;
    const list = side === RED ? this.redList : this.blkList;
    const count = side === RED ? this.redCount : this.blkCount;
    const sideOff = side === RED ? 0 : 8;

    for (let li = 0; li < count; li += 1) {
      const from = list[li]!;
      if (from < 0) continue;
      const role = b[from]! & 7;
      if (role === R_GENERAL) continue;
      const ff = FILE_OF[from]!;
      const fr = RANK_OF[from]!;
      if (ff === gf || fr === gr || (Math.abs(ff - gf) === 1 && Math.abs(fr - gr) === 1)) continue;
      if (role === R_CHARIOT || role === R_CANNON) {
        for (let d = 0; d < 4; d += 1) {
          const to = from + RAY_STEP[d]!;
          if (to < 0 || to >= 90 || (d >= 2 && RANK_OF[to] !== fr)) continue;
          const occ = b[to]!;
          if (
            (role === R_CANNON ? occ === 0 : (occ & side) === 0 && occ !== eGeneral) &&
            FILE_OF[to] !== gf &&
            RANK_OF[to] !== gr
          ) {
            return (from << 16) | (to << 8);
          }
        }
      } else {
        const tbl = TABLES[sideOff | role]!;
        for (let i = tbl.off[from]!, end = tbl.off[from + 1]!; i < end; i += 1) {
          const m = tbl.mid ? tbl.mid[i]! : -1;
          if (m >= 0 && b[m] !== 0) continue;
          const to = tbl.dst[i]!;
          const occ = b[to]!;
          if ((occ & side) === 0 && occ !== eGeneral && FILE_OF[to] !== gf && RANK_OF[to] !== gr) {
            return (from << 16) | (to << 8) | (m + 1);
          }
        }
      }
    }
    return -1;
  }

  #canReach(from: number, to: number, fromRisk: boolean, ogf: number, ogr: number): boolean {
    return (
      (!fromRisk && FILE_OF[to] !== ogf && RANK_OF[to] !== ogr) ||
      this.#verifySlow(from, to, 1) >= 0
    );
  }

  hasAnyLegalMove(inCheck: boolean): boolean {
    const b = this.board;
    const side = this.side;
    const eGeneral = (side ^ 24) | R_GENERAL;
    const ownGenSq = side === RED ? this.redGenSq : this.blkGenSq;
    const ogf = ownGenSq >= 0 ? FILE_OF[ownGenSq]! : -10;
    const ogr = ownGenSq >= 0 ? RANK_OF[ownGenSq]! : -10;
    const list = side === RED ? this.redList : this.blkList;
    const count = side === RED ? this.redCount : this.blkCount;
    const sideOff = side === RED ? 0 : 8;

    if (inCheck && ownGenSq >= 0) {
      const gTbl = TABLES[sideOff | R_GENERAL]!;
      for (let i = gTbl.off[ownGenSq]!, end = gTbl.off[ownGenSq + 1]!; i < end; i += 1) {
        const to = gTbl.dst[i]!;
        const occ = b[to]!;
        if ((occ & side) === 0 && occ !== eGeneral && this.#verifySlow(ownGenSq, to, 1) >= 0) {
          return true;
        }
      }
    }

    const liStart = inCheck ? count - 1 : 0;
    const liEnd = inCheck ? -1 : count;
    const liStep = inCheck ? -1 : 1;
    for (let li = liStart; li !== liEnd; li += liStep) {
      const from = list[li]!;
      if (from < 0) continue;
      const role = b[from]! & 7;
      if (inCheck && role === R_GENERAL) continue;
      const ff = FILE_OF[from]!;
      const fr = RANK_OF[from]!;
      const fromRisk =
        inCheck ||
        role === R_GENERAL ||
        ownGenSq < 0 ||
        ff === ogf ||
        fr === ogr ||
        (Math.abs(ff - ogf) === 1 && Math.abs(fr - ogr) === 1);
      if (role === R_CHARIOT || role === R_CANNON) {
        const rBase = from << 2;
        for (let dir = 0; dir < 4; dir += 1) {
          const step = RAY_STEP[dir]!;
          const stop = RAY_STOP[rBase + dir]!;
          for (let to = from + step; to !== stop; to += step) {
            if (b[to] === 0) {
              if (this.#canReach(from, to, fromRisk, ogf, ogr)) return true;
              continue;
            }
            let capSq = to;
            if (role === R_CANNON) {
              capSq = -1;
              for (let s = to + step; s !== stop; s += step) {
                if (b[s] !== 0) {
                  capSq = s;
                  break;
                }
              }
            }
            if (capSq >= 0) {
              const occ = b[capSq]!;
              if (
                (occ & side) === 0 &&
                occ !== eGeneral &&
                this.#canReach(from, capSq, fromRisk, ogf, ogr)
              ) {
                return true;
              }
            }
            break;
          }
        }
      } else {
        const tbl = TABLES[sideOff | role]!;
        const mid = tbl.mid;
        const dst = tbl.dst;
        for (let i = tbl.off[from]!, end = tbl.off[from + 1]!; i < end; i += 1) {
          if (mid !== null && b[mid[i]!] !== 0) continue;
          const to = dst[i]!;
          const occ = b[to]!;
          if (
            (occ & side) === 0 &&
            occ !== eGeneral &&
            this.#canReach(from, to, fromRisk, ogf, ogr)
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }
}

export function evaluatePosition(state: PositionState): number {
  if (state.status.kind === "ended") {
    if (!state.status.winner) return 0;
    return state.status.winner === state.sideToMove ? MATE_SCORE : -MATE_SCORE;
  }
  const fb = new FastBoard(state, false);
  let score = fb.side === RED ? fb.redMinusBlack : -fb.redMinusBlack;
  if (fb.isGeneralInCheck(fb.side)) score -= CHECK_SCORE;
  if (fb.isGeneralInCheck(fb.side ^ 24)) score += CHECK_SCORE;
  return score || 0;
}

const FALLBACK_BUF = new Int32Array(256);

export function getDeterministicFallbackCandidate(state: PositionState): CandidateMove | null {
  if (state.status.kind !== "playing") return null;
  const fb = new FastBoard(state, false);
  const total = fb.generateNonGeneralMoves(FALLBACK_BUF, 0, fb.isGeneralInCheck(fb.side));
  if (fb.lastTactEnd > 0) return unpackMove(FALLBACK_BUF[0]!);
  if (total > 0) {
    sortSlice(FALLBACK_BUF, 128, fb.lastQuietEnd);
    return unpackMove(FALLBACK_BUF[128]!);
  }
  const genEnd = fb.appendGeneralMoves(FALLBACK_BUF, 128);
  return genEnd > 128 ? unpackMove(FALLBACK_BUF[128]!) : null;
}

interface RootScore {
  readonly packed: number;
  readonly score: number;
}

function chooseCompletedMove(
  scores: ReadonlyArray<RootScore>,
  tier: LightweightTier,
  seed: string,
  depth: number,
): RootScore | null {
  if (scores.length === 0) return null;
  const ordered = [...scores].sort(
    (a, b) => b.score - a.score || (a.packed & 0x7ffe) - (b.packed & 0x7ffe),
  );
  const strongest = ordered[0]!;
  if (tier !== "lightweight-easy") return strongest;
  const choices = ordered.filter(({ score }) => score >= strongest.score - 80).slice(0, 3);
  return choices[hashSeed(`${seed}:${depth}`) % choices.length] ?? strongest;
}

// 16-int packed per-ply frame (`p << 4`): P_META = depth | (stage<<6) | (inCheck<<10) | (lastCap<<11).
const P_ALPHA = 0;
const P_BETA = 1;
const P_BEST_SCORE = 2;
const P_BEST_MOVE = 3;
const P_TACT_END = 4;
const P_QUIET_END = 5;
const P_MOVE_IDX = 6;
const P_PARENT_MOVE = 7;
const P_WITNESS = 8;
const P_H1 = 9;
const P_H2 = 10;
const P_EVAL = 11;
const P_NOCAP = 12;
const P_META = 13;
const U_MOVE = 14;
const U_CAP_SLOT = 15;

export class ResumableLightweightSearch {
  readonly #state: PositionState;
  readonly #fb: FastBoard;
  readonly #rootReps: RootRepTable;
  readonly #trackHash: boolean;
  readonly #tier: LightweightTier;
  readonly #seed: string;
  readonly #nodeBudget: number;
  readonly #depthCeiling: number;
  readonly #customNow: (() => number) | undefined;
  readonly #deadlineAt: number;
  readonly #rootTerminal: number | null;
  readonly #rootInCheck: number;
  readonly #ply: Int32Array;
  readonly #moveBuf: Int32Array;

  #sp = 0;
  #nodes = 0;
  #completedDepth = 0;
  #completedPacked = -1;
  #completedScore = 0;
  readonly #rootScores: RootScore[] = [];
  readonly #depthNodes: number[] = [];
  #depthStartNodes = 0;
  #reason: Exclude<LightweightSearchReason, "cancelled"> | null = null;

  constructor(state: PositionState, options: LightweightSearchOptions) {
    const defaults = LIGHTWEIGHT_TIER_LIMITS[options.tier];
    this.#state = state;
    this.#tier = options.tier;
    this.#seed = options.seed;
    this.#nodeBudget = Math.max(1, Math.floor(options.nodeBudget ?? defaults.nodeBudget));
    this.#depthCeiling = Math.max(1, Math.floor(options.depthCeiling ?? defaults.depthCeiling));
    this.#rootReps = buildRootRepTable(state, this.#depthCeiling);
    this.#trackHash = this.#rootReps.maxCount > 0 || this.#depthCeiling >= 5;
    this.#fb = new FastBoard(state, this.#trackHash);
    this.#customNow = options.now;
    this.#deadlineAt =
      (options.now ? options.now() : performance.now()) +
      Math.max(1, options.safetyDeadlineMs ?? defaults.safetyDeadlineMs);
    this.#rootTerminal =
      state.status.kind === "ended"
        ? !state.status.winner
          ? 0
          : state.status.winner === state.sideToMove
            ? MATE_SCORE
            : -MATE_SCORE
        : null;
    this.#rootInCheck =
      this.#rootTerminal === null && this.#fb.isGeneralInCheck(this.#fb.side) ? 1 : 0;

    const cap = Math.max(16, this.#depthCeiling + 2);
    this.#ply = new Int32Array(cap * 16);
    this.#moveBuf = new Int32Array(cap * 256);
    this.#initFrame(0, 1, NEG_INF, POS_INF, this.#rootInCheck, -1, 0);
  }

  #initFrame(
    p: number,
    depth: number,
    alpha: number,
    beta: number,
    inCheck: number,
    parentMove: number,
    lastCap: number,
  ): void {
    const ply = this.#ply;
    const pb = p << 4;
    if (p === 0) this.#rootScores.length = 0;
    this.#sp = p;
    ply[pb + P_ALPHA] = alpha;
    ply[pb + P_BETA] = beta;
    ply[pb + P_BEST_SCORE] = NEG_INF;
    ply[pb + P_BEST_MOVE] = -1;
    ply[pb + P_PARENT_MOVE] = parentMove;
    ply[pb + P_WITNESS] = -2;
    ply[pb + P_H1] = this.#fb.h1;
    ply[pb + P_H2] = this.#fb.h2;
    ply[pb + P_EVAL] = this.#fb.redMinusBlack;
    ply[pb + P_NOCAP] = this.#fb.noCapturePlies;
    ply[pb + P_META] = (depth & 63) | (inCheck << 10) | (lastCap << 11);
  }

  #repetitionCount(
    plyIdx: number,
    h1: number,
    h2: number,
    minPly: number,
    checkPath: boolean,
  ): number {
    const reps = this.#rootReps;
    if (reps.maxCount <= 1 && plyIdx < 5) return 1;
    let count = 1;
    if (reps.maxCount > 0) {
      let slot = h1 & reps.mask;
      while (reps.cnt[slot]! !== 0) {
        if (reps.h1[slot] === h1 && reps.h2[slot] === h2) {
          count += reps.cnt[slot]!;
          break;
        }
        slot = (slot + 1) & reps.mask;
      }
    }
    if (checkPath && count < 3) {
      const lower = minPly > 1 ? minPly : 1;
      const ply = this.#ply;
      for (let k = plyIdx - 4; k >= lower; k -= 2) {
        const kb = k << 4;
        if (ply[kb + P_H1] === h1 && ply[kb + P_H2] === h2 && ++count >= 3) break;
      }
    }
    return count;
  }

  #makeMove(pb: number, from: number, to: number): void {
    const fb = this.#fb;
    const b = fb.board;
    const ply = this.#ply;
    const mover = b[from]!;
    const captured = b[to]!;
    const side = fb.side;

    ply[pb + U_MOVE] = from | (to << 7) | (mover << 14) | (captured << 19);
    const fromSlot = fb.slotAt[from]!;
    (side === RED ? fb.redList : fb.blkList)[fromSlot] = to;
    if (captured !== 0) {
      const capSlot = fb.slotAt[to]!;
      ply[pb + U_CAP_SLOT] = capSlot;
      (side === RED ? fb.blkList : fb.redList)[capSlot] = -1;
      fb.noCapturePlies = 0;
    } else {
      ply[pb + U_CAP_SLOT] = -1;
      fb.noCapturePlies += 1;
    }
    fb.slotAt[to] = fromSlot;
    fb.slotAt[from] = -1;
    b[from] = 0;
    b[to] = mover;
    if ((mover & 7) === R_GENERAL) {
      if (side === RED) fb.redGenSq = to;
      else fb.blkGenSq = to;
    }

    const fromIdx = (mover << 7) + from;
    const toIdx = (mover << 7) + to;
    let evalDiff = PIECE_SQ_VAL[toIdx]! - PIECE_SQ_VAL[fromIdx]!;
    if (captured !== 0) evalDiff -= PIECE_SQ_VAL[(captured << 7) + to]!;
    fb.redMinusBlack += evalDiff;
    if (this.#trackHash) {
      let h1 = fb.h1 ^ ZOBRIST_1[fromIdx]! ^ ZOBRIST_1[toIdx]! ^ ZOBRIST_SIDE_1;
      let h2 = fb.h2 ^ ZOBRIST_2[fromIdx]! ^ ZOBRIST_2[toIdx]! ^ ZOBRIST_SIDE_2;
      if (captured !== 0) {
        const capIdx = (captured << 7) + to;
        h1 ^= ZOBRIST_1[capIdx]!;
        h2 ^= ZOBRIST_2[capIdx]!;
      }
      fb.h1 = h1;
      fb.h2 = h2;
    }
    fb.side = side ^ 24;
  }

  #unmakeMove(pb: number): void {
    const fb = this.#fb;
    const b = fb.board;
    const ply = this.#ply;
    const side = fb.side ^ 24;
    fb.side = side;

    const u = ply[pb + U_MOVE]!;
    const from = u & 0x7f;
    const to = (u >> 7) & 0x7f;
    const mover = (u >> 14) & 31;
    const captured = (u >> 19) & 31;
    const fromSlot = fb.slotAt[to]!;

    b[from] = mover;
    b[to] = captured;
    (side === RED ? fb.redList : fb.blkList)[fromSlot] = from;
    fb.slotAt[from] = fromSlot;
    if (captured !== 0) {
      const capSlot = ply[pb + U_CAP_SLOT]!;
      (side === RED ? fb.blkList : fb.redList)[capSlot] = to;
      fb.slotAt[to] = capSlot;
    } else {
      fb.slotAt[to] = -1;
    }
    if ((mover & 7) === R_GENERAL) {
      if (side === RED) fb.redGenSq = from;
      else fb.blkGenSq = from;
    }
    fb.redMinusBlack = ply[pb + P_EVAL]!;
    fb.h1 = ply[pb + P_H1]!;
    fb.h2 = ply[pb + P_H2]!;
    fb.noCapturePlies = ply[pb + P_NOCAP]!;
  }

  #completeFrame(score: number): void {
    const p = this.#sp;
    const pb = p << 4;
    const ply = this.#ply;
    const depth = ply[pb + P_META]! & 63;
    const packedMove = ply[pb + P_PARENT_MOVE]!;
    this.#sp = p - 1;
    if (p === 0) {
      const chosen = chooseCompletedMove(this.#rootScores, this.#tier, this.#seed, depth);
      this.#completedDepth = depth;
      this.#completedPacked = chosen ? chosen.packed : ply[P_BEST_MOVE]!;
      this.#completedScore = (chosen ? chosen.score : score) || 0;
      this.#depthNodes.push(this.#nodes - this.#depthStartNodes);
      this.#depthStartNodes = this.#nodes;
      const used = this.#depthNodes;
      const last = used.at(-1) ?? 0;
      const est = used.length < 3 ? last : last * (used.at(-2)! / used.at(-3)!);
      if (this.#completedDepth >= this.#depthCeiling) this.#reason = "complete";
      else if (this.#nodeBudget - this.#nodes < 0.25 * est) this.#reason = "budget";
      else this.#initFrame(0, this.#completedDepth + 1, NEG_INF, POS_INF, this.#rootInCheck, -1, 0);
      return;
    }
    const parent = p - 1;
    const ppb = parent << 4;
    this.#unmakeMove(ppb);
    const parentScore = -score | 0;
    if (parent === 0 && packedMove >= 0)
      this.#rootScores.push({ packed: packedMove, score: parentScore });
    const bestScore = ply[ppb + P_BEST_SCORE]!;
    const bestMove = ply[ppb + P_BEST_MOVE]!;
    if (
      parentScore > bestScore ||
      (parentScore === bestScore &&
        packedMove >= 0 &&
        (bestMove < 0 || (packedMove & 0x7ffe) < (bestMove & 0x7ffe)))
    ) {
      ply[ppb + P_BEST_SCORE] = parentScore;
      ply[ppb + P_BEST_MOVE] = packedMove;
    }
    if (parentScore > ply[ppb + P_ALPHA]!) ply[ppb + P_ALPHA] = parentScore;
    if (ply[ppb + P_ALPHA]! >= ply[ppb + P_BETA]!) {
      ply[ppb + P_META] = ply[ppb + P_META]! | (7 << 6);
      ply[ppb + P_MOVE_IDX] = ply[ppb + P_QUIET_END]!;
    }
  }

  #checkStop(batchLimit: number): boolean {
    if (this.#nodes >= this.#nodeBudget) {
      this.#reason = "budget";
      return true;
    }
    if (this.#customNow) {
      if (this.#customNow() >= this.#deadlineAt) {
        this.#reason = "deadline";
        return true;
      }
    } else if ((this.#nodes & 127) === 0 && performance.now() >= this.#deadlineAt) {
      this.#reason = "deadline";
      return true;
    }
    return this.#nodes >= batchLimit;
  }

  #prepareMoveIndex(pb: number, qStart: number, tactEnd: number, idx: number): number {
    const ply = this.#ply;
    let meta = ply[pb + P_META]!;
    let quietEnd = ply[pb + P_QUIET_END]!;
    if (idx === tactEnd) idx = qStart;
    if (idx >= qStart && (meta & (2 << 6)) === 0) {
      sortSlice(this.#moveBuf, qStart, quietEnd);
      ply[pb + P_META] = meta |= 2 << 6;
    }
    if (idx >= quietEnd && (meta & (4 << 6)) === 0) {
      quietEnd = this.#fb.appendGeneralMoves(this.#moveBuf, quietEnd);
      ply[pb + P_QUIET_END] = quietEnd;
      ply[pb + P_META] = meta | (4 << 6);
    }
    return idx;
  }

  step(maxNodes: number): LightweightSearchProgress {
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) {
      throw new RangeError("A search batch must contain at least one node.");
    }
    if (this.#reason) return this.#progress();

    const batchLimit = Math.min(this.#nodeBudget, this.#nodes + maxNodes);
    const customNow = this.#customNow;
    const deadlineAt = this.#deadlineAt;
    const fb = this.#fb;
    const b = fb.board;
    const ply = this.#ply;
    const moveBuf = this.#moveBuf;
    const repMaxCount = this.#rootReps.maxCount;

    if (!customNow && performance.now() >= deadlineAt) {
      this.#reason = "deadline";
      return this.#progress();
    }

    while (!this.#reason) {
      const p = this.#sp;
      if (p < 0) {
        this.#reason = "complete";
        break;
      }
      const pb = p << 4;
      const meta = ply[pb + P_META]!;
      const st = (meta >> 6) & 15;
      const start = p << 8;
      const qStart = start + 128;

      if (st === 0) {
        if (this.#checkStop(batchLimit)) break;
        this.#nodes += 1;
        if (p === 0 && this.#rootTerminal !== null) {
          this.#completeFrame(this.#rootTerminal);
          continue;
        }
        const total = fb.generateNonGeneralMoves(moveBuf, start, (meta & (1 << 10)) !== 0);
        let qEnd = fb.lastQuietEnd;
        let nextSt = 1;
        if (total === 0) {
          qEnd = fb.appendGeneralMoves(moveBuf, qStart);
          nextSt = 7;
          if (qEnd === qStart) {
            this.#completeFrame(p === 0 ? evaluatePosition(this.#state) : -MATE_SCORE + p);
            continue;
          }
        }
        if (
          p > 0 &&
          (fb.noCapturePlies >= 100 ||
            this.#repetitionCount(p, fb.h1, fb.h2, meta >> 11, true) >= 3)
        ) {
          this.#completeFrame(0);
          continue;
        }
        ply[pb + P_TACT_END] = fb.lastTactEnd;
        ply[pb + P_QUIET_END] = qEnd;
        ply[pb + P_MOVE_IDX] = fb.lastTactEnd > start ? start : qStart;
        ply[pb + P_META] = meta | (nextSt << 6);
        continue;
      }

      const tactEnd = ply[pb + P_TACT_END]!;
      let idx = this.#prepareMoveIndex(pb, qStart, tactEnd, ply[pb + P_MOVE_IDX]!);
      if (idx >= ply[pb + P_QUIET_END]!) {
        this.#completeFrame(ply[pb + P_BEST_SCORE]!);
        continue;
      }

      const depth = meta & 63;

      // Tight register-hoisted inner loop for depth === 1 leaves (~85% of all nodes).
      if (depth === 1) {
        const enemy = fb.side ^ 24;
        const enemyIsRed = enemy === RED;
        const baseRmb = fb.redMinusBlack;
        const baseH1 = fb.h1 ^ ZOBRIST_SIDE_1;
        const baseH2 = fb.h2 ^ ZOBRIST_SIDE_2;
        const baseNoCap = fb.noCapturePlies;
        const baseLastCap = meta >> 11;
        let w = ply[pb + P_WITNESS]!;
        let wFrom = w >= 0 ? w >> 16 : -1;
        let wTo = w >= 0 ? (w >> 8) & 0xff : -1;
        let wMid = w >= 0 ? (w & 0xff) - 1 : -1;
        let alpha = ply[pb + P_ALPHA]!;
        const beta = ply[pb + P_BETA]!;
        let bestScore = ply[pb + P_BEST_SCORE]!;
        let bestMove = ply[pb + P_BEST_MOVE]!;
        const childPly = p + 1;
        const mateParent = MATE_SCORE - childPly;
        const needRepCheck = repMaxCount >= 2 || (childPly >= 5 && childPly - baseLastCap >= 4);
        let stopped = false;

        outerLeaf: for (;;) {
          idx = this.#prepareMoveIndex(pb, qStart, tactEnd, idx);
          const quietEnd = ply[pb + P_QUIET_END]!;
          if (idx >= quietEnd) break;
          if (this.#checkStop(batchLimit)) {
            stopped = true;
            break;
          }

          let chunkEnd = idx < tactEnd ? tactEnd : quietEnd;
          const remaining = batchLimit - this.#nodes;
          if (chunkEnd - idx > remaining) chunkEnd = idx + remaining;
          if (!customNow) {
            const clockRem = 128 - (this.#nodes & 127);
            if (chunkEnd - idx > clockRem) chunkEnd = idx + clockRem;
          }

          const startIdx = idx;
          while (idx < chunkEnd) {
            if (customNow && customNow() >= deadlineAt) {
              this.#nodes += idx - startIdx;
              this.#reason = "deadline";
              stopped = true;
              break outerLeaf;
            }
            const packed = moveBuf[idx++]!;
            const from = (packed >> 8) & 0x7f;
            const to = (packed >> 1) & 0x7f;
            const givesCheck = packed & 1;
            const mover = b[from]!;
            const captured = b[to]!;
            const fromIdx = (mover << 7) + from;
            const toIdx = (mover << 7) + to;
            let evalDiff = PIECE_SQ_VAL[toIdx]! - PIECE_SQ_VAL[fromIdx]!;
            if (captured !== 0) evalDiff -= PIECE_SQ_VAL[(captured << 7) + to]!;

            let hasMove = false;
            if (givesCheck === 0) {
              if (w === -2) {
                w = fb.findWitnessMove(enemy);
                ply[pb + P_WITNESS] = w;
                if (w >= 0) {
                  wFrom = w >> 16;
                  wTo = (w >> 8) & 0xff;
                  wMid = (w & 0xff) - 1;
                }
              }
              hasMove = wFrom >= 0 && to !== wFrom && to !== wTo && (wMid < 0 || to !== wMid);
            }
            if (!hasMove) {
              this.#makeMove(pb, from, to);
              hasMove = fb.hasAnyLegalMove(givesCheck !== 0);
              this.#unmakeMove(pb);
            }

            let parentScore: number;
            if (!hasMove) {
              parentScore = mateParent;
            } else if (captured === 0 && baseNoCap + 1 >= 100) {
              parentScore = 0;
            } else {
              let draw = false;
              if (needRepCheck && (captured === 0 || repMaxCount >= 2)) {
                let childH1 = baseH1 ^ ZOBRIST_1[fromIdx]! ^ ZOBRIST_1[toIdx]!;
                let childH2 = baseH2 ^ ZOBRIST_2[fromIdx]! ^ ZOBRIST_2[toIdx]!;
                if (captured !== 0) {
                  const capIdx = (captured << 7) + to;
                  childH1 ^= ZOBRIST_1[capIdx]!;
                  childH2 ^= ZOBRIST_2[capIdx]!;
                }
                draw =
                  this.#repetitionCount(childPly, childH1, childH2, baseLastCap, captured === 0) >=
                  3;
              }
              parentScore = draw
                ? 0
                : (enemyIsRed ? -(baseRmb + evalDiff) : baseRmb + evalDiff) +
                  (givesCheck !== 0 ? CHECK_SCORE : 0);
            }

            if (p === 0) this.#rootScores.push({ packed, score: parentScore });
            if (
              parentScore > bestScore ||
              (parentScore === bestScore &&
                (bestMove < 0 || (packed & 0x7ffe) < (bestMove & 0x7ffe)))
            ) {
              bestScore = parentScore;
              bestMove = packed;
            }
            if (parentScore > alpha) {
              alpha = parentScore;
              if (alpha >= beta) {
                this.#nodes += idx - startIdx;
                ply[pb + P_META] = ply[pb + P_META]! | (7 << 6);
                idx = quietEnd;
                break outerLeaf;
              }
            }
          }
          this.#nodes += idx - startIdx;
        }

        ply[pb + P_MOVE_IDX] = idx;
        ply[pb + P_ALPHA] = alpha;
        ply[pb + P_BEST_SCORE] = bestScore;
        ply[pb + P_BEST_MOVE] = bestMove;
        if (stopped) break;
        this.#completeFrame(bestScore);
        continue;
      }

      if (this.#checkStop(batchLimit)) break;
      const packed = moveBuf[idx]!;
      ply[pb + P_MOVE_IDX] = idx + 1;
      const from = (packed >> 8) & 0x7f;
      const to = (packed >> 1) & 0x7f;
      const captured = b[to]!;
      this.#makeMove(pb, from, to);

      const child = p + 1;
      this.#initFrame(
        child,
        depth - 1,
        -ply[pb + P_BETA]!,
        p === 0
          ? this.#tier === "lightweight-easy"
            ? POS_INF
            : -ply[P_ALPHA]! + 1
          : -ply[pb + P_ALPHA]!,
        packed & 1,
        packed,
        captured !== 0 ? child : meta >> 11,
      );
    }
    return this.#progress();
  }

  result(): LightweightSearchResult {
    const completed = this.#completedPacked >= 0 ? unpackMove(this.#completedPacked) : null;
    const fallback = completed ?? getDeterministicFallbackCandidate(this.#state);
    return {
      candidate: fallback,
      completedDepth: this.#completedDepth,
      nodes: this.#nodes,
      score: this.#completedScore || 0,
      source: completed ? "search" : fallback ? "fallback" : "none",
      reason: this.#reason ?? "complete",
    };
  }

  #progress(): LightweightSearchProgress {
    return {
      done: this.#reason !== null,
      completedDepth: this.#completedDepth,
      nodes: this.#nodes,
    };
  }
}

export const createLightweightSearch = (
  state: PositionState,
  options: LightweightSearchOptions,
): ResumableLightweightSearch => new ResumableLightweightSearch(state, options);

export async function runLightweightSearchBatched(
  state: PositionState,
  options: BatchedLightweightSearchOptions,
): Promise<LightweightSearchResult> {
  const search = createLightweightSearch(state, options);
  const batchNodes = options.batchNodes ?? LIGHTWEIGHT_BATCH_NODES;
  const yieldTask = options.yieldTask ?? yieldToEventLoopTask;
  for (;;) {
    if (options.isCancelled()) {
      return { ...search.result(), candidate: null, source: "none", reason: "cancelled" };
    }
    if (search.step(batchNodes).done) return search.result();
    await yieldTask();
  }
}

export function yieldToEventLoopTask(): Promise<void> {
  const scheduler = (globalThis as typeof globalThis & { scheduler?: { yield(): Promise<void> } })
    .scheduler;
  if (scheduler?.yield) return scheduler.yield();
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}
