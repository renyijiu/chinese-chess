import {
  MAX_ONLINE_FRAME_BYTES,
  SIGNALING_VERSION,
  decodeSignalingMessageV1,
  encodeSignalingMessageV1,
  isSignalingMessageExpired,
  type OnlineIntentV1,
  type SignalingAnswerV1,
  type SignalingOfferV1,
} from "../../../lib/xiangqi/online";

const CHANNEL_LABEL = "xiangqi-v1";
const MAX_QUEUED_FRAMES = 32;
const MAX_QUEUED_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();

export type PeerSessionPhase =
  | "idle"
  | "gathering"
  | "waiting-answer"
  | "answer-ready"
  | "connecting"
  | "open"
  | "disconnected-grace"
  | "failed"
  | "closed";

export type PeerSessionFailure =
  | "gather-timeout"
  | "connect-timeout"
  | "disconnect-timeout"
  | "connection-failed"
  | "channel-closed"
  | "channel-error"
  | "invalid-channel"
  | "signaling-error"
  | "send-error";

export type PeerSessionErrorCode =
  | "invalid-state"
  | "invalid-signal"
  | "identity-mismatch"
  | "signal-expired"
  | "gather-timeout";

export type PeerSessionFrameRejection = "binary" | "message-too-large" | "rate-limit";

export type PeerSessionSendResult =
  | Readonly<{ ok: true; queued: boolean }>
  | Readonly<{ ok: false; reason: "not-open" | "message-too-large" | "queue-full" | "send-error" }>;

export interface PeerSessionSnapshot {
  readonly phase: PeerSessionPhase;
  readonly connectionState: RTCPeerConnectionState | null;
  readonly queuedFrames: number;
  readonly queuedBytes: number;
  readonly failure: PeerSessionFailure | null;
}

export interface PeerSessionIdentity {
  readonly role: "host" | "guest";
  readonly sessionId: string;
  readonly pairingId: string;
  readonly matchId: string;
  readonly localPeerId: string;
  readonly remotePeerId?: string | null;
  readonly intent: OnlineIntentV1;
}

export interface PeerSessionTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DataChannelPort {
  readonly label: string;
  readonly ordered: boolean;
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void;
}

export interface PeerConnectionPort {
  readonly iceGatheringState: RTCIceGatheringState;
  readonly connectionState: RTCPeerConnectionState;
  readonly localDescription: RTCSessionDescription | null;
  readonly sctp: Readonly<{ maxMessageSize: number }> | null;
  createDataChannel(label: string, options?: RTCDataChannelInit): DataChannelPort;
  createOffer(): Promise<RTCSessionDescriptionInit>;
  createAnswer(): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  close(): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void;
}

export interface PeerSessionOptions {
  readonly identity: PeerSessionIdentity;
  readonly peerConnectionFactory: (configuration?: RTCConfiguration) => PeerConnectionPort;
  readonly timers?: PeerSessionTimers;
  readonly now?: () => number;
  readonly rtcConfiguration?: RTCConfiguration;
  readonly signalingTtlMs?: number;
  readonly gatherTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly disconnectGraceMs?: number;
  readonly maxBufferedAmountBytes?: number;
  readonly bufferedAmountLowThreshold?: number;
  readonly inboundRateLimit?: Readonly<{ maximumFrames: number; windowMs: number }>;
  readonly onFrame: (frame: string) => void;
  readonly onFrameRejected?: (reason: PeerSessionFrameRejection) => void;
}

const defaultTimers: PeerSessionTimers = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class PeerSessionError extends Error {
  constructor(readonly code: PeerSessionErrorCode) {
    super(code);
    this.name = "PeerSessionError";
  }
}

