import type { AudioBus, AudioCueId, AudioMix, AudioTransientCueId } from "./audio-types";
import { DEFAULT_AUDIO_MIX } from "./audio-types";
import { StreamingMusic, type MusicElement } from "./StreamingMusic";
import {
  AUDIO_PACK_BUDGETS,
  QIN_AUDIO_MANIFEST_URL,
  type QinAudioAssetId,
  type QinAudioAssetV1,
  type QinAudioPackManifestV1,
} from "./qin-audio-pack-contract";
import {
  AUTHORED_ASSET_BY_TRANSIENT,
  ENGINE_DECODED_BUDGET_BYTES,
  decodedAudioBytes,
  resolveQinAudioPublicUrl,
  validateQinAudioPackManifest,
} from "./qin-audio-pack";

export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface AudioNodeLike {
  connect(destination: AudioNodeLike): AudioNodeLike;
  disconnect(): void;
}

interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike;
}
interface BufferSourceLike extends AudioNodeLike {
  buffer: AudioBuffer | null;
  loop: boolean;
  loopEnd: number;
  loopStart: number;
  onended: (() => void) | null;
  start(when?: number, offset?: number): void;
  stop(when?: number): void;
}
interface PannerNodeLike extends AudioNodeLike {
  distanceModel: DistanceModelType;
  maxDistance: number;
  panningModel: PanningModelType;
  positionX: AudioParamLike;
  positionY: AudioParamLike;
  positionZ: AudioParamLike;
  refDistance: number;
  rolloffFactor: number;
}

export type AudioListenerLike = Readonly<{
  forwardX?: AudioParamLike;
  forwardY?: AudioParamLike;
  forwardZ?: AudioParamLike;
  positionX?: AudioParamLike;
  positionY?: AudioParamLike;
  positionZ?: AudioParamLike;
  upX?: AudioParamLike;
  upY?: AudioParamLike;
  upZ?: AudioParamLike;
  setOrientation?: (
    forwardX: number,
    forwardY: number,
    forwardZ: number,
    upX: number,
    upY: number,
    upZ: number,
  ) => void;
  setPosition?: (x: number, y: number, z: number) => void;
}>;

export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: AudioNodeLike;
  readonly listener: AudioListenerLike;
  readonly sampleRate: number;
  readonly state: AudioContextState;
  close(): Promise<void>;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): BufferSourceLike;
  createGain(): GainNodeLike;
  createPanner(): PannerNodeLike;
  createMediaElementSource?(element: HTMLMediaElement): AudioNodeLike;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
  resume(): Promise<void>;
  suspend(): Promise<void>;
}

type ActiveSourceKind =
  | "ambient"
  | "authored-music"
  | "authored-transient"
  | "synth-music"
  | "synth-transient";

type ActiveSource = {
  buffer: AudioBuffer;
  cue: AudioCueId;
  gain: GainNodeLike;
  kind: ActiveSourceKind;
  nodes: readonly AudioNodeLike[];
  source: BufferSourceLike;
  stopRequested: boolean;
  stopWhen: number | null;
};

type SourceStartOptions = Readonly<{
  bus: AudioBus;
  cue: AudioCueId;
  kind: ActiveSourceKind;
  loop: boolean;
  position?: readonly [number, number, number];
  scheduleStart?: (source: BufferSourceLike, gain: GainNodeLike) => void;
}>;

type DocumentVisibility = Readonly<{
  addEventListener(type: "visibilitychange", listener: () => void): void;
  hidden: boolean;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}>;

export type AudioEngineState = "locked" | "running" | "muted";
type AudioPackState = "unrequested" | "loading" | "ready" | "unavailable";
type MusicMode = "authored" | "synth";
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type DeadlineHandle = ReturnType<typeof setTimeout> | number;

export type AudioEngineOptions = Readonly<{
  baseUrl?: string;
  clearDeadline?: (handle: DeadlineHandle) => void;
  contextFactory?: (options?: AudioContextOptions) => AudioContextLike;
  fetcher?: FetchLike | null;
  maxVoicesPerCue?: number;
  musicElementFactory?: (() => MusicElement) | null;
  packDeadlineMs?: number;
  scheduleDeadline?: (callback: () => void, delayMs: number) => DeadlineHandle;
  speech?: Pick<SpeechSynthesis, "cancel" | "speak"> | null;
  utteranceFactory?: (text: string) => SpeechSynthesisUtterance;
}>;

const TAU = Math.PI * 2;
const BUS_NAMES: readonly AudioBus[] = ["music", "ambient", "voice", "sfx", "ui"];
const BUS_BY_PREFIX: Readonly<Record<string, AudioBus>> = {
  ambient: "ambient",
  music: "music",
  system: "sfx",
  ui: "ui",
};
const ROLE_BASE_HZ: Readonly<Record<string, number>> = {
  marshal: 150,
  advisor: 330,
  elephant: 72,
  chariot: 105,
  horse: 205,
  cannon: 235,
  soldier: 180,
};
const SOURCE_KINDS: readonly ActiveSourceKind[] = [
  "ambient",
  "authored-music",
  "authored-transient",
  "synth-music",
  "synth-transient",
];

function defaultContextFactory(options?: AudioContextOptions): AudioContextLike {
  const Constructor =
    window.AudioContext ??
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Constructor) throw new Error("Web Audio is unavailable");
  return new Constructor(options) as unknown as AudioContextLike;
}

const cueBus = (cue: AudioCueId): AudioBus => BUS_BY_PREFIX[cue.split(".")[0]!] ?? "sfx";
const clamp01 = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

function cueHash(value: string) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function seededNoise(seed: number) {
  let state = seed || 1;
  return () => {
    state = Math.imul(state, 1664525) + 1013904223;
    return ((state >>> 8) / 0x01000000) * 2 - 1;
  };
}

