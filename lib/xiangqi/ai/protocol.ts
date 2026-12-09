import { deserializeGame, serializeGame, type GameReplayValidator } from "../persistence";
import { isSquare } from "../engine";
import type { Side, Square } from "../types";
import {
  OPPONENT_PROTOCOL_VERSION,
  type CandidateMove,
  type LightweightTier,
  type OpponentErrorCode,
  type OpponentErrorV1,
  type OpponentIdentityV1,
  type OpponentOutputV1,
  type OpponentRequestV1,
  type OpponentResultV1,
  type OpponentStopV1,
  type OpponentStoppedV1,
  type OpponentTier,
  type ValidatedOpponentPosition,
} from "./types";

const BASE_KEYS = ["generation", "matchId", "protocolVersion", "requestId", "type"] as const;
const REQUEST_KEYS = [
  ...BASE_KEYS,
  "depthCeiling",
  "nodeBudget",
  "positionFingerprint",
  "positionRevision",
  "safetyDeadlineMs",
  "seed",
  "serializedGame",
  "sideToMove",
  "tier",
] as const;
const RESULT_KEYS = [
  ...BASE_KEYS,
  "candidate",
  "completedDepth",
  "nodes",
  "positionFingerprint",
  "positionRevision",
  "score",
  "sideToMove",
] as const;
const ERROR_KEYS = [...BASE_KEYS, "code", "message"] as const;

const LIGHTWEIGHT_TIERS = new Set<LightweightTier>([
  "lightweight-easy",
  "lightweight-normal",
  "lightweight-hard",
]);
const ALL_TIERS = new Set<OpponentTier>([...LIGHTWEIGHT_TIERS, "fairy-master"]);
const ERROR_CODES = new Set<OpponentErrorCode>([
  "invalid-position",
  "unsupported-tier",
  "no-legal-move",
  "search-failed",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, expected: ReadonlyArray<string>): boolean =>
  Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));

const isNonemptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isIntegerAtLeast = (value: unknown, minimum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;

const isSide = (value: unknown): value is Side => value === "red" || value === "black";

const isFingerprint = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export const isLightweightTier = (value: unknown): value is LightweightTier =>
  typeof value === "string" && LIGHTWEIGHT_TIERS.has(value as LightweightTier);

function decodeSquare(value: unknown): Square | null {
  if (!isRecord(value) || !hasExactKeys(value, ["file", "rank"])) return null;
  if (typeof value.file !== "number" || typeof value.rank !== "number") return null;
  const square = { file: value.file, rank: value.rank };
  return isSquare(square) ? square : null;
}

function decodeCandidate(value: unknown): CandidateMove | null {
  if (!isRecord(value) || !hasExactKeys(value, ["from", "to"])) return null;
  const from = decodeSquare(value.from);
  const to = decodeSquare(value.to);
  return from && to ? { from, to } : null;
}

function decodeBase<Type extends string>(
  value: unknown,
  type: Type,
  keys: ReadonlyArray<string>,
): (Record<string, unknown> & OpponentIdentityV1 & { protocolVersion: 1; type: Type }) | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, keys) ||
    value.protocolVersion !== OPPONENT_PROTOCOL_VERSION ||
    value.type !== type ||
    !isNonemptyString(value.matchId) ||
    !isIntegerAtLeast(value.generation, 0) ||
    !isNonemptyString(value.requestId)
  ) {
    return null;
  }
  return value as Record<string, unknown> & OpponentIdentityV1 & { protocolVersion: 1; type: Type };
}

export function decodeOpponentRequestV1(value: unknown): OpponentRequestV1 | null {
  const base = decodeBase(value, "search", REQUEST_KEYS);
  if (
    !base ||
    !isIntegerAtLeast(base.positionRevision, 0) ||
    !isNonemptyString(base.serializedGame) ||
    !isFingerprint(base.positionFingerprint) ||
    !isSide(base.sideToMove) ||
    typeof base.tier !== "string" ||
    !ALL_TIERS.has(base.tier as OpponentTier) ||
    !isNonemptyString(base.seed) ||
    !isIntegerAtLeast(base.nodeBudget, 1) ||
    !isIntegerAtLeast(base.depthCeiling, 1) ||
    typeof base.safetyDeadlineMs !== "number" ||
    !Number.isFinite(base.safetyDeadlineMs) ||
    base.safetyDeadlineMs <= 0
  ) {
    return null;
  }
  return {
    protocolVersion: OPPONENT_PROTOCOL_VERSION,
    type: "search",
    matchId: base.matchId,
    generation: base.generation,
    requestId: base.requestId,
    positionRevision: base.positionRevision,
    serializedGame: base.serializedGame,
    positionFingerprint: base.positionFingerprint,
    sideToMove: base.sideToMove,
    tier: base.tier as OpponentTier,
    seed: base.seed,
    nodeBudget: base.nodeBudget,
    depthCeiling: base.depthCeiling,
    safetyDeadlineMs: base.safetyDeadlineMs,
  };
}