export class PeerSession {
  private readonly options: PeerSessionOptions;
  private readonly timers: PeerSessionTimers;
  private readonly now: () => number;
  private readonly signalingTtlMs: number;
  private readonly gatherTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly disconnectGraceMs: number;
  private readonly maxBufferedAmountBytes: number;
  private readonly bufferedAmountLowThreshold: number;
  private readonly inboundRateLimit: Readonly<{ maximumFrames: number; windowMs: number }>;
  private readonly subscribers = new Set<(snapshot: PeerSessionSnapshot) => void>();
  private readonly disposers: Array<() => void> = [];
  private readonly timerHandles = new Set<unknown>();
  private readonly sendQueue: Array<{ readonly frame: string; readonly bytes: number }> = [];
  private readonly inboundFrameTimes: number[] = [];

  private peerConnection: PeerConnectionPort | null = null;
  private dataChannel: DataChannelPort | null = null;
  private activeOffer: SignalingOfferV1 | null = null;
  private remotePeerId: string | null;
  private phase: PeerSessionPhase = "idle";
  private failure: PeerSessionFailure | null = null;
  private queuedBytes = 0;
  private inboundFrameHead = 0;
  private inboundRateLimitedUntil = 0;
  private generation = 1;
  private resourcesReleased = false;
  private connectTimer: unknown = null;
  private disconnectTimer: unknown = null;
  private snapshot: PeerSessionSnapshot = {
    phase: "idle",
    connectionState: null,
    queuedFrames: 0,
    queuedBytes: 0,
    failure: null,
  };

  constructor(options: PeerSessionOptions) {
    this.options = options;
    this.remotePeerId = options.identity.remotePeerId ?? null;
    this.timers = options.timers ?? defaultTimers;
    this.now = options.now ?? Date.now;
    this.signalingTtlMs = options.signalingTtlMs ?? 10 * 60_000;
    this.gatherTimeoutMs = options.gatherTimeoutMs ?? 15_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    this.disconnectGraceMs = options.disconnectGraceMs ?? 15_000;
    this.maxBufferedAmountBytes = options.maxBufferedAmountBytes ?? 256 * 1024;
    this.bufferedAmountLowThreshold = options.bufferedAmountLowThreshold ?? 64 * 1024;
    this.inboundRateLimit = options.inboundRateLimit ?? { maximumFrames: 120, windowMs: 10_000 };
  }

  getSnapshot(): PeerSessionSnapshot {
    return this.snapshot;
  }

  getRemotePeerId(): string | null {
    return this.remotePeerId;
  }

