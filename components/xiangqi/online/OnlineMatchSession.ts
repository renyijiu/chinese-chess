import type { GameCommand, GameState, MoveCommand, Side } from "../../../lib/xiangqi/index";
import { decodeOnlineMessageV1, type OnlineIntentV1 } from "../../../lib/xiangqi/online";
import {
  OnlineMatchCoordinator,
  type OnlineCommitContext,
  type OnlineCommandCommitResult,
  type OnlineCoordinatorActionResult,
  type OnlineMatchCoordinatorSnapshot,
  type OnlineMatchIdentity,
  type OnlineRematchProposal,
} from "./OnlineMatchCoordinator";
import {
  PeerSession,
  type PeerConnectionPort,
  type PeerSessionIdentity,
  type PeerSessionSnapshot,
} from "./PeerSession";
import { onlineSideForRematch } from "../game/match";

export interface OnlineMatchSessionIdentity {
  readonly role: "host" | "guest";
  readonly sessionId: string;
  readonly pairingId: string;
  readonly matchId: string;
  readonly localPeerId: string;
  readonly remotePeerId?: string | null;
  readonly intent: OnlineIntentV1;
  readonly localSide?: Side;
  readonly rematchIndex?: number;
}

export interface BoundOnlineMatchIdentity extends OnlineMatchIdentity {
  readonly intent: OnlineIntentV1;
}

export interface OnlineMatchSessionSnapshot {
  readonly peer: PeerSessionSnapshot;
  readonly coordinator: OnlineMatchCoordinatorSnapshot | null;
  readonly outboundSignal: string | null;
  readonly identity: BoundOnlineMatchIdentity | null;
  readonly error: string | null;
  readonly reconnectRequired: boolean;
  readonly rotatingToMatchId: string | null;
}

export interface OnlineMatchSessionOptions {
  readonly identity: OnlineMatchSessionIdentity;
  readonly rtcConfiguration?: RTCConfiguration;
  readonly peerConnectionFactory: (configuration?: RTCConfiguration) => PeerConnectionPort;
  readonly getGame: () => GameState;
  readonly bindMatch: (identity: BoundOnlineMatchIdentity) => Promise<boolean>;
  readonly commitCommand: (
    command: GameCommand,
    context: OnlineCommitContext,
  ) => Promise<OnlineCommandCommitResult>;
  readonly installRecoveredGame: (game: GameState) => Promise<boolean>;
  readonly installRematch: (
    identity: BoundOnlineMatchIdentity,
    proposal: OnlineRematchProposal,
  ) => Promise<boolean>;
  readonly digest: (canonicalSerializedGame: string) => string | Promise<string>;
  readonly createId: () => string;
}

const INVALID_PHASE: OnlineCoordinatorActionResult = { ok: false, reason: "invalid-phase" };

/**
 * Browser-facing facade for one manual-signaling attempt. SDP/ICE state lives
 * only here and is discarded on refresh; SavedMatch remains game-only state.
 */
export class OnlineMatchSession {
  readonly #options: OnlineMatchSessionOptions;
  readonly #peer: PeerSession;
  readonly #subscribers = new Set<(snapshot: OnlineMatchSessionSnapshot) => void>();
  readonly #earlyFrames: string[] = [];
  readonly #nextMatchFrames: string[] = [];
  readonly #retiredMatchIds = new Set<string>();
  #coordinator: OnlineMatchCoordinator | null = null;
  #unsubscribePeer: (() => void) | null = null;
  #unsubscribeCoordinator: (() => void) | null = null;
  #coordinatorStarted = false;
  #coordinatorIdentity: BoundOnlineMatchIdentity | null = null;
  #rotatingProposalId: string | null = null;
  #expectedNextMatchId: string | null = null;
  #disposed = false;
  #snapshot: OnlineMatchSessionSnapshot;