function yieldAudioTask() {
  const scheduler = (globalThis as typeof globalThis & { scheduler?: { yield(): Promise<void> } })
    .scheduler;
  return scheduler?.yield() ?? new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function fillLoop(
  buffer: AudioBuffer,
  cue: "music.fortress" | "ambient.fortress",
  cancelled: () => boolean,
) {
  const { sampleRate } = buffer;
  const random = seededNoise(cueHash(cue));
  const scale = [0, 3, 5, 7, 10, 7, 5, 3];
  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const data = buffer.getChannelData(ch);
    let wind = 0;
    for (let i = 0; i < data.length; i += 1) {
      if (i % 16_384 === 0) {
        await yieldAudioTask();
        if (cancelled()) return false;
      }
      const t = i / sampleRate;
      if (cue === "music.fortress") {
        const freq = 82.41 * 2 ** (scale[Math.floor(t * 1.5) % 8]! / 12);
        const breath = 0.58 + 0.42 * Math.sin(Math.PI * ((t * 1.5) % 1));
        data[i] =
          (Math.sin(TAU * freq * t) * 0.055 +
            Math.sin(TAU * freq * 0.5 * t + ch * 0.4) * 0.035 +
            Math.sin(TAU * 41.2 * t) * 0.025) *
          breath;
      } else {
        wind = wind * 0.993 + random() * 0.007;
        data[i] = wind * 0.16 + Math.max(0, Math.sin(t * 13.7 + ch * 1.3)) ** 18 * random() * 0.06;
      }
    }
  }
  return true;
}

function cueDuration(cue: AudioCueId) {
  if (cue === "music.fortress") return 8;
  if (cue === "ambient.fortress") return 6;
  if (cue.startsWith("ui.")) return 0.09;
  if (cue === "system.capture") return 0.42;
  if (cue === "system.draw") return 1.1;
  if (cue.startsWith("system.")) return 0.75;
  if (cue.endsWith(".move")) return 0.24;
  if (cue.endsWith(".release")) return cue.startsWith("cannon.") ? 0.46 : 0.42;
  return cue.endsWith(".impact") ? 0.48 : 0.7;
}

function fillCue(buffer: AudioBuffer, cue: AudioCueId) {
  const data = buffer.getChannelData(0);
  const random = seededNoise(cueHash(cue));
  const [prefix, kind] = cue.split(".") as [string, string];
  const base = ROLE_BASE_HZ[prefix] ?? 220;
  for (let i = 0; i < data.length; i += 1) {
    const t = i / buffer.sampleRate;
    const phase = i / data.length;
    const env = Math.min(1, phase * 18) * (1 - phase) ** (kind === "fracture" ? 1.3 : 2.2);
    let value: number;
    if (prefix === "ui") {
      value = Math.sin(TAU * (cue === "ui.invalid" ? 145 : 520) * t) * env * 0.2;
    } else if (prefix === "system") {
      if (cue === "system.capture") {
        value =
          (Math.sin(TAU * (118 - phase * 32) * t) * 0.32 +
            random() * Math.exp(-phase * 12) * 0.58) *
          env;
      } else if (cue === "system.draw") {
        value = (Math.sin(TAU * 174 * t) + Math.sin(TAU * 232 * t) * 0.72) * env * 0.13;
      } else {
        const rising = cue !== "system.defeat";
        const freq = (rising ? 185 : 150) * 2 ** ((rising ? phase : -phase) * 0.8);
        value = (Math.sin(TAU * freq * t) + Math.sin(TAU * 2 * freq * t) * 0.35) * env * 0.16;
      }
    } else if (kind === "move") {
      value = (Math.sin(TAU * base * 0.45 * t) * 0.5 + random() * 0.22) * env * 0.22;
    } else if (kind === "release") {
      const isCannon = prefix === "cannon";
      const sweep = base * (isCannon ? 1.4 + phase * 1.2 : 1.35 - phase * 0.55);
      const snap = isCannon ? Math.exp(-phase * 15) * Math.sin(TAU * 760 * t) * 0.65 : 0;
      value = (Math.sin(TAU * sweep * t) * 0.68 + snap + random() * 0.18) * env * 0.25;
    } else if (kind === "impact") {
      value = (Math.sin(TAU * base * 0.42 * t) * 0.75 + random() * 0.55) * env * 0.3;
    } else {
      value = (random() * 0.7 + Math.sin(TAU * base * 0.3 * t) * 0.3) * env * 0.22;
    }
    data[i] = Math.max(-0.9, Math.min(0.9, value));
  }
}

const emptySourceKindCounts = () =>
  Object.fromEntries(SOURCE_KINDS.map((kind) => [kind, 0])) as Record<ActiveSourceKind, number>;

function buffersByteSize(buffers: Iterable<AudioBuffer>) {
  let total = 0;
  for (const buffer of new Set(buffers)) total += decodedAudioBytes(buffer);
  return total;
}

function disconnectNodes(nodes: Iterable<AudioNodeLike | undefined>) {
  for (const node of nodes) {
    try {
      node?.disconnect();
    } catch {
      /* Best-effort Web Audio cleanup. */
    }
  }
}