  subscribe(listener: (snapshot: PeerSessionSnapshot) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  async createOffer(): Promise<string> {
    this.assertReady("host", "idle");
    const generation = this.generation;
    const peerConnection = this.ensurePeerConnection(generation);
    return this.runSignaling(generation, async () => {
      const channel = peerConnection.createDataChannel(CHANNEL_LABEL, { ordered: true });
      if (!this.attachDataChannel(channel, generation)) throw new PeerSessionError("invalid-state");
      this.publish("gathering");
      const description = await this.gatherLocalDescription(peerConnection, "offer", generation);
      const { identity } = this.options;
      const createdAt = this.now();
      const message: SignalingOfferV1 = {
        signalVersion: SIGNALING_VERSION,
        kind: "offer",
        sessionId: identity.sessionId,
        pairingId: identity.pairingId,
        matchId: identity.matchId,
        hostPeerId: identity.localPeerId,
        intent: identity.intent,
        createdAt,
        expiresAt: createdAt + this.signalingTtlMs,
        description,
      };
      const encoded = this.encodeSignal(message);
      this.activeOffer = message;
      this.publish("waiting-answer");
      return encoded;
    });
  }

  async acceptOffer(frame: string): Promise<string> {
    this.assertReady("guest", "idle");
    const offer = this.decodeFreshSignal(frame, "offer");
    const { identity } = this.options;
    if (
      !this.matchesBaseIdentity(offer, identity) ||
      (this.remotePeerId !== null && offer.hostPeerId !== this.remotePeerId) ||
      offer.hostPeerId === identity.localPeerId
    ) {
      throw new PeerSessionError("identity-mismatch");
    }
    this.remotePeerId = offer.hostPeerId;

    const generation = this.generation;
    const peerConnection = this.ensurePeerConnection(generation);
    return this.runSignaling(generation, async () => {
      this.publish("gathering");
      await peerConnection.setRemoteDescription(offer.description);
      this.assertCurrent(generation);
      const description = await this.gatherLocalDescription(peerConnection, "answer", generation);
      const createdAt = this.now();
      const encoded = this.encodeSignal({
        signalVersion: SIGNALING_VERSION,
        kind: "answer",
        sessionId: offer.sessionId,
        pairingId: offer.pairingId,
        matchId: offer.matchId,
        hostPeerId: offer.hostPeerId,
        guestPeerId: identity.localPeerId,
        intent: offer.intent,
        createdAt,
        expiresAt: createdAt + this.signalingTtlMs,
        description,
      });
      if (
        peerConnection.connectionState === "connecting" ||
        peerConnection.connectionState === "connected"
      ) {
        this.beginConnecting(generation);
      } else {
        this.publish("answer-ready");
      }
      return encoded;
    });
  }

  async acceptAnswer(frame: string): Promise<void> {
    this.assertReady("host", "waiting-answer");
    const offer = this.activeOffer;
    if (offer === null) throw new PeerSessionError("invalid-state");
    const answer = this.decodeFreshSignal(frame, "answer");
    if (
      !this.matchesBaseIdentity(answer, offer) ||
      answer.hostPeerId !== offer.hostPeerId ||
      answer.hostPeerId !== this.options.identity.localPeerId ||
      (this.remotePeerId !== null && answer.guestPeerId !== this.remotePeerId)
    ) {
      throw new PeerSessionError("identity-mismatch");
    }
    this.remotePeerId = answer.guestPeerId;

    const generation = this.generation;
    const peerConnection = this.peerConnection;
    if (peerConnection === null) throw new PeerSessionError("invalid-state");
    await this.runSignaling(generation, async () => {
      await peerConnection.setRemoteDescription(answer.description);
      this.assertCurrent(generation);
      this.beginConnecting(generation);
    });
  }

  send(frame: string): PeerSessionSendResult {
    const channel = this.dataChannel;
    const peerConnection = this.peerConnection;
    if (this.phase !== "open" || channel?.readyState !== "open" || peerConnection === null) {
      return { ok: false, reason: "not-open" };
    }
    const bytes = textEncoder.encode(frame).byteLength;
    const negotiatedMaximum = peerConnection.sctp?.maxMessageSize ?? 0;
    if (bytes > MAX_ONLINE_FRAME_BYTES || (negotiatedMaximum > 0 && bytes > negotiatedMaximum)) {
      return { ok: false, reason: "message-too-large" };
    }

    if (this.sendQueue.length > 0 || channel.bufferedAmount >= this.maxBufferedAmountBytes) {
      if (
        this.sendQueue.length >= MAX_QUEUED_FRAMES ||
        this.queuedBytes + bytes > MAX_QUEUED_BYTES
      ) {
        return { ok: false, reason: "queue-full" };
      }
      this.sendQueue.push({ frame, bytes });
      this.queuedBytes += bytes;
      if (channel.bufferedAmount < this.maxBufferedAmountBytes) this.drainQueue();
      else this.publish();
      return { ok: true, queued: true };
    }

    try {
      channel.send(frame);
      return { ok: true, queued: false };
    } catch {
      this.fail("send-error");
      return { ok: false, reason: "send-error" };
    }
  }

  close(): void {
    if (this.phase === "closed" || this.phase === "failed") return;
    this.publish("closed");
    this.releaseResources();
  }

  dispose(): void {
    this.close();
  }

  private async runSignaling<T>(generation: number, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (this.isCurrent(generation)) this.fail("signaling-error");
      throw error instanceof Error ? error : new PeerSessionError("invalid-state");
    }
  }

