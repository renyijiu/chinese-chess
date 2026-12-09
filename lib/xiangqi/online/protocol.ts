import { isSquare } from "../engine";
import { POPULAR_RULESET_ID, XIANGQI_SCHEMA_VERSION } from "../types";
import type { Side, Square } from "../types";
import {
  MAX_ONLINE_FRAME_BYTES,
  ONLINE_PROTOCOL_VERSION,
  type MovePayloadV1,
  type OnlineErrorCodeV1,
  type OnlineFeatureV1,
  type OnlineMessageV1,
  type WireCodecErrorCode,
  type WireCodecResult,
} from "./types";

const IDENTITY_KEYS = [
  "v",
  "type",
  "pairingId",
  "sessionId",
  "matchId",
  "senderPeerId",
  "seq",
] as const;
const MESSAGE_KEYS = {
  hello: [
    ...IDENTITY_KEYS,
    "intent",
    "signalingRole",
    "side",
    "gameSchemaVersion",
    "ruleset",
    "revision",
    "positionHash",
    "features",
  ],
  ready: [...IDENTITY_KEYS, "revision", "positionHash"],
  command: [
    ...IDENTITY_KEYS,
    "commandId",
    "actorSide",
    "expectedRevision",
    "beforeHash",
    "command",
    "afterRevision",
    "afterHash",
  ],
  ack: [...IDENTITY_KEYS, "ackedMessageId", "ackedSeq", "status", "revision", "positionHash"],
  "snapshot-request": [...IDENTITY_KEYS, "requestId", "reason", "knownRevision", "knownHash"],
  snapshot: [...IDENTITY_KEYS, "requestId", "revision", "positionHash", "serializedGame"],
  ping: [...IDENTITY_KEYS, "nonce", "purpose", "revision", "positionHash"],
  pong: [...IDENTITY_KEYS, "nonce", "purpose", "revision", "positionHash"],
  "resign-request": [
    ...IDENTITY_KEYS,
    "action",
    "proposalId",
    "resigningSide",
    "knownRevision",
    "knownHash",
  ],
  "resign-commit": [
    ...IDENTITY_KEYS,
    "action",
    "proposalId",
    "commandId",
    "resigningSide",
    "expectedRevision",
    "beforeHash",
    "afterRevision",
    "afterHash",
  ],
  rematch: [
    ...IDENTITY_KEYS,
    "action",
    "proposalId",
    "nextMatchId",
    "nextRematchIndex",
    "hostSide",
    "terminalRevision",
    "terminalHash",
  ],
  error: [...IDENTITY_KEYS, "code", "fatal", "relatedSeq"],
} as const;

const FEATURES = new Set<OnlineFeatureV1>(["snapshot-v1", "rematch-v1"]);
const REMATCH_ACTIONS = new Set(["request", "accept", "decline", "cancel"]);
const ERROR_CODES = new Set<OnlineErrorCodeV1>([
  "invalid-message",
  "unsupported-version",
  "identity-mismatch",
  "sequence-gap",
  "stale-revision",
  "position-mismatch",
  "invalid-command",
  "snapshot-required",
  "protocol-violation",
  "internal-error",
  "message-too-large",
  "rate-limit",
  "recovery-conflict",
]);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export type OnlineWireFrame = string | Uint8Array | ArrayBuffer;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const hasExactKeys = (
  value: Record<string, unknown>,
  expected: ReadonlyArray<string>,
): boolean =>
  Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));

export const isBoundedId = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 128;

export const isSafeNonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const isPositionHash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

const isSide = (value: unknown): value is Side => value === "red" || value === "black";
const failure = <T>(code: WireCodecErrorCode): WireCodecResult<T> => ({
  ok: false,
  error: { code },
});
const hasRevHash = (
  value: Record<string, unknown>,
  revKey = "revision",
  hashKey = "positionHash",
): boolean => isSafeNonnegativeInteger(value[revKey]) && isPositionHash(value[hashKey]);

export function decodeUtf8Frame(
  frame: OnlineWireFrame,
  maximumBytes: number,
): WireCodecResult<string> {
  if (typeof frame === "string") {
    return TEXT_ENCODER.encode(frame).byteLength > maximumBytes
      ? failure("size")
      : { ok: true, value: frame };
  }
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (bytes.byteLength > maximumBytes) return failure("size");
  try {
    return { ok: true, value: TEXT_DECODER.decode(bytes) };
  } catch {
    return failure("encoding");
  }
}

function decodeSquare(value: unknown): Square | null {
  if (!isRecord(value) || !hasExactKeys(value, ["file", "rank"])) return null;
  if (typeof value.file !== "number" || typeof value.rank !== "number") return null;
  const square = { file: value.file, rank: value.rank };
  return isSquare(square) ? square : null;
}

function decodeMove(value: unknown): MovePayloadV1 | null {
  if (!isRecord(value) || !hasExactKeys(value, ["type", "from", "to"]) || value.type !== "move") {
    return null;
  }
  const from = decodeSquare(value.from);
  const to = decodeSquare(value.to);
  return from && to ? { type: "move", from, to } : null;
}

function hasCanonicalFeatures(value: unknown): value is ReadonlyArray<OnlineFeatureV1> {
  if (!Array.isArray(value) || value.length > FEATURES.size) return false;
  let previous = "";
  for (const feature of value) {
    if (
      typeof feature !== "string" ||
      !FEATURES.has(feature as OnlineFeatureV1) ||
      feature <= previous
    ) {
      return false;
    }
    previous = feature;
  }
  return true;
}