/** One application-wide Web Audio graph with an optional, atomically loaded authored pack. */
export class AudioEngine {
  private readonly active = new Set<ActiveSource>();
  private readonly activeByCue = new Map<AudioCueId, number>();
  private readonly baseUrl: string;
  private readonly buffers = new Map<AudioCueId, AudioBuffer>();
  private readonly clearDeadline: (handle: DeadlineHandle) => void;
  private readonly contextFactory: (options?: AudioContextOptions) => AudioContextLike;
  private readonly fetcher: FetchLike | null;
  private readonly maxVoicesPerCue: number;
  private readonly musicElementFactory: (() => MusicElement) | null;
  private readonly packDeadlineMs: number;
  private readonly scheduleDeadline: (callback: () => void, delayMs: number) => DeadlineHandle;
  private readonly speech: Pick<SpeechSynthesis, "cancel" | "speak"> | null;
  private readonly utteranceFactory: ((text: string) => SpeechSynthesisUtterance) | null;
  private readonly visibilityDetachers = new Set<() => void>();
  private abortCount = 0;
  private authoredBuffers = new Map<QinAudioAssetId, AudioBuffer>();
  private authoredMusic: ActiveSource | null = null;
  private buses: Partial<Record<"master" | AudioBus, GainNodeLike>> = {};
  private context: AudioContextLike | null = null;
  private contextGeneration = 0;
  private contextQueue: Promise<void> = Promise.resolve();
  private deadlineHandle: DeadlineHandle | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private foregroundEligible = false;
  private foregroundVisible = true;
  private loadingAuthoredBuffers = new Map<QinAudioAssetId, AudioBuffer>();
  private manifest: QinAudioPackManifestV1 | null = null;
  private maxInFlightDecodes = 0;
  private maxInFlightFetches = 0;
  private mix: AudioMix = DEFAULT_AUDIO_MIX;
  private musicMode: MusicMode = "synth";
  private muted = false;
  private packAbort: AbortController | null = null;
  private packGeneration = 0;
  private packState: AudioPackState = "unrequested";
  private pendingDecodes = 0;
  private pendingFetches = 0;
  private preparingLoops: Promise<void> | null = null;
  private prepareLoopsAgain = false;
  private primingMusic: StreamingMusic | null = null;
  private unlocking: Promise<void> | null = null;
  private streamedMusic: {
    music: StreamingMusic;
    node: AudioNodeLike;
    gain: GainNodeLike;
    started: boolean;
    pending: boolean;
  } | null = null;
  private sourceEnds = 0;
  private readonly sourceEndsByKind = emptySourceKindCounts();
  private readonly sourceStartAttemptsByKind = emptySourceKindCounts();
  private sourceStarts = 0;
  private readonly sourceStartsByCue = new Map<AudioCueId, number>();
  private readonly sourceStartsByKind = emptySourceKindCounts();
  private sourceStops = 0;
  private readonly sourceStopsByKind = emptySourceKindCounts();
  private synthMusic: ActiveSource | null = null;
  private synthStartTime = 0;
  private unlocked = false;
  private unlockRequested = false;
  private voiceCount = 0;