  private async gatherLocalDescription<Kind extends "offer" | "answer">(
    peerConnection: PeerConnectionPort,
    kind: Kind,
    generation: number,
  ): Promise<Readonly<{ type: Kind; sdp: string }>> {
    const created =
      kind === "offer" ? await peerConnection.createOffer() : await peerConnection.createAnswer();
    this.assertCurrent(generation);
    await peerConnection.setLocalDescription(created);
    this.assertCurrent(generation);
    await this.waitForIceGathering(generation);
    const description = this.peerConnection?.localDescription;
    if (description?.type !== kind || typeof description.sdp !== "string") {
      throw new PeerSessionError("invalid-signal");
    }
    return { type: kind, sdp: description.sdp };
  }

  private listen(
    target: Pick<PeerConnectionPort, "addEventListener" | "removeEventListener">,
    type: string,
    generation: number,
    handler: (event: Event) => void,
  ): EventListener {
    const wrapped: EventListener = (event) => {
      if (this.isCurrent(generation)) handler(event);
    };
    target.addEventListener(type, wrapped);
    this.disposers.push(() => target.removeEventListener(type, wrapped));
    return wrapped;
  }

  private ensurePeerConnection(generation: number): PeerConnectionPort {
    if (this.peerConnection !== null) return this.peerConnection;
    const peerConnection = this.options.peerConnectionFactory(this.options.rtcConfiguration);
    this.peerConnection = peerConnection;

    this.listen(peerConnection, "connectionstatechange", generation, () =>
      this.handleConnectionStateChange(generation),
    );
    this.listen(peerConnection, "datachannel", generation, (event) => {
      const channel = (event as RTCDataChannelEvent).channel;
      if (this.options.identity.role !== "guest" || this.dataChannel !== null) {
        channel.close();
        this.fail("invalid-channel");
        return;
      }
      this.attachDataChannel(channel, generation);
    });
    this.publish();
    return peerConnection;
  }

  private attachDataChannel(channel: DataChannelPort, generation: number): boolean {
    this.dataChannel = channel;
    if (channel.label !== CHANNEL_LABEL || channel.ordered !== true) {
      this.fail("invalid-channel");
      return false;
    }
    channel.bufferedAmountLowThreshold = this.bufferedAmountLowThreshold;
    const onOpen = this.listen(channel, "open", generation, () => this.transitionToOpen());
    this.listen(channel, "message", generation, (event) =>
      this.handleMessage((event as MessageEvent<unknown>).data),
    );
    this.listen(channel, "bufferedamountlow", generation, () => this.drainQueue());
    this.listen(channel, "close", generation, () => this.fail("channel-closed"));
    this.listen(channel, "error", generation, () => this.fail("channel-error"));
    if (channel.readyState === "open") onOpen({ type: "open" } as Event);
    return true;
  }