  constructor(options: OnlineMatchSessionOptions) {
    this.#options = options;
    const { role, sessionId, pairingId, matchId, localPeerId, intent, remotePeerId } =
      options.identity;
    const identity: PeerSessionIdentity = {
      role,
      sessionId,
      pairingId,
      matchId,
      localPeerId,
      intent,
      ...(remotePeerId === undefined ? {} : { remotePeerId }),
    };
    this.#peer = new PeerSession({
      identity,
      peerConnectionFactory: options.peerConnectionFactory,
      onFrame: (frame) => this.#routeFrame(frame),
      onFrameRejected: (reason) => this.#publish({ error: `frame-${reason}` }),
      ...(options.rtcConfiguration === undefined
        ? {}
        : { rtcConfiguration: options.rtcConfiguration }),
    });
    this.#snapshot = Object.freeze({
      peer: this.#peer.getSnapshot(),
      coordinator: null,
      outboundSignal: null,
      identity: null,
      error: null,
      reconnectRequired: false,
      rotatingToMatchId: null,
    });
    this.#unsubscribePeer = this.#peer.subscribe((peer) => {
      const unavailable =
        peer.phase === "disconnected-grace" || peer.phase === "failed" || peer.phase === "closed";
      this.#publish({
        peer,
        outboundSignal: peer.phase === "open" ? null : this.#snapshot.outboundSignal,
        reconnectRequired: peer.phase === "failed" || peer.phase === "closed",
      });
      if (unavailable) void this.#coordinator?.setTransportAvailable(false);
      if (peer.phase === "open") {
        void this.#coordinator?.setTransportAvailable(true);
        void this.#startCoordinator();
      }
    });
  }

  getSnapshot(): OnlineMatchSessionSnapshot {
    return this.#snapshot;
  }

  subscribe(listener: (snapshot: OnlineMatchSessionSnapshot) => void): () => void {
    this.#subscribers.add(listener);
    listener(this.#snapshot);
    return () => this.#subscribers.delete(listener);
  }

  createOffer(): Promise<string> {
    return this.#runSignaling(async () => {
      const signal = await this.#peer.createOffer();
      this.#publish({ outboundSignal: signal, error: null });
      return signal;
    });
  }

  acceptOffer(frame: string): Promise<string> {
    return this.#runSignaling(async () => {
      const signal = await this.#peer.acceptOffer(frame);
      await this.#bindCoordinator();
      this.#publish({ outboundSignal: signal, error: null });
      return signal;
    });
  }

  acceptAnswer(frame: string): Promise<void> {
    return this.#runSignaling(async () => {
      await this.#peer.acceptAnswer(frame);
      await this.#bindCoordinator();
      this.#publish({ outboundSignal: null, error: null });
    });
  }

  setLocalReady = (): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.setLocalReady());

  submitLocalMove = (command: MoveCommand): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.submitLocalMove(command));

  submitLocalResign = (): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.submitLocalResign());

  requestRematch = (): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.requestRematch());

  acceptRematch = (): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.acceptRematch());

  declineRematch = (): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.declineRematch());

  cancelRematch = (): Promise<OnlineCoordinatorActionResult> =>
    this.#delegate((coordinator) => coordinator.cancelRematch());

  setVisible(visible: boolean): Promise<void> {
    return this.#coordinator?.setVisible(visible) ?? Promise.resolve();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribePeer?.();
    this.#unsubscribePeer = null;
    this.#teardownCoordinator();
    this.#peer.dispose();
    this.#earlyFrames.length = 0;
    this.#nextMatchFrames.length = 0;
    this.#subscribers.clear();
  }

  #delegate(
    action: (coordinator: OnlineMatchCoordinator) => Promise<OnlineCoordinatorActionResult>,
  ): Promise<OnlineCoordinatorActionResult> {
    return this.#coordinator ? action(this.#coordinator) : Promise.resolve(INVALID_PHASE);
  }

  async #runSignaling<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.#publish({ error: error instanceof Error ? error.message : "signaling-error" });
      throw error;
    }
  }

  #teardownCoordinator(): void {
    this.#unsubscribeCoordinator?.();
    this.#unsubscribeCoordinator = null;
    this.#coordinator?.dispose();
    this.#coordinator = null;
  }

  async #bindCoordinator(): Promise<void> {
    if (this.#disposed || this.#coordinator) return;
    const remotePeerId = this.#peer.getRemotePeerId();
    if (!remotePeerId) throw new Error("remote-peer-missing");
    const {
      role,
      rematchIndex = 0,
      localSide,
      pairingId,
      sessionId,
      matchId,
      localPeerId,
      intent,
    } = this.#options.identity;
    const identity: BoundOnlineMatchIdentity = {
      pairingId,
      sessionId,
      matchId,
      localPeerId,
      remotePeerId,
      signalingRole: role,
      localSide: localSide ?? onlineSideForRematch(rematchIndex, role),
      intent,
      rematchIndex,
    };
    if (!(await this.#options.bindMatch(identity))) throw new Error("match-bind-failed");
    if (this.#disposed) return;

    this.#installCoordinator(identity);
    if (this.#peer.getSnapshot().phase === "open") await this.#startCoordinator();
  }

  #installCoordinator(identity: BoundOnlineMatchIdentity): void {
    const coordinator = new OnlineMatchCoordinator({
      identity,
      send: (frame) => this.#peer.send(frame),
      getGame: this.#options.getGame,
      commitCommand: this.#options.commitCommand,
      installRecoveredGame: this.#options.installRecoveredGame,
      digest: this.#options.digest,
      createId: this.#options.createId,
      timers: {
        setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
        clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    });
    this.#coordinator = coordinator;
    this.#coordinatorIdentity = identity;
    this.#coordinatorStarted = false;
    this.#unsubscribeCoordinator = coordinator.subscribe((snapshot) => {
      this.#publish({ coordinator: snapshot });
      if (snapshot.rematch.agreedProposal) {
        void this.#rotateCoordinator(snapshot.rematch.agreedProposal);
      }
    });
    this.#publish({ identity, coordinator: coordinator.getSnapshot() });
  }

  async #startCoordinator(): Promise<void> {
    const coordinator = this.#coordinator;
    if (
      !coordinator ||
      this.#coordinatorStarted ||
      this.#disposed ||
      this.#peer.getSnapshot().phase !== "open"
    ) {
      return;
    }
    this.#coordinatorStarted = true;
    const result = await coordinator.start();
    if (!result.ok) {
      this.#publish({ error: `coordinator-${result.reason}` });
      return;
    }
    for (const frame of this.#earlyFrames.splice(0)) this.#routeFrame(frame);
    if (this.#expectedNextMatchId === this.#coordinatorIdentity?.matchId) {
      this.#expectedNextMatchId = null;
      for (const frame of this.#nextMatchFrames.splice(0)) await coordinator.handleFrame(frame);
    }
  }

  #routeFrame(frame: string): void {
    if (this.#disposed) return;
    const coordinator = this.#coordinator;
    const identity = this.#coordinatorIdentity;
    if (!coordinator || !this.#coordinatorStarted || !identity) {
      if (this.#earlyFrames.length < 32) this.#earlyFrames.push(frame);
      return;
    }
    const decoded = decodeOnlineMessageV1(frame);
    if (!decoded.ok || decoded.value.matchId === identity.matchId) {
      void coordinator.handleFrame(frame);
      return;
    }
    if (decoded.value.matchId === this.#expectedNextMatchId) {
      if (this.#nextMatchFrames.length < 32) this.#nextMatchFrames.push(frame);
      return;
    }
    if (this.#retiredMatchIds.has(decoded.value.matchId)) return;
    void coordinator.handleFrame(frame);
  }

  async #rotateCoordinator(proposal: OnlineRematchProposal): Promise<void> {
    if (this.#disposed || this.#rotatingProposalId === proposal.proposalId) return;
    const previousIdentity = this.#coordinatorIdentity;
    if (!previousIdentity || !this.#coordinator) return;
    this.#rotatingProposalId = proposal.proposalId;
    this.#expectedNextMatchId = proposal.nextMatchId;
    this.#publish({ rotatingToMatchId: proposal.nextMatchId, error: null });

    const identity: BoundOnlineMatchIdentity = Object.freeze({
      ...previousIdentity,
      matchId: proposal.nextMatchId,
      rematchIndex: proposal.nextRematchIndex,
      localSide: onlineSideForRematch(proposal.nextRematchIndex, previousIdentity.signalingRole),
    });

    let installed = false;
    try {
      installed = await this.#options.installRematch(identity, proposal);
    } catch {
      installed = false;
    }
    if (this.#disposed) return;
    if (!installed) {
      this.#expectedNextMatchId = null;
      this.#nextMatchFrames.length = 0;
      this.#rotatingProposalId = null;
      this.#publish({
        rotatingToMatchId: null,
        error: "rematch-install-failed",
        reconnectRequired: true,
      });
      return;
    }

    this.#teardownCoordinator();
    this.#retiredMatchIds.add(previousIdentity.matchId);
    this.#installCoordinator(identity);
    const isOpen = this.#peer.getSnapshot().phase === "open";
    if (this.#coordinator && !isOpen) await this.#coordinator.setTransportAvailable(false);
    this.#publish({ rotatingToMatchId: null, error: null, reconnectRequired: false });
    if (isOpen) await this.#startCoordinator();
    this.#rotatingProposalId = null;
  }

  #publish(patch: Partial<OnlineMatchSessionSnapshot>): void {
    if (this.#disposed) return;
    this.#snapshot = Object.freeze({ ...this.#snapshot, ...patch });
    for (const subscriber of [...this.#subscribers]) subscriber(this.#snapshot);
  }
}
