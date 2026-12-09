import { deserializeGame, serializeGame, type GameState } from "../../../lib/xiangqi/index";
import { GameReplayValidator } from "../../../lib/xiangqi/persistence";
import { DEFAULT_AUDIO_MIX } from "../audio/audio-types";
import type { QualityTier } from "../runtime/quality";
import { createLocalMatch, parseMatchConfig, type MatchConfig, type SavedMatch } from "./match";

export const GAME_SAVE_KEY = "xiangqi3d:game:v3";
export const GAME_SAVE_BACKUP_KEY = "xiangqi3d:game:v3:backup";
export const GAME_SAVE_V2_KEY = "xiangqi3d:game:v2";
export const GAME_SAVE_V2_BACKUP_KEY = "xiangqi3d:game:v2:backup";
export const LEGACY_GAME_SAVE_KEY = "xiangqi3d:game:v1";
export const LEGACY_GAME_SAVE_BACKUP_KEY = "xiangqi3d:game:v1:backup";
export const GAME_SETTINGS_KEY = "xiangqi3d:settings:v1";

const SAVE_KIND = "xiangqi-game-save";
const SAVE_VERSION = 3;
const SETTINGS_VERSION = 1;
const VERSIONED_KEYS = ["kind", "version", "savedAt", "revision", "serialized", "match"] as const;
const LEGACY_KEYS = ["kind", "version", "savedAt", "serialized"] as const;
const OPTIONAL_VOLUME_KEYS = [
  "musicVolume",
  "ambientVolume",
  "voiceVolume",
  "sfxVolume",
  "uiVolume",
] as const;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const saveValidationCaches = new WeakMap<
  StorageLike,
  { replay: GameReplayValidator; primary: string | null }
>();

export type GameSettings = Readonly<{
  quality: QualityTier;
  masterVolume: number;
  musicVolume: number;
  ambientVolume: number;
  voiceVolume: number;
  sfxVolume: number;
  uiVolume: number;
  muted: boolean;
  reducedMotion: boolean;
}>;

export const DEFAULT_GAME_SETTINGS: GameSettings = Object.freeze({
  quality: "medium",
  masterVolume: DEFAULT_AUDIO_MIX.master,
  musicVolume: DEFAULT_AUDIO_MIX.music,
  ambientVolume: DEFAULT_AUDIO_MIX.ambient,
  voiceVolume: DEFAULT_AUDIO_MIX.voice,
  sfxVolume: DEFAULT_AUDIO_MIX.sfx,
  uiVolume: DEFAULT_AUDIO_MIX.ui,
  muted: false,
  reducedMotion: false,
});

type SaveEnvelope = Readonly<{
  kind: typeof SAVE_KIND;
  version: typeof SAVE_VERSION;
  savedAt: number;
  revision: number;
  serialized: string;
  match: MatchConfig;
}>;

export type LoadGameResult = Readonly<{
  savedMatch: SavedMatch | null;
  /** Temporary compatibility alias for the pre-v2 local-game controller. */
  game: GameState | null;
  source: "primary" | "backup" | "none";
  resumeKind: "direct" | "reconnect" | "none";
  migratedFrom?: 1 | 2;
  warning?: string;
}>;

export type StorageWriteResult = Readonly<{ ok: true }> | Readonly<{ ok: false; warning: string }>;

export type GameStorageWriteResult =
  | Readonly<{ ok: true; resumable: true }>
  | Readonly<{ ok: false; resumable: false; warning: string }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, expected: ReadonlyArray<string>): boolean =>
  Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));

const isStoredRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function tryLoadEnvelope(raw: string | null, version: 1 | 2 | 3): SavedMatch | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      !hasExactKeys(value, version === 1 ? LEGACY_KEYS : VERSIONED_KEYS) ||
      value.kind !== SAVE_KIND ||
      value.version !== version ||
      typeof value.savedAt !== "number" ||
      !Number.isFinite(value.savedAt) ||
      typeof value.serialized !== "string"
    ) {
      return null;
    }
    const game = deserializeGame(value.serialized);
    if (version === 1) return createLocalMatch(game);
    if (!isStoredRevision(value.revision) || game.revision !== value.revision) return null;
    const match = parseMatchConfig(value.match);
    if (version === 2 && match.mode === "online") return null;
    return { config: match, game, revision: value.revision };
  } catch {
    return null;
  }
}

const LOAD_SLOTS: readonly Readonly<{
  key: string;
  version: 1 | 2 | 3;
  source: "primary" | "backup";
  migratedFrom?: 1 | 2;
  warning?: string;
}>[] = [
  { key: GAME_SAVE_KEY, version: 3, source: "primary" },
  {
    key: GAME_SAVE_BACKUP_KEY,
    version: 3,
    source: "backup",
    warning: "主存档损坏，已恢复最后一次有效备份。",
  },
  {
    key: GAME_SAVE_V2_KEY,
    version: 2,
    source: "primary",
    migratedFrom: 2,
    warning: "旧版对局存档已安全迁移。",
  },
  {
    key: GAME_SAVE_V2_BACKUP_KEY,
    version: 2,
    source: "backup",
    migratedFrom: 2,
    warning: "旧版主存档损坏，已迁移最后一次有效备份。",
  },
  {
    key: LEGACY_GAME_SAVE_KEY,
    version: 1,
    source: "primary",
    migratedFrom: 1,
    warning: "旧版本地双人存档已安全迁移。",
  },
  {
    key: LEGACY_GAME_SAVE_BACKUP_KEY,
    version: 1,
    source: "backup",
    migratedFrom: 1,
    warning: "旧版主存档损坏，已迁移最后一次有效备份。",
  },
];