  private waitForIceGathering(generation: number): Promise<void> {
    const peerConnection = this.peerConnection;
    if (peerConnection === null) return Promise.reject(new PeerSessionError("invalid-state"));
    if (peerConnection.iceGatheringState === "complete") return Promise.resolve();

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: PeerSessionError) => {
        if (settled) return;
        settled = true;
        peerConnection.removeEventListener("icegatheringstatechange", onGatheringChange);
        this.clearTimer(timeout);
        if (error) reject(error);
        else resolve();
      };
      const onGatheringChange: EventListener = () => {
        if (this.isCurrent(generation) && peerConnection.iceGatheringState === "complete") finish();
      };
      peerConnection.addEventListener("icegatheringstatechange", onGatheringChange);
      const timeout = this.schedule(() => {
        finish(new PeerSessionError("gather-timeout"));
        this.fail("gather-timeout");
      }, this.gatherTimeoutMs);
      this.disposers.push(() => finish(new PeerSessionError("invalid-state")));
      if (peerConnection.iceGatheringState === "complete") finish();
    });
  }

  private beginConnecting(generation: number): void {
    if (!this.isCurrent(generation)) return;
    if (this.dataChannel?.readyState === "open") {
      this.transitionToOpen();
      return;
    }
    this.publish("connecting");
    this.clearTimer(this.connectTimer);
    this.connectTimer = this.schedule(() => {
      this.connectTimer = null;
      if (this.isCurrent(generation) && this.phase !== "open") this.fail("connect-timeout");
    }, this.connectTimeoutMs);
  }

  private handleConnectionStateChange(generation: number): void {
    const state = this.peerConnection?.connectionState;
    if (state === "failed" || state === "closed") {
      this.fail("connection-failed");
    } else if (state === "disconnected") {
      this.clearTransitionTimers();
      this.publish("disconnected-grace");
      this.disconnectTimer = this.schedule(() => {
        this.disconnectTimer = null;
        if (this.isCurrent(generation) && this.phase === "disconnected-grace") {
          this.fail("disconnect-timeout");
        }
      }, this.disconnectGraceMs);
    } else if (this.phase === "answer-ready" && (state === "connecting" || state === "connected")) {
      this.beginConnecting(generation);
    } else if (this.phase === "disconnected-grace") {
      if (this.dataChannel?.readyState === "open") {
        this.transitionToOpen();
      } else {
        this.clearTimer(this.disconnectTimer);
        this.disconnectTimer = null;
        this.beginConnecting(generation);
      }
    }
  }

  private handleMessage(data: unknown): void {
    if (!this.consumeInboundRateSlot()) return;
    if (typeof data !== "string") {
      this.options.onFrameRejected?.("binary");
      return;
    }
    if (textEncoder.encode(data).byteLength > MAX_ONLINE_FRAME_BYTES) {
      this.options.onFrameRejected?.("message-too-large");
      return;
    }
    this.options.onFrame(data);
  }

  private consumeInboundRateSlot(): boolean {
    const now = this.now();
    if (now < this.inboundRateLimitedUntil) {
      this.inboundRateLimitedUntil = now + this.inboundRateLimit.windowMs;
      return false;
    }
    this.inboundRateLimitedUntil = 0;

    const oldestAllowed = now - this.inboundRateLimit.windowMs;
    while (
      this.inboundFrameHead < this.inboundFrameTimes.length &&
      this.inboundFrameTimes[this.inboundFrameHead]! <= oldestAllowed
    ) {
      this.inboundFrameHead += 1;
    }
    if (
      this.inboundFrameHead > 0 &&
      (this.inboundFrameHead >= 64 || this.inboundFrameHead * 2 >= this.inboundFrameTimes.length)
    ) {
      this.inboundFrameTimes.splice(0, this.inboundFrameHead);
      this.inboundFrameHead = 0;
    }
    if (
      this.inboundFrameTimes.length - this.inboundFrameHead >=
      this.inboundRateLimit.maximumFrames
    ) {
      this.inboundRateLimitedUntil = now + this.inboundRateLimit.windowMs;
      this.options.onFrameRejected?.("rate-limit");
      return false;
    }
    this.inboundFrameTimes.push(now);
    return true;
  }

  private transitionToOpen(): void {
    this.clearTransitionTimers();
    this.publish("open");
    this.drainQueue();
  }

  private drainQueue(): void {
    const channel = this.dataChannel;
    if (this.phase !== "open" || channel?.readyState !== "open") return;
    let changed = false;
    while (this.sendQueue.length > 0 && channel.bufferedAmount < this.maxBufferedAmountBytes) {
      const queued = this.sendQueue.shift();
      if (!queued) break;
      changed = true;
      this.queuedBytes -= queued.bytes;
      try {
        channel.send(queued.frame);
      } catch {
        this.publish();
        this.fail("send-error");
        return;
      }
    }
    if (changed) this.publish();
  }

  private decodeFreshSignal<Kind extends "offer" | "answer">(
    frame: string,
    kind: Kind,
  ): Kind extends "offer" ? SignalingOfferV1 : SignalingAnswerV1 {
    const decoded = decodeSignalingMessageV1(frame, kind);
    if (!decoded.ok || decoded.value.kind !== kind) throw new PeerSessionError("invalid-signal");
    if (isSignalingMessageExpired(decoded.value, this.now())) {
      throw new PeerSessionError("signal-expired");
    }
    return decoded.value as Kind extends "offer" ? SignalingOfferV1 : SignalingAnswerV1;
  }

  private encodeSignal(message: SignalingOfferV1 | SignalingAnswerV1): string {
    const encoded = encodeSignalingMessageV1(message);
    if (!encoded.ok) throw new PeerSessionError("invalid-signal");
    return encoded.value;
  }

  private matchesBaseIdentity(
    left: Pick<SignalingOfferV1, "sessionId" | "pairingId" | "matchId" | "intent">,
    right: Pick<PeerSessionIdentity, "sessionId" | "pairingId" | "matchId" | "intent">,
  ): boolean {
    return (
      left.sessionId === right.sessionId &&
      left.pairingId === right.pairingId &&
      left.matchId === right.matchId &&
      left.intent === right.intent
    );
  }

  private assertReady(role: PeerSessionIdentity["role"], phase: PeerSessionPhase): void {
    if (this.options.identity.role !== role || this.phase !== phase) {
      throw new PeerSessionError("invalid-state");
    }
  }

  private assertCurrent(generation: number): void {
    if (!this.isCurrent(generation)) throw new PeerSessionError("invalid-state");
  }

  private isCurrent(generation: number): boolean {
    return generation === this.generation && this.phase !== "closed" && this.phase !== "failed";
  }

  private fail(reason: PeerSessionFailure): void {
    if (this.phase === "closed" || this.phase === "failed") return;
    this.failure = reason;
    this.publish("failed");
    this.releaseResources();
  }

  private publish(phase: PeerSessionPhase = this.phase): void {
    this.phase = phase;
    this.snapshot = {
      phase,
      connectionState: this.peerConnection?.connectionState ?? null,
      queuedFrames: this.sendQueue.length,
      queuedBytes: this.queuedBytes,
      failure: this.failure,
    };
    for (const subscriber of [...this.subscribers]) subscriber(this.snapshot);
  }

  private schedule(callback: () => void, delayMs: number): unknown {
    const handle = this.timers.setTimeout(() => {
      this.timerHandles.delete(handle);
      callback();
    }, delayMs);
    this.timerHandles.add(handle);
    return handle;
  }

  private clearTimer(handle: unknown): void {
    if (handle === null || !this.timerHandles.delete(handle)) return;
    this.timers.clearTimeout(handle);
  }

  private clearTransitionTimers(): void {
    this.clearTimer(this.connectTimer);
    this.clearTimer(this.disconnectTimer);
    this.connectTimer = null;
    this.disconnectTimer = null;
  }

  private releaseResources(): void {
    if (this.resourcesReleased) return;
    this.resourcesReleased = true;
    this.generation += 1;
    for (const handle of this.timerHandles) this.timers.clearTimeout(handle);
    this.timerHandles.clear();
    this.connectTimer = null;
    this.disconnectTimer = null;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.sendQueue.length = 0;
    this.queuedBytes = 0;
    this.inboundFrameTimes.length = 0;
    this.inboundFrameHead = 0;
    this.inboundRateLimitedUntil = 0;
    this.activeOffer = null;
    this.subscribers.clear();

    const channel = this.dataChannel;
    const peerConnection = this.peerConnection;
    this.dataChannel = null;
    this.peerConnection = null;
    channel?.close();
    peerConnection?.close();
    this.snapshot = { ...this.snapshot, connectionState: null, queuedFrames: 0, queuedBytes: 0 };
  }
}