const hasNextRevision = (expectedRevision: unknown, afterRevision: unknown): boolean =>
  isSafeNonnegativeInteger(expectedRevision) &&
  isSafeNonnegativeInteger(afterRevision) &&
  expectedRevision < Number.MAX_SAFE_INTEGER &&
  afterRevision === expectedRevision + 1;

export function decodeOnlineMessageValueV1(value: unknown): WireCodecResult<OnlineMessageV1> {
  if (!isRecord(value)) return failure("schema");
  if (Object.hasOwn(value, "v") && value.v !== ONLINE_PROTOCOL_VERSION) return failure("version");
  if (
    value.v !== ONLINE_PROTOCOL_VERSION ||
    typeof value.type !== "string" ||
    !isBoundedId(value.pairingId) ||
    !isBoundedId(value.sessionId) ||
    !isBoundedId(value.matchId) ||
    !isBoundedId(value.senderPeerId) ||
    !isSafeNonnegativeInteger(value.seq) ||
    value.seq < 1
  ) {
    return failure("schema");
  }

  let valid = false;
  switch (value.type) {
    case "hello":
      valid =
        hasExactKeys(value, MESSAGE_KEYS.hello) &&
        (value.intent === "new" || value.intent === "resume") &&
        (value.signalingRole === "host" || value.signalingRole === "guest") &&
        isSide(value.side) &&
        value.gameSchemaVersion === XIANGQI_SCHEMA_VERSION &&
        value.ruleset === POPULAR_RULESET_ID &&
        hasRevHash(value) &&
        hasCanonicalFeatures(value.features);
      break;
    case "ready":
      valid = hasExactKeys(value, MESSAGE_KEYS.ready) && hasRevHash(value);
      break;
    case "command":
      valid =
        hasExactKeys(value, MESSAGE_KEYS.command) &&
        isBoundedId(value.commandId) &&
        isSide(value.actorSide) &&
        hasNextRevision(value.expectedRevision, value.afterRevision) &&
        isPositionHash(value.beforeHash) &&
        decodeMove(value.command) !== null &&
        isPositionHash(value.afterHash);
      break;
    case "ack":
      valid =
        hasExactKeys(value, MESSAGE_KEYS.ack) &&
        isBoundedId(value.ackedMessageId) &&
        isSafeNonnegativeInteger(value.ackedSeq) &&
        (value.status === "applied" || value.status === "duplicate") &&
        hasRevHash(value);
      break;
    case "snapshot-request":
      valid =
        hasExactKeys(value, MESSAGE_KEYS["snapshot-request"]) &&
        isBoundedId(value.requestId) &&
        isBoundedId(value.reason) &&
        hasRevHash(value, "knownRevision", "knownHash");
      break;
    case "snapshot":
      valid =
        hasExactKeys(value, MESSAGE_KEYS.snapshot) &&
        isBoundedId(value.requestId) &&
        hasRevHash(value) &&
        typeof value.serializedGame === "string" &&
        value.serializedGame.length > 0;
      break;
    case "ping":
    case "pong":
      valid =
        hasExactKeys(value, MESSAGE_KEYS[value.type]) &&
        isBoundedId(value.nonce) &&
        (value.purpose === "heartbeat" || value.purpose === "revalidation") &&
        hasRevHash(value);
      break;
    case "resign":
      valid =
        value.action === "request"
          ? hasExactKeys(value, MESSAGE_KEYS["resign-request"]) &&
            isBoundedId(value.proposalId) &&
            isSide(value.resigningSide) &&
            hasRevHash(value, "knownRevision", "knownHash")
          : value.action === "commit" &&
            hasExactKeys(value, MESSAGE_KEYS["resign-commit"]) &&
            isBoundedId(value.proposalId) &&
            isBoundedId(value.commandId) &&
            isSide(value.resigningSide) &&
            hasNextRevision(value.expectedRevision, value.afterRevision) &&
            isPositionHash(value.beforeHash) &&
            isPositionHash(value.afterHash);
      break;
    case "rematch":
      valid =
        hasExactKeys(value, MESSAGE_KEYS.rematch) &&
        typeof value.action === "string" &&
        REMATCH_ACTIONS.has(value.action) &&
        isBoundedId(value.proposalId) &&
        isBoundedId(value.nextMatchId) &&
        isSafeNonnegativeInteger(value.nextRematchIndex) &&
        isSide(value.hostSide) &&
        hasRevHash(value, "terminalRevision", "terminalHash");
      break;
    case "error":
      valid =
        hasExactKeys(value, MESSAGE_KEYS.error) &&
        typeof value.code === "string" &&
        ERROR_CODES.has(value.code as OnlineErrorCodeV1) &&
        typeof value.fatal === "boolean" &&
        isSafeNonnegativeInteger(value.relatedSeq);
      break;
    default:
      return failure("schema");
  }

  return valid ? { ok: true, value: value as unknown as OnlineMessageV1 } : failure("schema");
}

export function decodeOnlineMessageV1(frame: OnlineWireFrame): WireCodecResult<OnlineMessageV1> {
  const decoded = decodeUtf8Frame(frame, MAX_ONLINE_FRAME_BYTES);
  if (!decoded.ok) return decoded;
  try {
    return decodeOnlineMessageValueV1(JSON.parse(decoded.value));
  } catch {
    return failure("json");
  }
}

export function encodeOnlineMessageV1(value: unknown): WireCodecResult<string> {
  const validated = decodeOnlineMessageValueV1(value);
  if (!validated.ok) return validated;
  let frame: string;
  try {
    frame = JSON.stringify(validated.value);
  } catch {
    return failure("schema");
  }
  const decoded = decodeOnlineMessageV1(frame);
  return decoded.ok ? { ok: true, value: frame } : decoded;
}