export function decodeOpponentResultV1(value: unknown): OpponentResultV1 | null {
  const base = decodeBase(value, "result", RESULT_KEYS);
  const candidate = base ? decodeCandidate(base.candidate) : null;
  if (
    !base ||
    !candidate ||
    !isIntegerAtLeast(base.positionRevision, 0) ||
    !isFingerprint(base.positionFingerprint) ||
    !isSide(base.sideToMove) ||
    !isIntegerAtLeast(base.completedDepth, 0) ||
    !isIntegerAtLeast(base.nodes, 0) ||
    typeof base.score !== "number" ||
    !Number.isFinite(base.score)
  ) {
    return null;
  }
  return {
    protocolVersion: OPPONENT_PROTOCOL_VERSION,
    type: "result",
    matchId: base.matchId,
    generation: base.generation,
    requestId: base.requestId,
    positionRevision: base.positionRevision,
    positionFingerprint: base.positionFingerprint,
    sideToMove: base.sideToMove,
    candidate,
    completedDepth: base.completedDepth,
    nodes: base.nodes,
    score: base.score,
  };
}

export function decodeOpponentStopV1(value: unknown): OpponentStopV1 | null {
  const base = decodeBase(value, "stop", BASE_KEYS);
  return base
    ? {
        protocolVersion: OPPONENT_PROTOCOL_VERSION,
        type: "stop",
        matchId: base.matchId,
        generation: base.generation,
        requestId: base.requestId,
      }
    : null;
}

export function decodeOpponentStoppedV1(value: unknown): OpponentStoppedV1 | null {
  const base = decodeBase(value, "stopped", BASE_KEYS);
  return base
    ? {
        protocolVersion: OPPONENT_PROTOCOL_VERSION,
        type: "stopped",
        matchId: base.matchId,
        generation: base.generation,
        requestId: base.requestId,
      }
    : null;
}

export function decodeOpponentErrorV1(value: unknown): OpponentErrorV1 | null {
  const base = decodeBase(value, "error", ERROR_KEYS);
  if (
    !base ||
    typeof base.code !== "string" ||
    !ERROR_CODES.has(base.code as OpponentErrorCode) ||
    !isNonemptyString(base.message)
  ) {
    return null;
  }
  return {
    protocolVersion: OPPONENT_PROTOCOL_VERSION,
    type: "error",
    matchId: base.matchId,
    generation: base.generation,
    requestId: base.requestId,
    code: base.code as OpponentErrorCode,
    message: base.message,
  };
}

export const createOpponentErrorV1 = (
  identity: OpponentIdentityV1,
  code: OpponentErrorCode,
  message: string,
): OpponentErrorV1 => ({
  protocolVersion: OPPONENT_PROTOCOL_VERSION,
  type: "error",
  matchId: identity.matchId,
  generation: identity.generation,
  requestId: identity.requestId,
  code,
  message,
});

export const decodeOpponentOutputV1 = (value: unknown): OpponentOutputV1 | null =>
  decodeOpponentResultV1(value) ?? decodeOpponentStoppedV1(value) ?? decodeOpponentErrorV1(value);

export type PositionDigest = (canonicalSerializedGame: string) => string | Promise<string>;

export type PositionValidationResult =
  | Readonly<{ ok: true } & ValidatedOpponentPosition>
  | Readonly<{
      ok: false;
      code:
        | "fingerprint-mismatch"
        | "invalid-serialization"
        | "non-canonical"
        | "identity-mismatch";
    }>;

export async function validateOpponentRequestPosition(
  request: OpponentRequestV1,
  digest: PositionDigest,
  replayValidator?: GameReplayValidator,
): Promise<PositionValidationResult> {
  if ((await digest(request.serializedGame)) !== request.positionFingerprint) {
    return { ok: false, code: "fingerprint-mismatch" };
  }
  let game;
  try {
    game = replayValidator
      ? replayValidator.validateGame(request.serializedGame)
      : deserializeGame(request.serializedGame);
  } catch {
    return { ok: false, code: "invalid-serialization" };
  }
  if (serializeGame(game) !== request.serializedGame) return { ok: false, code: "non-canonical" };
  if (game.revision !== request.positionRevision || game.sideToMove !== request.sideToMove) {
    return { ok: false, code: "identity-mismatch" };
  }
  return { ok: true, request, game };
}