  constructor(options: AudioEngineOptions = {}) {
    this.contextFactory = options.contextFactory ?? defaultContextFactory;
    this.maxVoicesPerCue = Math.max(1, options.maxVoicesPerCue ?? 4);
    this.musicElementFactory =
      options.musicElementFactory !== undefined
        ? options.musicElementFactory
        : typeof Audio === "undefined"
          ? null
          : () => new Audio();
    this.baseUrl =
      options.baseUrl ??
      (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env?.BASE_URL ??
      "/";
    this.fetcher =
      options.fetcher !== undefined
        ? options.fetcher
        : typeof window !== "undefined" && typeof fetch === "function"
          ? fetch.bind(globalThis)
          : null;
    this.packDeadlineMs = Math.max(1, options.packDeadlineMs ?? 30_000);
    this.scheduleDeadline =
      options.scheduleDeadline ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearDeadline =
      options.clearDeadline ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.speech =
      options.speech !== undefined
        ? options.speech
        : typeof speechSynthesis === "undefined"
          ? null
          : speechSynthesis;
    this.utteranceFactory =
      options.utteranceFactory ??
      (typeof SpeechSynthesisUtterance === "undefined"
        ? null
        : (text) => new SpeechSynthesisUtterance(text));
  }

  get state(): AudioEngineState {
    return this.muted && !this.disposed ? "muted" : this.unlocked ? "running" : "locked";
  }

  async unlock() {
    if (this.disposed) return;
    this.unlockRequested = true;
    if (this.isSilent() || !this.foregroundVisible) return;
    const pending = (this.unlocking ??= this.performUnlock());
    try {
      await pending;
    } finally {
      if (this.unlocking === pending) this.unlocking = null;
    }
  }

  private async performUnlock() {
    if (!this.context && this.musicElementFactory) {
      if (!this.primingMusic) {
        try {
          this.primingMusic = new StreamingMusic(this.musicElementFactory(), () =>
            this.failPack(this.packGeneration),
          );
        } catch {
          // Optional native media primer.
        }
      }
      const music = this.primingMusic;
      if (music) {
        await music.primed;
        if (
          this.primingMusic !== music ||
          this.disposed ||
          this.isSilent() ||
          !this.foregroundVisible
        ) {
          return;
        }
      }
    }
    if (!this.context) {
      try {
        this.context = this.contextFactory({ sampleRate: 48_000 });
      } catch {
        this.context = this.contextFactory();
      }
      this.createGraph(this.context);
      this.createStreamingMusic(this.context);
    }
    const contextGeneration = this.contextGeneration;
    const resumed = await this.resumeContext(contextGeneration);
    if (
      !resumed ||
      this.disposed ||
      this.isSilent() ||
      contextGeneration !== this.contextGeneration
    ) {
      return;
    }
    if (!this.unlocked) {
      this.unlocked = true;
      this.foregroundEligible = this.computeForegroundEligibility();
      this.applyMix();
      this.startPackLoading();
    }
    this.foregroundEligible = this.computeForegroundEligibility();
    this.prepareLoops();
    this.maybeStartAuthoredMusic();
  }

  setMix(mix: AudioMix) {
    const wasSilent = this.isSilent();
    this.mix = {
      ambient: clamp01(mix.ambient),
      master: clamp01(mix.master),
      music: clamp01(mix.music),
      sfx: clamp01(mix.sfx),
      ui: clamp01(mix.ui),
      voice: clamp01(mix.voice),
    };
    this.applyMix();
    if (wasSilent !== this.isSilent()) this.syncPlayback();
    for (const entry of [...this.active]) {
      if (entry.source.loop && this.mix[cueBus(entry.cue)] === 0) this.stopAndCleanup(entry);
    }
    if (this.mix.music === 0) {
      this.streamedMusic?.music.pause();
      if (!this.streamedMusic?.started) this.musicMode = "synth";
    }
    this.prepareLoops();
    this.maybeStartAuthoredMusic();
  }

  setMuted(muted: boolean) {
    if (this.disposed || this.muted === muted) return;
    this.muted = muted;
    this.applyMix();
    this.syncPlayback();
  }

  private isSilent() {
    return this.muted || this.mix.master === 0;
  }

  private syncPlayback() {
    this.foregroundEligible = this.computeForegroundEligibility();
    if (this.isSilent()) {
      this.speech?.cancel();
      this.stopTransients();
      this.disposePrimingMusic();
      this.streamedMusic?.music.pause();
      void this.suspendContext();
    } else if (this.unlockRequested) {
      void this.unlock().catch(() => undefined);
    }
  }

  isTransientEligible() {
    return this.foregroundEligible && this.computeForegroundEligibility();
  }

  play(cue: AudioCueId, options: { position?: readonly [number, number, number] } = {}) {
    if (cue in AUTHORED_ASSET_BY_TRANSIENT) {
      return this.playTransient(cue as AudioTransientCueId, options);
    }
    return this.isTransientEligible() && this.playInternal(cue, false, options.position);
  }

  playTransient(
    cue: AudioTransientCueId,
    options: { position?: readonly [number, number, number] } = {},
  ) {
    if (!this.isTransientEligible()) return false;
    const authoredBuffer =
      this.packState === "ready"
        ? this.authoredBuffers.get(AUTHORED_ASSET_BY_TRANSIENT[cue])
        : null;
    if (!authoredBuffer) return this.playInternal(cue, false, options.position);
    const authored = this.startSource(authoredBuffer, {
      bus: "sfx",
      cue,
      kind: "authored-transient",
      loop: false,
      ...(options.position ? { position: options.position } : {}),
    });
    if (authored) return true;
    const fallbackPlayed = this.playInternal(cue, false, options.position);
    this.failPack(this.packGeneration, false);
    return fallbackPlayed;
  }

  speak(text: string, options: { rate?: number; volumeScale?: number } = {}) {
    if (
      !this.isTransientEligible() ||
      !this.speech ||
      !this.utteranceFactory ||
      this.voiceCount >= 2
    ) {
      return false;
    }
    const utterance = this.utteranceFactory(text);
    utterance.lang = "zh-CN";
    utterance.pitch = 0.82;
    utterance.rate = options.rate ?? 0.92;
    utterance.volume = clamp01(this.mix.master * this.mix.voice * (options.volumeScale ?? 1));
    this.voiceCount += 1;
    const settle = () => {
      this.voiceCount = Math.max(0, this.voiceCount - 1);
    };
    utterance.onend = settle;
    utterance.onerror = settle;
    this.speech.speak(utterance);
    return true;
  }

  setListenerPose(
    position: readonly [number, number, number],
    forward: readonly [number, number, number],
    up: readonly [number, number, number],
  ) {
    const context = this.context;
    if (!context || !this.unlocked) return;
    const { listener, currentTime: at } = context;
    if (listener.positionX && listener.positionY && listener.positionZ) {
      listener.positionX.setValueAtTime(position[0], at);
      listener.positionY.setValueAtTime(position[1], at);
      listener.positionZ.setValueAtTime(position[2], at);
    } else {
      listener.setPosition?.(...position);
    }
    if (
      listener.forwardX &&
      listener.forwardY &&
      listener.forwardZ &&
      listener.upX &&
      listener.upY &&
      listener.upZ
    ) {
      listener.forwardX.setValueAtTime(forward[0], at);
      listener.forwardY.setValueAtTime(forward[1], at);
      listener.forwardZ.setValueAtTime(forward[2], at);
      listener.upX.setValueAtTime(up[0], at);
      listener.upY.setValueAtTime(up[1], at);
      listener.upZ.setValueAtTime(up[2], at);
    } else {
      listener.setOrientation?.(...forward, ...up);
    }
  }

  attachVisibility(documentLike: DocumentVisibility) {
    if (this.disposed) return () => undefined;
    this.foregroundVisible = !documentLike.hidden;
    this.foregroundEligible = this.computeForegroundEligibility();
    let attached = true;
    const handleVisibility = () => {
      if (documentLike.hidden) {
        this.foregroundVisible = false;
        this.foregroundEligible = false;
        this.speech?.cancel();
        this.stopTransients();
        this.primingMusic?.pause();
        this.streamedMusic?.music.pause();
        void this.suspendContext();
        return;
      }
      this.foregroundVisible = true;
      this.foregroundEligible = false;
      if (this.isSilent()) return;
      if (this.primingMusic || (!this.context && this.unlockRequested)) {
        void this.unlock().catch(() => undefined);
        return;
      }
      const contextGeneration = this.contextGeneration;
      void this.resumeContext(contextGeneration).then((running) => {
        if (
          !running ||
          contextGeneration !== this.contextGeneration ||
          !this.foregroundVisible ||
          this.disposed
        ) {
          return;
        }
        this.foregroundEligible = this.computeForegroundEligibility();
        this.prepareLoops();
        this.maybeStartAuthoredMusic();
      });
    };
    documentLike.addEventListener("visibilitychange", handleVisibility);
    const detach = () => {
      if (!attached) return;
      attached = false;
      documentLike.removeEventListener("visibilitychange", handleVisibility);
      this.visibilityDetachers.delete(detach);
    };
    this.visibilityDetachers.add(detach);
    return detach;
  }

  debugSnapshot() {
    const activeSourcesByKind = emptySourceKindCounts();
    for (const entry of this.active) activeSourcesByKind[entry.kind] += 1;
    const streaming = Boolean(
      this.streamedMusic?.started && !this.streamedMusic.music.element.paused,
    );
    if (streaming) activeSourcesByKind["authored-music"] += 1;
    return {
      abortCount: this.abortCount,
      activeSources: this.active.size + (streaming ? 1 : 0),
      activeSourcesByKind,
      authoredBufferCount: this.authoredBuffers.size,
      authoredDecodedBytes: this.authoredDecodedBytes(),
      cachedBuffers: this.buffers.size,
      contextPresent: this.context !== null,
      contextGeneration: this.contextGeneration,
      disposed: this.disposed,
      foregroundEligible: this.isTransientEligible(),
      listenerAttachments: this.visibilityDetachers.size,
      loadingAuthoredBufferCount: this.loadingAuthoredBuffers.size,
      maxInFlightDecodes: this.maxInFlightDecodes,
      maxInFlightFetches: this.maxInFlightFetches,
      mix: { ...this.mix },
      musicMode: this.musicMode,
      packState: this.packState,
      pendingDecodes: this.pendingDecodes,
      pendingFetches: this.pendingFetches,
      preparingLoops: this.preparingLoops !== null,
      streamingMusic: this.streamedMusic !== null,
      packGeneration: this.packGeneration,
      sourceEnds: this.sourceEnds,
      sourceEndsByKind: { ...this.sourceEndsByKind },
      sourceStartAttemptsByKind: { ...this.sourceStartAttemptsByKind },
      sourceStarts: this.sourceStarts,
      sourceStartsByCue: Object.fromEntries(this.sourceStartsByCue),
      sourceStartsByKind: { ...this.sourceStartsByKind },
      sourceStops: this.sourceStops,
      sourceStopsByKind: { ...this.sourceStopsByKind },
      state: this.state,
      totalDecodedBytes: this.totalDecodedBytes(),
      voiceCount: this.voiceCount,
    } as const;
  }

  dispose() {
    return (this.disposePromise ??= this.performDispose());
  }

  private async performDispose() {
    this.disposed = true;
    this.foregroundEligible = false;
    this.foregroundVisible = false;
    this.contextGeneration += 1;
    this.packGeneration += 1;
    this.abortPack();
    this.clearPackDeadline();
    this.speech?.cancel();
    this.disposePrimingMusic();
    this.disposeStreamingMusic();
    this.voiceCount = 0;
    for (const detach of [...this.visibilityDetachers]) detach();
    await this.contextQueue.catch(() => undefined);
    for (const entry of [...this.active]) {
      entry.source.onended = null;
      this.stopAndCleanup(entry);
    }
    this.active.clear();
    this.activeByCue.clear();
    this.buffers.clear();
    this.authoredBuffers.clear();
    this.loadingAuthoredBuffers.clear();
    this.manifest = null;
    this.synthMusic = null;
    this.authoredMusic = null;
    disconnectNodes(Object.values(this.buses));
    this.buses = {};
    const context = this.context;
    this.context = null;
    this.unlocked = false;
    this.musicMode = "synth";
    this.packState = "unrequested";
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
  }

  private createGraph(context: AudioContextLike) {
    const master = context.createGain();
    master.connect(context.destination);
    this.buses.master = master;
    for (const name of BUS_NAMES) {
      const bus = context.createGain();
      bus.connect(master);
      this.buses[name] = bus;
    }
  }

  private isPlayingEntry(entry: ActiveSource | null) {
    return Boolean(entry && this.active.has(entry) && !entry.stopRequested);
  }

  private checkDecodedBudget() {
    if (
      (this.packState === "loading" || this.packState === "ready") &&
      this.totalDecodedBytes() > ENGINE_DECODED_BUDGET_BYTES
    ) {
      this.failPack(this.packGeneration);
    }
  }

  private prepareLoops() {
    if (!this.computeForegroundEligibility()) return;
    if (this.preparingLoops) {
      this.prepareLoopsAgain = true;
      return;
    }
    if (
      (this.mix.ambient === 0 || this.activeByCue.get("ambient.fortress")) &&
      (this.mix.music === 0 ||
        this.isPlayingEntry(this.synthMusic) ||
        this.isPlayingEntry(this.authoredMusic) ||
        this.streamedMusic?.started)
    ) {
      return;
    }
    const context = this.context!;
    const cancelled = () => !this.computeForegroundEligibility() || this.context !== context;
    this.preparingLoops = (async () => {
      await yieldAudioTask();
      for (const cue of ["music.fortress", "ambient.fortress"] as const) {
        if (cancelled()) return;
        const cueCancelled = () =>
          cancelled() ||
          this.mix[cueBus(cue)] === 0 ||
          (cue === "music.fortress" && Boolean(this.streamedMusic && this.packState === "ready"));
        if (cueCancelled()) continue;
        if (!this.buffers.has(cue)) {
          const buffer = context.createBuffer(
            2,
            Math.ceil(cueDuration(cue) * context.sampleRate),
            context.sampleRate,
          );
          if (!(await fillLoop(buffer, cue, cueCancelled))) continue;
          this.buffers.set(cue, buffer);
          this.checkDecodedBudget();
        }
      }
      if (cancelled()) return;
      if (this.mix.music > 0 && this.musicMode !== "authored") this.startSynthMusic(1);
      if (!this.activeByCue.get("ambient.fortress")) this.playInternal("ambient.fortress", true);
      this.maybeStartAuthoredMusic();
    })()
      .catch(() => undefined)
      .finally(() => {
        this.preparingLoops = null;
        if (this.prepareLoopsAgain) {
          this.prepareLoopsAgain = false;
          this.prepareLoops();
        }
      });
  }

  private createStreamingMusic(context: AudioContextLike) {
    const music = this.primingMusic;
    this.primingMusic = null;
    if (!music) return;
    if (!context.createMediaElementSource) {
      music.dispose();
      return;
    }
    let node: AudioNodeLike | null = null;
    let gain: GainNodeLike | null = null;
    try {
      node = context.createMediaElementSource(music.element as HTMLMediaElement);
      gain = context.createGain();
      gain.gain.setValueAtTime(0, context.currentTime);
      node.connect(gain);
      gain.connect(this.buses.music!);
      this.streamedMusic = { music, node, gain, started: false, pending: false };
    } catch {
      music.dispose();
      node?.disconnect();
      gain?.disconnect();
    }
  }

  private disposePrimingMusic() {
    this.unlocking = null;
    this.primingMusic?.dispose();
    this.primingMusic = null;
  }

  private rampGain(gain: GainNodeLike, from: number, to: number, start: number, end: number) {
    gain.gain.setValueAtTime(from, start);
    gain.gain.linearRampToValueAtTime(to, end);
  }

  private startStreamingMusic() {
    const entry = this.streamedMusic;
    const context = this.context;
    if (!entry || !context || entry.pending || (entry.started && !entry.music.element.paused)) {
      return;
    }
    entry.pending = true;
    if (!entry.started) this.sourceStartAttemptsByKind["authored-music"] += 1;
    void entry.music
      .play()
      .then(() => {
        if (this.streamedMusic !== entry) return;
        if (!this.computeForegroundEligibility() || this.mix.music === 0) {
          entry.music.pause();
          return;
        }
        if (entry.music.element.paused || entry.started) return;
        entry.started = true;
        this.sourceStarts += 1;
        this.sourceStartsByKind["authored-music"] += 1;
        this.sourceStartsByCue.set(
          "music.fortress",
          (this.sourceStartsByCue.get("music.fortress") ?? 0) + 1,
        );
        this.musicMode = "authored";
        this.buffers.delete("music.fortress");
        const now = context.currentTime;
        this.rampGain(entry.gain, 0, 1, now, now + 1);
        if (this.synthMusic) {
          this.rampGain(this.synthMusic.gain, 1, 0, now, now + 1);
          this.stopEntry(this.synthMusic, now + 1);
        }
      })
      .catch(() => {
        if (
          this.streamedMusic === entry &&
          this.computeForegroundEligibility() &&
          this.mix.music > 0
        ) {
          this.failPack(this.packGeneration);
        }
      })
      .finally(() => {
        entry.pending = false;
        if (
          this.streamedMusic === entry &&
          this.computeForegroundEligibility() &&
          this.mix.music > 0 &&
          entry.music.element.paused
        ) {
          this.startStreamingMusic();
        }
      });
  }

  private disposeStreamingMusic() {
    const entry = this.streamedMusic;
    if (!entry) return;
    this.streamedMusic = null;
    entry.music.dispose();
    entry.node.disconnect();
    entry.gain.disconnect();
    if (entry.started) {
      this.sourceStops += 1;
      this.sourceStopsByKind["authored-music"] += 1;
      this.sourceEnds += 1;
      this.sourceEndsByKind["authored-music"] += 1;
    }
  }

  private applyMix() {
    if (!this.context) return;
    const at = this.context.currentTime;
    this.buses.master?.gain.setValueAtTime(this.muted ? 0 : this.mix.master, at);
    for (const name of BUS_NAMES) this.buses[name]?.gain.setValueAtTime(this.mix[name], at);
  }

  private computeForegroundEligibility() {
    return Boolean(
      !this.disposed &&
      this.unlocked &&
      !this.isSilent() &&
      this.foregroundVisible &&
      this.context?.state === "running",
    );
  }

  private suspendContext() {
    return this.enqueueContextOperation(this.contextGeneration, async (context) => {
      if (context.state === "running") await context.suspend();
      return false;
    });
  }

  private resumeContext(contextGeneration: number) {
    return this.enqueueContextOperation(contextGeneration, async (context) => {
      if (this.isSilent() || !this.foregroundVisible) return false;
      if (context.state !== "running") await context.resume();
      return context.state === "running";
    });
  }

  private enqueueContextOperation(
    contextGeneration: number,
    operation: (context: AudioContextLike) => Promise<boolean>,
  ) {
    let result = false;
    const run = this.contextQueue.then(async () => {
      const context = this.context;
      if (
        !context ||
        this.disposed ||
        contextGeneration !== this.contextGeneration ||
        context.state === "closed"
      ) {
        return;
      }
      result = await operation(context);
    });
    this.contextQueue = run.catch(() => undefined);
    return run.then(
      () => result,
      () => false,
    );
  }

  private getBuffer(cue: AudioCueId) {
    const cached = this.buffers.get(cue);
    if (cached) return cached;
    if (!this.context) throw new Error("Audio context is locked");
    if (cue === "music.fortress" || cue === "ambient.fortress") {
      throw new Error("Procedural loop is not ready");
    }
    const buffer = this.context.createBuffer(
      1,
      Math.ceil(cueDuration(cue) * this.context.sampleRate),
      this.context.sampleRate,
    );
    fillCue(buffer, cue);
    this.buffers.set(cue, buffer);
    this.checkDecodedBudget();
    return buffer;
  }

  private playInternal(
    cue: AudioCueId,
    loop: boolean,
    position?: readonly [number, number, number],
  ) {
    if (
      !this.computeForegroundEligibility() ||
      (loop && (this.mix[cueBus(cue)] === 0 || !this.buffers.has(cue)))
    ) {
      return false;
    }
    const kind: ActiveSourceKind =
      cue === "music.fortress"
        ? "synth-music"
        : cue === "ambient.fortress"
          ? "ambient"
          : "synth-transient";
    return Boolean(
      this.startSource(this.getBuffer(cue), {
        bus: cueBus(cue),
        cue,
        kind,
        loop,
        ...(position ? { position } : {}),
      }),
    );
  }

  private startSynthMusic(initialGain: number) {
    if (this.isPlayingEntry(this.synthMusic)) return this.synthMusic;
    const context = this.context;
    if (!context || !this.buffers.has("music.fortress")) return null;
    const entry = this.startSource(this.getBuffer("music.fortress"), {
      bus: "music",
      cue: "music.fortress",
      kind: "synth-music",
      loop: true,
      scheduleStart: (source, gain) => {
        gain.gain.setValueAtTime(initialGain, context.currentTime);
        source.start();
      },
    });
    if (!entry) return null;
    this.synthMusic = entry;
    this.synthStartTime = context.currentTime;
    this.musicMode = "synth";
    return entry;
  }

  private startSource(
    buffer: AudioBuffer,
    { bus, cue, kind, loop, position, scheduleStart }: SourceStartOptions,
  ) {
    const context = this.context;
    const busNode = this.buses[bus];
    if (
      !context ||
      !busNode ||
      !this.computeForegroundEligibility() ||
      (loop && this.mix[bus] === 0)
    ) {
      return null;
    }
    const activeCount = this.activeByCue.get(cue) ?? 0;
    if (!loop && activeCount >= this.maxVoicesPerCue) return null;

    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = buffer;
    source.loop = loop;
    source.connect(gain);
    const nodes: AudioNodeLike[] = [source, gain];
    if (position) {
      const panner = context.createPanner();
      panner.panningModel = "HRTF";
      panner.distanceModel = "inverse";
      panner.refDistance = 2.2;
      panner.maxDistance = 26;
      panner.rolloffFactor = 0.7;
      panner.positionX.setValueAtTime(position[0], context.currentTime);
      panner.positionY.setValueAtTime(position[1], context.currentTime);
      panner.positionZ.setValueAtTime(position[2], context.currentTime);
      gain.connect(panner);
      panner.connect(busNode);
      nodes.push(panner);
    } else {
      gain.connect(busNode);
    }
    const entry: ActiveSource = {
      buffer,
      cue,
      gain,
      kind,
      nodes,
      source,
      stopRequested: false,
      stopWhen: null,
    };
    source.onended = () => {
      this.sourceEnds += 1;
      this.sourceEndsByKind[kind] += 1;
      this.cleanupEntry(entry);
    };
    this.active.add(entry);
    this.activeByCue.set(cue, activeCount + 1);
    this.sourceStartAttemptsByKind[kind] += 1;
    try {
      if (scheduleStart) scheduleStart(source, gain);
      else source.start();
      this.sourceStarts += 1;
      this.sourceStartsByCue.set(cue, (this.sourceStartsByCue.get(cue) ?? 0) + 1);
      this.sourceStartsByKind[kind] += 1;
      return entry;
    } catch {
      source.onended = null;
      this.cleanupEntry(entry);
      return null;
    }
  }

  private cleanupEntry(entry: ActiveSource) {
    if (!this.active.delete(entry)) return;
    this.activeByCue.set(entry.cue, Math.max(0, (this.activeByCue.get(entry.cue) ?? 1) - 1));
    if (this.synthMusic === entry) this.synthMusic = null;
    if (this.authoredMusic === entry) this.authoredMusic = null;
    disconnectNodes(entry.nodes);
  }

  private stopEntry(entry: ActiveSource, when?: number) {
    if (entry.stopRequested && (when !== undefined || entry.stopWhen === null)) return;
    if (!entry.stopRequested) {
      this.sourceStops += 1;
      this.sourceStopsByKind[entry.kind] += 1;
    }
    entry.stopRequested = true;
    entry.stopWhen = when ?? null;
    try {
      entry.source.stop(when);
    } catch {
      this.cleanupEntry(entry);
    }
  }

  private stopAndCleanup(entry: ActiveSource) {
    this.stopEntry(entry);
    this.cleanupEntry(entry);
  }

  private stopTransients() {
    for (const entry of [...this.active]) {
      if (entry.kind === "authored-transient" || entry.kind === "synth-transient") {
        this.stopAndCleanup(entry);
      }
    }
  }

  private startPackLoading() {
    if (this.packState !== "unrequested" || this.disposed) return;
    if (!this.fetcher) {
      this.packState = "unavailable";
      return;
    }
    this.packState = "loading";
    const packGeneration = ++this.packGeneration;
    this.packAbort = new AbortController();
    this.deadlineHandle = this.scheduleDeadline(() => {
      if (!this.isCurrentPackGeneration(packGeneration) || this.packState !== "loading") return;
      this.abortPack();
      this.failPack(packGeneration, false);
    }, this.packDeadlineMs);
    void this.loadPack(packGeneration, this.packAbort.signal).catch(() =>
      this.failPack(packGeneration),
    );
  }

  private async loadPack(packGeneration: number, signal: AbortSignal) {
    const manifestBytes = await this.fetchBytes(
      resolveQinAudioPublicUrl(QIN_AUDIO_MANIFEST_URL, this.baseUrl),
      "application/json",
      signal,
    );
    this.guardPackGeneration(packGeneration);
    const manifest = validateQinAudioPackManifest(
      JSON.parse(new TextDecoder().decode(manifestBytes)),
    );
    const decoded = new Map<QinAudioAssetId, AudioBuffer>();
    this.loadingAuthoredBuffers = decoded;

    for (const asset of manifest.assets) {
      this.guardPackGeneration(packGeneration);
      let encoded: ArrayBuffer | null = await this.fetchBytes(
        resolveQinAudioPublicUrl(asset.url, this.baseUrl),
        asset.mimeType,
        signal,
      );
      if (encoded.byteLength !== asset.bytes) throw new Error(`${asset.id} byte count mismatch`);
      if ((await this.sha256(encoded)) !== asset.sha256) {
        throw new Error(`${asset.id} SHA-256 mismatch`);
      }
      this.guardPackGeneration(packGeneration);
      if (asset.kind === "background" && this.streamedMusic) {
        await this.streamedMusic.music.load(encoded, asset, signal);
        encoded = null;
        this.guardPackGeneration(packGeneration);
        continue;
      }
      const buffer = await this.decode(encoded);
      encoded = null;
      this.guardPackGeneration(packGeneration);
      this.validateDecodedAsset(asset, buffer);
      decoded.set(asset.id, buffer);
      if (buffersByteSize(decoded.values()) > AUDIO_PACK_BUDGETS.authoredDecodedBytes) {
        throw new Error("Authored decoded budget exceeded");
      }
      if (this.totalDecodedBytes() > ENGINE_DECODED_BUDGET_BYTES) {
        throw new Error("Engine decoded budget exceeded");
      }
    }

    this.guardPackGeneration(packGeneration);
    this.authoredBuffers = new Map(decoded);
    this.loadingAuthoredBuffers = new Map();
    this.manifest = manifest;
    this.packState = "ready";
    this.packAbort = null;
    this.clearPackDeadline();
    this.maybeStartAuthoredMusic();
  }

  private async fetchBytes(url: string, expectedMime: string, signal: AbortSignal) {
    if (!this.fetcher) throw new Error("Pack fetch is unavailable");
    this.pendingFetches += 1;
    this.maxInFlightFetches = Math.max(this.maxInFlightFetches, this.pendingFetches);
    try {
      const response = await this.abortable(this.fetcher(url, { signal }), signal);
      if (!response.ok) throw new Error(`Audio request failed with ${response.status}`);
      const contentType = response.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (contentType !== expectedMime) {
        throw new Error(`Unexpected audio MIME ${contentType ?? "missing"}`);
      }
      return await this.abortable(response.arrayBuffer(), signal);
    } finally {
      this.pendingFetches = Math.max(0, this.pendingFetches - 1);
    }
  }

  private async decode(encoded: ArrayBuffer) {
    if (!this.context) throw new Error("Audio context closed during decode");
    this.pendingDecodes += 1;
    this.maxInFlightDecodes = Math.max(this.maxInFlightDecodes, this.pendingDecodes);
    try {
      return await this.context.decodeAudioData(encoded);
    } finally {
      this.pendingDecodes = Math.max(0, this.pendingDecodes - 1);
    }
  }

  private async abortable<T>(promise: Promise<T>, signal: AbortSignal) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    let rejectAbort: ((reason: unknown) => void) | null = null;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const handleAbort = () => rejectAbort?.(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", handleAbort, { once: true });
    try {
      return await Promise.race([promise, aborted]);
    } finally {
      signal.removeEventListener("abort", handleAbort);
    }
  }

  private async sha256(bytes: ArrayBuffer) {
    if (!globalThis.crypto?.subtle) throw new Error("SHA-256 is unavailable");
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  private validateDecodedAsset(asset: QinAudioAssetV1, buffer: AudioBuffer) {
    if (buffer.numberOfChannels !== asset.channels) {
      throw new Error(`${asset.id} decoded channels mismatch`);
    }
    if (
      !Number.isFinite(buffer.duration) ||
      Math.abs(buffer.duration - asset.durationSeconds) > 0.25
    ) {
      throw new Error(`${asset.id} decoded duration mismatch`);
    }
    if (asset.kind === "background" && asset.loop!.endSeconds > buffer.duration) {
      throw new Error(`${asset.id} decoded loop range is invalid`);
    }
  }

  private maybeStartAuthoredMusic() {
    const context = this.context;
    if (
      !context ||
      !this.computeForegroundEligibility() ||
      this.mix.music === 0 ||
      this.packState !== "ready" ||
      this.authoredMusic
    ) {
      return;
    }
    if (this.streamedMusic) {
      this.startStreamingMusic();
      return;
    }
    const asset = this.manifest?.assets.find((c) => c.id === "music.qin-procession");
    const buffer = this.authoredBuffers.get("music.qin-procession");
    const synth = this.synthMusic;
    if (!asset?.loop || !buffer || !synth) return;
    const elapsed = Math.max(0, context.currentTime - this.synthStartTime);
    const boundaryTime = this.synthStartTime + (Math.floor(elapsed / 8) + 1) * 8;
    const fadeEnd = boundaryTime + 1;
    const authored = this.startSource(buffer, {
      bus: "music",
      cue: "music.fortress",
      kind: "authored-music",
      loop: true,
      scheduleStart: (source, gain) => {
        source.loopStart = asset.loop!.startSeconds;
        source.loopEnd = asset.loop!.endSeconds;
        this.rampGain(gain, 0, 1, boundaryTime, fadeEnd);
        source.start(boundaryTime, asset.loop!.startSeconds);
      },
    });
    if (!authored) {
      this.failPack(this.packGeneration, false);
      return;
    }
    this.authoredMusic = authored;
    this.musicMode = "authored";
    this.rampGain(synth.gain, 1, 0, boundaryTime, fadeEnd);
    this.stopEntry(synth, fadeEnd);
  }

  private failPack(packGeneration: number, abort = true) {
    if (
      this.disposed ||
      packGeneration !== this.packGeneration ||
      this.packState === "unavailable" ||
      this.packState === "unrequested"
    ) {
      return;
    }
    if (abort) this.abortPack();
    this.clearPackDeadline();
    this.packState = "unavailable";
    this.loadingAuthoredBuffers.clear();
    this.authoredBuffers.clear();
    this.manifest = null;
    this.disposeStreamingMusic();
    this.fallbackToSynthMusic();
  }

  private fallbackToSynthMusic() {
    const context = this.context;
    const authored = this.authoredMusic;
    if (!context || !authored) {
      this.musicMode = "synth";
      if (this.unlocked && !this.disposed) this.startSynthMusic(1);
      this.prepareLoops();
      return;
    }
    const retiringSynth = this.synthMusic;
    const synth = this.startSynthMusic(0);
    if (synth) {
      const now = context.currentTime;
      const fadeEnd =
        retiringSynth?.stopRequested && retiringSynth.stopWhen !== null
          ? Math.max(now + 1, retiringSynth.stopWhen)
          : now + 1;
      this.rampGain(synth.gain, 0, 1, now, fadeEnd);
      this.rampGain(authored.gain, 1, 0, now, now + 1);
      this.stopEntry(authored, now + 1);
    }
    this.musicMode = "synth";
  }

  private abortPack() {
    const controller = this.packAbort;
    this.packAbort = null;
    if (!controller || controller.signal.aborted) return;
    this.abortCount += 1;
    controller.abort();
  }

  private clearPackDeadline() {
    if (this.deadlineHandle === null) return;
    this.clearDeadline(this.deadlineHandle);
    this.deadlineHandle = null;
  }

  private isCurrentPackGeneration(packGeneration: number) {
    return !this.disposed && packGeneration === this.packGeneration;
  }

  private guardPackGeneration(packGeneration: number) {
    if (!this.isCurrentPackGeneration(packGeneration) || this.packState !== "loading") {
      throw new Error("Stale audio pack generation");
    }
  }

  private authoredDecodedBytes() {
    return buffersByteSize([
      ...this.authoredBuffers.values(),
      ...this.loadingAuthoredBuffers.values(),
      ...[...this.active].filter((e) => e.kind.startsWith("authored")).map((e) => e.buffer),
    ]);
  }

  private totalDecodedBytes() {
    return buffersByteSize([
      ...this.buffers.values(),
      ...this.authoredBuffers.values(),
      ...this.loadingAuthoredBuffers.values(),
      ...[...this.active].map((e) => e.buffer),
    ]);
  }
}