export function loadGameSnapshot(storage: StorageLike): LoadGameResult {
  let raws: (string | null)[];
  try {
    raws = LOAD_SLOTS.map((slot) => storage.getItem(slot.key));
  } catch {
    return {
      savedMatch: null,
      game: null,
      source: "none",
      resumeKind: "none",
      warning: "浏览器存储不可用，本局不会存档，刷新后会丢失。",
    };
  }

  for (let i = 0; i < LOAD_SLOTS.length; i += 1) {
    const slot = LOAD_SLOTS[i]!;
    const savedMatch = tryLoadEnvelope(raws[i] ?? null, slot.version);
    if (savedMatch) {
      return {
        savedMatch,
        game: savedMatch.game,
        source: slot.source,
        resumeKind: savedMatch.config.mode === "online" ? "reconnect" : "direct",
        ...(slot.migratedFrom ? { migratedFrom: slot.migratedFrom } : {}),
        ...(slot.warning ? { warning: slot.warning } : {}),
      };
    }
  }

  return raws.some(Boolean)
    ? {
        savedMatch: null,
        game: null,
        source: "none",
        resumeKind: "none",
        warning: "本地存档已损坏，开始新局前不会覆盖原数据。",
      }
    : { savedMatch: null, game: null, source: "none", resumeKind: "none" };
}

export function saveGameSnapshot(
  storage: StorageLike,
  value: SavedMatch | GameState,
  savedAt = Date.now(),
): GameStorageWriteResult {
  try {
    if (!Number.isFinite(savedAt)) throw new Error("Save timestamp must be finite");
    let cache = saveValidationCaches.get(storage);
    if (!cache) {
      cache = { replay: new GameReplayValidator(), primary: null };
      saveValidationCaches.set(storage, cache);
    }
    const base = "config" in value && "game" in value ? value : createLocalMatch(value);
    const config = parseMatchConfig(base.config);
    if (!isStoredRevision(base.revision) || base.revision !== base.game.revision) {
      throw new Error("Saved match revision does not match its game state");
    }
    const serialized = serializeGame(base.game);
    if (cache.replay.validate(serialized) !== base.revision) {
      throw new Error("Saved match replay does not produce its stored revision");
    }
    const current = storage.getItem(GAME_SAVE_KEY);
    if (current && (current === cache.primary || tryLoadEnvelope(current, SAVE_VERSION))) {
      storage.setItem(GAME_SAVE_BACKUP_KEY, current);
    }
    const envelope: SaveEnvelope = {
      kind: SAVE_KIND,
      version: SAVE_VERSION,
      savedAt,
      revision: base.revision,
      serialized,
      match: config,
    };
    const raw = JSON.stringify(envelope);
    storage.setItem(GAME_SAVE_KEY, raw);
    cache.primary = raw;
    return { ok: true, resumable: true };
  } catch {
    return {
      ok: false,
      resumable: false,
      warning: "无法写入浏览器存储，本局不会存档，刷新后会丢失。",
    };
  }
}

const isVolume = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

export function loadGameSettings(storage: StorageLike): GameSettings {
  try {
    const raw = storage.getItem(GAME_SETTINGS_KEY);
    if (!raw) return DEFAULT_GAME_SETTINGS;
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      value.version !== SETTINGS_VERSION ||
      (value.quality !== "high" && value.quality !== "medium" && value.quality !== "low") ||
      !isVolume(value.masterVolume) ||
      typeof value.muted !== "boolean" ||
      typeof value.reducedMotion !== "boolean"
    ) {
      return DEFAULT_GAME_SETTINGS;
    }
    const next: Record<string, unknown> = {
      quality: value.quality,
      masterVolume: value.masterVolume,
      muted: value.muted,
      reducedMotion: value.reducedMotion,
    };
    for (const key of OPTIONAL_VOLUME_KEYS) {
      const candidate = value[key];
      if (candidate === undefined) next[key] = DEFAULT_GAME_SETTINGS[key];
      else if (isVolume(candidate)) next[key] = candidate;
      else return DEFAULT_GAME_SETTINGS;
    }
    return next as GameSettings;
  } catch {
    return DEFAULT_GAME_SETTINGS;
  }
}

export function saveGameSettings(storage: StorageLike, settings: GameSettings): StorageWriteResult {
  try {
    storage.setItem(GAME_SETTINGS_KEY, JSON.stringify({ version: SETTINGS_VERSION, ...settings }));
    return { ok: true };
  } catch {
    return {
      ok: false,
      warning: "设置无法写入浏览器存储，本次调整仅在当前页面有效。",
    };
  }
}
