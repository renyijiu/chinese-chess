import {
  POPULAR_RULESET_ID,
  XIANGQI_SCHEMA_VERSION,
  createInitialGame,
  dispatch,
  serializeGame,
  type GameCommand,
  type GameState,
  type MoveCommand,
  type ReplayCommand,
  type Side,
} from "../../../lib/xiangqi/index";
import {
  ONLINE_PROTOCOL_VERSION,
  decodeOnlineMessageV1,
  encodeOnlineMessageV1,
  validateSnapshotForFastForwardV1,
  type CommandMessageV1,
  type ErrorMessageV1,
  type HelloMessageV1,
  type OnlineErrorCodeV1,
  type OnlineIntentV1,
  type OnlineLivenessPurposeV1,
  type OnlineMessageV1,
  type OnlineWireFrame,
  type RematchMessageV1,
  type ResignCommitMessageV1,
  type ResignRequestMessageV1,
  type SignalingRole,
  type SnapshotMessageV1,
  type SnapshotRequestMessageV1,
} from "../../../lib/xiangqi/online/index";

export type OnlineMatchCoordinatorPhase =
  | "idle"
  | "handshaking"
  | "awaiting-ready"
  | "playable"
  | "awaiting-ack"
  | "syncing"
  | "terminal"
  | "stalled"
  | "revalidating"
  | "repair-required"
  | "failed"
  | "disposed";

export interface OnlinePendingCommand {
  readonly kind: "move";
  readonly commandId: string;
  readonly messageSeq: number;
  readonly expectedRevision: number;
  readonly afterRevision: number;
  readonly afterHash: string;
}

export interface OnlinePendingResign {
  readonly kind: "resign";
  readonly stage: "request" | "commit";
  readonly proposalId: string;
  readonly commandId: string | null;
  readonly messageSeq: number;
  readonly resigningSide: Side;
  readonly expectedRevision: number;
  readonly afterRevision: number | null;
  readonly afterHash: string | null;
}

export type OnlinePendingOperation = OnlinePendingCommand | OnlinePendingResign;

export type OnlineCoordinatorIssue =
  | Readonly<{ kind: "ack-timeout"; relatedId: string }>
  | Readonly<{ kind: "pong-timeout"; relatedId: string }>
  | Readonly<{ kind: "transport-unavailable"; relatedId: null }>
  | Readonly<{ kind: "hidden"; relatedId: null }>;

export interface OnlineRematchProposal {
  readonly proposalId: string;
  readonly nextMatchId: string;
  readonly nextRematchIndex: number;
  readonly hostSide: Side;
  readonly terminalRevision: number;
  readonly terminalHash: string;
  readonly owner: "local" | "remote";
}

export interface OnlineCoordinatorError {
  readonly code: OnlineErrorCodeV1;
  readonly fatal: boolean;
  readonly relatedSeq: number;
}

export interface OnlineMatchCoordinatorSnapshot {
  readonly phase: OnlineMatchCoordinatorPhase;
  readonly localReady: boolean;
  readonly remoteReady: boolean;
  readonly pending: OnlinePendingOperation | null;
  readonly control: Readonly<{
    transportAvailable: boolean;
    visible: boolean;
    outstandingPingNonce: string | null;
  }>;
  readonly rematch: Readonly<{
    supported: boolean;
    status: "idle" | "requested" | "received" | "agreed" | "declined" | "cancelled";
    proposal: OnlineRematchProposal | null;
    agreedProposal: OnlineRematchProposal | null;
  }>;
  readonly issue: OnlineCoordinatorIssue | null;
  readonly error: OnlineCoordinatorError | null;
  readonly revision: number;
  readonly hash: string | null;
}

export interface OnlineMatchIdentity {
  readonly pairingId: string;
  readonly sessionId: string;
  readonly matchId: string;
  readonly localPeerId: string;
  readonly remotePeerId: string;
  readonly signalingRole: SignalingRole;
  readonly localSide: Side;
  readonly intent: OnlineIntentV1;
  readonly rematchIndex?: number;
}

export type OnlineCoordinatorSendResult =
  | Readonly<{ ok: true; queued?: boolean }>
  | Readonly<{ ok: false; reason?: string }>;

export type OnlineCommandCommitResult = Readonly<{
  status: "committed" | "rejected" | "superseded";
}>;

export interface OnlineCommitContext {
  readonly origin: "local" | "remote";
  /** Side whose rule command is being committed; transport direction is not sufficient for resign. */
  readonly actorSide: Side;
  readonly commandId: string;
  readonly senderPeerId: string;
  readonly messageSeq: number | null;
}

export interface OnlineMatchCoordinatorTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface OnlineMatchCoordinatorOptions {
  readonly identity: OnlineMatchIdentity;
  readonly send: (frame: string) => OnlineCoordinatorSendResult;
  readonly getGame: () => GameState;
  readonly commitCommand: (
    command: GameCommand,
    context: OnlineCommitContext,
  ) => Promise<OnlineCommandCommitResult>;
  readonly installRecoveredGame: (game: GameState) => Promise<boolean>;
  readonly digest: (canonicalSerializedGame: string) => string | Promise<string>;
  readonly createId: () => string;
  readonly timers: OnlineMatchCoordinatorTimers;
  readonly ackTimeoutMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly pongTimeoutMs?: number | undefined;
}

export type OnlineCoordinatorActionFailureReason =
  | "already-started"
  | "invalid-phase"
  | "not-local-turn"
  | "unsupported"
  | "invalid-command"
  | "commit-failed"
  | "state-mismatch"
  | "send-failed"
  | "disposed";

export type OnlineCoordinatorActionResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: OnlineCoordinatorActionFailureReason }>;

type OutgoingPayload = OnlineMessageV1 extends infer Message
  ? Message extends OnlineMessageV1
    ? Omit<Message, "v" | "pairingId" | "sessionId" | "matchId" | "senderPeerId" | "seq">
    : never
  : never;

interface PreparedMessage {
  readonly message: OnlineMessageV1;
  readonly frame: string;
}

interface GameFingerprint {
  readonly game: GameState;
  readonly serialized: string;
  readonly revision: number;
  readonly hash: string;
}

interface RemoteHelloState {
  readonly revision: number;
  readonly hash: string;
  readonly snapshotSupported: boolean;
  readonly rematchSupported: boolean;
}

interface ActiveSnapshotRequest {
  readonly requestId: string;
  readonly remoteRevision: number;
  readonly remoteHash: string;
}

interface CachedCommandReceipt {
  readonly signature: string;
  readonly ackFrame: string;
}

interface TimedTask {
  timer: unknown;
  timedOut: boolean;
}

interface AckExpectation extends TimedTask {
  readonly kind: "move" | "resign-commit";
  readonly messageId: string;
  readonly messageSeq: number;
  readonly expectedRevision: number;
  readonly afterRevision: number;
  readonly afterHash: string;
  readonly proposalId: string | null;
  readonly resigningSide: Side | null;
}

interface LocalResignProposal extends TimedTask {
  readonly proposalId: string;
  readonly messageSeq: number;
  readonly resigningSide: Side;
  readonly knownRevision: number;
  readonly knownHash: string;
}

interface OutstandingPing extends TimedTask {
  readonly nonce: string;
  readonly purpose: OnlineLivenessPurposeV1;
  readonly revision: number;
  readonly hash: string;
}

interface ActiveRematchProposal extends OnlineRematchProposal {
  readonly ownerRole: SignalingRole;
}

const MAX_CACHED_RECEIPTS = 512;
const DEFAULT_ACK_TIMEOUT_MS = 12_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_PONG_TIMEOUT_MS = 20_000;

const oppositeSide = (side: Side): Side => (side === "red" ? "black" : "red");
const oppositeRole = (role: SignalingRole): SignalingRole => (role === "host" ? "guest" : "host");
const actionFailure = (
  reason: OnlineCoordinatorActionFailureReason,
): OnlineCoordinatorActionResult => ({ ok: false, reason });

const REMATCH_KEYS = [
  "proposalId",
  "nextMatchId",
  "nextRematchIndex",
  "hostSide",
  "terminalRevision",
  "terminalHash",
] as const;

type RematchCore = Pick<OnlineRematchProposal, (typeof REMATCH_KEYS)[number]>;

const pickRematchCore = (src: RematchCore): RematchCore => ({
  proposalId: src.proposalId,
  nextMatchId: src.nextMatchId,
  nextRematchIndex: src.nextRematchIndex,
  hostSide: src.hostSide,
  terminalRevision: src.terminalRevision,
  terminalHash: src.terminalHash,
});

const commandSignature = (m: CommandMessageV1): string =>
  JSON.stringify([
    m.commandId,
    m.actorSide,
    m.expectedRevision,
    m.beforeHash,
    m.command,
    m.afterRevision,
    m.afterHash,
  ]);

const resignSignature = (m: ResignCommitMessageV1): string =>
  JSON.stringify([
    m.proposalId,
    m.commandId,
    m.resigningSide,
    m.expectedRevision,
    m.beforeHash,
    m.afterRevision,
    m.afterHash,
  ]);

/**
 * Serializes the online protocol around injected authoritative game callbacks.
 * It owns protocol state and receipts, but never owns transport, React, or the
 * mutable game state itself.
 */
export class OnlineMatchCoordinator {
  readonly #options: OnlineMatchCoordinatorOptions;
  readonly #ackTimeoutMs: number;
  readonly #heartbeatIntervalMs: number;
  readonly #pongTimeoutMs: number;
  readonly #subscribers = new Set<(snapshot: OnlineMatchCoordinatorSnapshot) => void>();
  readonly #receipts = new Map<string, CachedCommandReceipt>();
  readonly #pendingAcks = new Map<string, AckExpectation>();
  readonly #processedResignProposals = new Set<string>();
  readonly #authoritativeOutbox: PreparedMessage[] = [];

  #chain: Promise<void> = Promise.resolve();
  #generation = 1;
  #nextLocalSeq = 1;
  #nextRemoteSeq = 1;
  #readySentKey: string | null = null;
  #remoteHello: RemoteHelloState | null = null;
  #activeSnapshotRequest: ActiveSnapshotRequest | null = null;
  #fingerprintCache: GameFingerprint | null = null;
  #localResign: LocalResignProposal | null = null;
  #activeRematch: ActiveRematchProposal | null = null;
  #heartbeatTimer: unknown = null;
  #outstandingPing: OutstandingPing | null = null;
  #transportAvailable = true;
  #visible = true;
  #resumePhase: OnlineMatchCoordinatorPhase | null = null;
  #snapshot: OnlineMatchCoordinatorSnapshot;

  constructor(options: OnlineMatchCoordinatorOptions) {
    this.#options = { ...options };
    this.#ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.#pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.#snapshot = Object.freeze({
      phase: "idle",
      localReady: false,
      remoteReady: false,
      pending: null,
      control: Object.freeze({
        transportAvailable: true,
        visible: true,
        outstandingPingNonce: null,
      }),
      rematch: Object.freeze({
        supported: false,
        status: "idle",
        proposal: null,
        agreedProposal: null,
      }),
      issue: null,
      error: null,
      revision: options.getGame().revision,
      hash: null,
    });
  }

  getSnapshot(): OnlineMatchCoordinatorSnapshot {
    return this.#snapshot;
  }

  subscribe(listener: (snapshot: OnlineMatchCoordinatorSnapshot) => void): () => void {
    this.#subscribers.add(listener);
    return () => this.#subscribers.delete(listener);
  }

  whenIdle(): Promise<void> {
    return this.#chain;
  }

  start(): Promise<OnlineCoordinatorActionResult> {
    return this.#runGuardedAction("send-failed", async (generation) => {
      if (this.#snapshot.phase !== "idle") return actionFailure("already-started");
      this.#publish({ phase: "handshaking", error: null });
      const current = await this.#fingerprint();
      if (!this.#isCurrent(generation)) return actionFailure("disposed");
      this.#publishFingerprint(current);
      return this.#sendHello(current, generation) ? { ok: true } : actionFailure("send-failed");
    });
  }

  handleFrame(frame: OnlineWireFrame): Promise<void> {
    return this.#enqueueVoid(async (generation) => {
      const decoded = decodeOnlineMessageV1(frame);
      if (!decoded.ok) {
        const code: OnlineErrorCodeV1 =
          decoded.error.code === "version"
            ? "unsupported-version"
            : decoded.error.code === "size"
              ? "message-too-large"
              : "invalid-message";
        return this.#fail(code, 0, generation);
      }
      const message = decoded.value;
      if (!this.#hasRemoteIdentity(message)) {
        return this.#fail("identity-mismatch", message.seq, generation);
      }
      if (message.seq < this.#nextRemoteSeq) {
        if (message.type === "command") {
          if (this.#receipts.has(message.commandId)) {
            this.#replayReceipt(
              message.commandId,
              message.seq,
              commandSignature(message),
              generation,
              false,
            );
          } else {
            this.#repair("protocol-violation", message.seq, generation);
          }
        } else if (message.type === "resign" && message.action === "commit") {
          this.#replayReceipt(
            message.commandId,
            message.seq,
            resignSignature(message),
            generation,
            true,
          );
        }
        return;
      }
      if (message.seq > this.#nextRemoteSeq) {
        return this.#repair("sequence-gap", message.seq, generation);
      }
      this.#nextRemoteSeq += 1;

      switch (message.type) {
        case "hello":
          return this.#handleHello(message, generation);
        case "ready":
          return this.#handleReady(message, generation);
        case "command":
          return this.#handleRemoteCommand(message, generation);
        case "ack":
          return this.#handleAck(message, generation);
        case "snapshot-request":
          return this.#handleSnapshotRequest(message, generation);
        case "snapshot":
          return this.#handleSnapshot(message, generation);
        case "ping":
          return this.#handlePing(message, generation);
        case "pong":
          return this.#handlePong(message, generation);
        case "error":
          return this.#handleRemoteError(message);
        case "resign":
          return message.action === "request"
            ? this.#handleResignRequest(message, generation)
            : this.#handleResignCommit(message, generation);
        case "rematch":
          return this.#handleRematch(message, generation);
      }
    });
  }

  setLocalReady(): Promise<OnlineCoordinatorActionResult> {
    return this.#runGuardedAction("send-failed", async (generation) => {
      if (this.#snapshot.phase !== "awaiting-ready" && this.#snapshot.phase !== "playable") {
        return actionFailure("invalid-phase");
      }
      this.#publish({ localReady: true });
      const current = await this.#fingerprint();
      if (!this.#isCurrent(generation)) return actionFailure("disposed");
      if (!this.#readyMatches(current)) {
        this.#repair("position-mismatch", 0, generation);
        return actionFailure("state-mismatch");
      }
      if (!this.#sendReady(current, generation)) return actionFailure("send-failed");
      this.#publishPlayableIfReady(current.game);
      return { ok: true };
    });
  }

  submitLocalMove(command: MoveCommand): Promise<OnlineCoordinatorActionResult> {
    return this.#runGuardedAction("commit-failed", async (generation) => {
      if (this.#snapshot.phase !== "playable" || this.#hasPendingWork() || !this.#canInteract()) {
        return actionFailure("invalid-phase");
      }
      const { identity } = this.#options;
      const before = await this.#fingerprint();
      if (!this.#isCurrent(generation)) return actionFailure("disposed");
      if (before.game.status.kind !== "playing" || before.game.sideToMove !== identity.localSide) {
        return actionFailure("not-local-turn");
      }
      if (!this.#snapshotMatches(before)) {
        this.#repair("position-mismatch", 0, generation);
        return actionFailure("state-mismatch");
      }

      const commandId = this.#options.createId();
      const committed = await this.#commitAndVerify(
        before,
        command,
        {
          origin: "local",
          actorSide: identity.localSide,
          commandId,
          senderPeerId: identity.localPeerId,
          messageSeq: null,
        },
        generation,
        { lockOnPreviewError: false, publishOnMismatch: true },
      );
      if (!committed.ok) return actionFailure(committed.reason);

      const prepared = this.#prepareMessage({
        type: "command",
        commandId,
        actorSide: identity.localSide,
        expectedRevision: before.revision,
        beforeHash: before.hash,
        command: { type: "move", from: command.from, to: command.to },
        afterRevision: committed.actual.revision,
        afterHash: committed.actual.hash,
      });
      if (!prepared) {
        this.#fail("internal-error", 0, generation);
        return actionFailure("send-failed");
      }
      this.#addAckExpectation(
        {
          kind: "move",
          messageId: commandId,
          messageSeq: prepared.message.seq,
          expectedRevision: before.revision,
          afterRevision: committed.actual.revision,
          afterHash: committed.actual.hash,
          proposalId: null,
          resigningSide: null,
          timer: null,
          timedOut: false,
        },
        generation,
      );
      return this.#transmitAuthoritative(prepared, generation)
        ? { ok: true }
        : actionFailure("send-failed");
    });
  }

  submitLocalResign(): Promise<OnlineCoordinatorActionResult> {
    return this.#enqueueAction(async (generation) => {
      if (
        !this.#canInteract() ||
        (this.#snapshot.phase !== "playable" && this.#snapshot.phase !== "awaiting-ack") ||
        this.#localResign !== null
      ) {
        return actionFailure("invalid-phase");
      }
      const current = await this.#fingerprint();
      if (!this.#isCurrent(generation)) return actionFailure("disposed");
      if (current.game.status.kind !== "playing" || !this.#snapshotMatches(current)) {
        return actionFailure("invalid-phase");
      }
      const { localSide } = this.#options.identity;
      const proposalId = this.#options.createId();
      const prepared = this.#prepareMessage({
        type: "resign",
        action: "request",
        proposalId,
        resigningSide: localSide,
        knownRevision: current.revision,
        knownHash: current.hash,
      });
      if (!prepared || !this.#transmit(prepared, generation)) return actionFailure("send-failed");
      const proposal: LocalResignProposal = {
        proposalId,
        messageSeq: prepared.message.seq,
        resigningSide: localSide,
        knownRevision: current.revision,
        knownHash: current.hash,
        timer: null,
        timedOut: false,
      };
      this.#localResign = proposal;
      this.#armAckTimer(proposal, generation, () => this.#localResign === proposal, proposalId);
      this.#publishPending();
      return { ok: true };
    });
  }

  requestRematch(): Promise<OnlineCoordinatorActionResult> {
    return this.#enqueueAction(async (generation) => {
      if (!this.#canUseRematch() || !this.#canInteract()) return actionFailure("unsupported");
      if (
        this.#activeRematch &&
        !(this.#options.identity.signalingRole === "host" && this.#activeRematch.owner === "remote")
      ) {
        return actionFailure("invalid-phase");
      }
      const current = await this.#fingerprint();
      if (!this.#isCurrent(generation)) return actionFailure("disposed");
      const proposal = this.#buildRematchProposal(
        {
          proposalId: this.#options.createId(),
          nextMatchId: this.#options.createId(),
          nextRematchIndex: (this.#options.identity.rematchIndex ?? 0) + 1,
          hostSide: oppositeSide(this.#currentHostSide()),
          terminalRevision: current.revision,
          terminalHash: current.hash,
        },
        "local",
      );
      if (!this.#sendRematch("request", proposal, generation)) return actionFailure("send-failed");
      this.#activeRematch = proposal;
      this.#publishRematch("requested", proposal, null);
      return { ok: true };
    });
  }

  acceptRematch(): Promise<OnlineCoordinatorActionResult> {
    return this.#respondToRematch("accept", "remote", "agreed", false);
  }

  declineRematch(): Promise<OnlineCoordinatorActionResult> {
    return this.#respondToRematch("decline", "remote", "declined", true);
  }

  cancelRematch(): Promise<OnlineCoordinatorActionResult> {
    return this.#respondToRematch("cancel", "local", "cancelled", true);
  }

  setTransportAvailable(available: boolean): Promise<void> {
    return this.#setLifecycleFlag("transport-unavailable", available);
  }

  setVisible(visible: boolean): Promise<void> {
    return this.#setLifecycleFlag("hidden", visible);
  }

  dispose(): void {
    if (this.#snapshot.phase === "disposed") return;
    this.#generation += 1;
    this.#clearAllTimers();
    this.#activeSnapshotRequest = null;
    this.#fingerprintCache = null;
    this.#receipts.clear();
    this.#pendingAcks.clear();
    this.#authoritativeOutbox.length = 0;
    this.#localResign = null;
    this.#activeRematch = null;
    this.#publish({ phase: "disposed", pending: null, issue: null, error: null });
    this.#subscribers.clear();
  }

  #setLifecycleFlag(kind: "transport-unavailable" | "hidden", active: boolean): Promise<void> {
    const current = kind === "hidden" ? this.#visible : this.#transportAvailable;
    if (this.#snapshot.phase === "disposed" || current === active) return this.#chain;
    if (kind === "hidden") this.#visible = active;
    else this.#transportAvailable = active;
    this.#publishControl();
    if (this.#hasStickyPhase()) return this.#chain;
    if (!active) this.#pauseForLifecycle(kind);
    return active ? this.#resumeAfterLifecycle() : this.#chain;
  }

  #runGuardedAction(
    fallbackReason: OnlineCoordinatorActionFailureReason,
    work: (generation: number) => Promise<OnlineCoordinatorActionResult>,
  ): Promise<OnlineCoordinatorActionResult> {
    return this.#enqueueAction(async (generation) => {
      try {
        return await work(generation);
      } catch {
        if (!this.#isCurrent(generation)) return actionFailure("disposed");
        this.#fail("internal-error", 0, generation);
        return actionFailure(fallbackReason);
      }
    });
  }

  #enqueue<T>(run: (generation: number) => Promise<T>): Promise<T> {
    const generation = this.#generation;
    const pending = this.#chain.then(() => run(generation));
    this.#chain = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  #enqueueAction(
    work: (generation: number) => Promise<OnlineCoordinatorActionResult>,
  ): Promise<OnlineCoordinatorActionResult> {
    return this.#enqueue((g) =>
      this.#isCurrent(g) ? work(g) : Promise.resolve(actionFailure("disposed")),
    );
  }

  #enqueueVoid(work: (generation: number) => Promise<void>): Promise<void> {
    return this.#enqueue(async (g) => {
      if (!this.#isCurrent(g)) return;
      try {
        await work(g);
      } catch {
        if (this.#isCurrent(g)) this.#fail("internal-error", 0, g);
      }
    });
  }

  #isCurrent(generation: number): boolean {
    return generation === this.#generation && this.#snapshot.phase !== "disposed";
  }

  #canInteract(): boolean {
    return this.#transportAvailable && this.#visible;
  }

  #isHiddenLifecyclePause(): boolean {
    return this.#snapshot.phase === "stalled" && this.#snapshot.issue?.kind === "hidden";
  }

  #hasStickyPhase(): boolean {
    const { phase } = this.#snapshot;
    return phase === "failed" || phase === "repair-required" || phase === "disposed";
  }

  #hasPendingWork(): boolean {
    return this.#pendingAcks.size > 0 || this.#localResign !== null;
  }

  #clearTimer(handle: unknown): null {
    if (handle != null) this.#options.timers.clearTimeout(handle);
    return null;
  }

  async #fingerprint(game = this.#options.getGame()): Promise<GameFingerprint> {
    if (this.#fingerprintCache?.game === game) return this.#fingerprintCache;
    const serialized = serializeGame(game);
    const hash = await this.#options.digest(serialized);
    const fingerprint = { game, serialized, revision: game.revision, hash };
    this.#fingerprintCache = fingerprint;
    return fingerprint;
  }

  async #fingerprintAtRevision(game: GameState, revision: number): Promise<GameFingerprint | null> {
    if (revision === game.revision) return this.#fingerprint(game);
    if (revision > game.revision || revision > game.commandLog.length) return null;
    let replayed = createInitialGame();
    for (const replay of game.commandLog.slice(0, revision) as ReadonlyArray<ReplayCommand>) {
      const result = dispatch(replayed, { ...replay, expectedRevision: replayed.revision });
      if (result.error) return null;
      replayed = result.state;
    }
    return this.#fingerprint(replayed);
  }

  #publish(patch: Partial<OnlineMatchCoordinatorSnapshot>): void {
    const changed = (Object.keys(patch) as Array<keyof OnlineMatchCoordinatorSnapshot>).some(
      (key) => !Object.is(this.#snapshot[key], patch[key]),
    );
    if (!changed) return;
    this.#snapshot = Object.freeze({ ...this.#snapshot, ...patch });
    for (const listener of [...this.#subscribers]) {
      try {
        listener(this.#snapshot);
      } catch {
        continue;
      }
    }
  }

  #publishFingerprint(current: GameFingerprint): void {
    this.#publish({ revision: current.revision, hash: current.hash });
  }

  #publishControl(): void {
    this.#publish({
      control: Object.freeze({
        transportAvailable: this.#transportAvailable,
        visible: this.#visible,
        outstandingPingNonce: this.#outstandingPing?.nonce ?? null,
      }),
    });
  }

  #activePhaseForGame(game: GameState): OnlineMatchCoordinatorPhase {
    if (!this.#canInteract()) return "stalled";
    if (this.#hasPendingWork()) return "awaiting-ack";
    return game.status.kind === "ended" ? "terminal" : "playable";
  }

  #publishPending(): void {
    let pending: OnlinePendingOperation | null = null;
    if (this.#localResign) {
      pending = Object.freeze({
        kind: "resign",
        stage: "request",
        proposalId: this.#localResign.proposalId,
        commandId: null,
        messageSeq: this.#localResign.messageSeq,
        resigningSide: this.#localResign.resigningSide,
        expectedRevision: this.#localResign.knownRevision,
        afterRevision: null,
        afterHash: null,
      });
    } else {
      const expectation = this.#pendingAcks.values().next().value;
      if (expectation?.kind === "move") {
        pending = Object.freeze({
          kind: "move",
          commandId: expectation.messageId,
          messageSeq: expectation.messageSeq,
          expectedRevision: expectation.expectedRevision,
          afterRevision: expectation.afterRevision,
          afterHash: expectation.afterHash,
        });
      } else if (expectation) {
        pending = Object.freeze({
          kind: "resign",
          stage: "commit",
          proposalId: expectation.proposalId!,
          commandId: expectation.messageId,
          messageSeq: expectation.messageSeq,
          resigningSide: expectation.resigningSide!,
          expectedRevision: expectation.expectedRevision,
          afterRevision: expectation.afterRevision,
          afterHash: expectation.afterHash,
        });
      }
    }
    const preserveLivenessPhase =
      (this.#snapshot.phase === "stalled" && this.#snapshot.issue !== null) ||
      (this.#snapshot.phase === "revalidating" && this.#outstandingPing !== null);
    const phase = preserveLivenessPhase
      ? this.#snapshot.phase
      : pending
        ? "awaiting-ack"
        : this.#activePhaseForGame(this.#options.getGame());
    this.#publish({ pending, phase, error: null });
    this.#refreshHeartbeat();
  }

  #snapshotMatches(current: GameFingerprint): boolean {
    return this.#snapshot.revision === current.revision && this.#snapshot.hash === current.hash;
  }

  #readyMatches(current: GameFingerprint): boolean {
    return (
      this.#remoteHello !== null &&
      this.#remoteHello.revision === current.revision &&
      this.#remoteHello.hash === current.hash
    );
  }

  #prepareMessage(payload: OutgoingPayload): PreparedMessage | null {
    const { identity } = this.#options;
    const message = {
      ...payload,
      v: ONLINE_PROTOCOL_VERSION,
      pairingId: identity.pairingId,
      sessionId: identity.sessionId,
      matchId: identity.matchId,
      senderPeerId: identity.localPeerId,
      seq: this.#nextLocalSeq,
    } as OnlineMessageV1;
    const encoded = encodeOnlineMessageV1(message);
    return encoded.ok ? { message, frame: encoded.value } : null;
  }

  #sendRawFrame(frame: string, relatedSeq: number, generation: number): boolean {
    try {
      if (this.#options.send(frame).ok) return true;
    } catch {
      // Handled uniformly below.
    }
    this.#fail("internal-error", relatedSeq, generation, false);
    return false;
  }

  #transmit(prepared: PreparedMessage, generation: number): boolean {
    if (!this.#isCurrent(generation) || !this.#transportAvailable) return false;
    if (!this.#sendRawFrame(prepared.frame, prepared.message.seq, generation)) return false;
    this.#nextLocalSeq += 1;
    return true;
  }

  #transmitAuthoritative(prepared: PreparedMessage, generation: number): boolean {
    if (!this.#isCurrent(generation)) return false;
    if (!this.#transportAvailable) {
      this.#authoritativeOutbox.push(prepared);
      this.#nextLocalSeq += 1;
      return true;
    }
    return this.#transmit(prepared, generation);
  }

  #flushAuthoritativeOutbox(generation: number): boolean {
    if (!this.#isCurrent(generation) || !this.#transportAvailable) return false;
    while (this.#authoritativeOutbox.length > 0) {
      const prepared = this.#authoritativeOutbox[0]!;
      if (!this.#sendRawFrame(prepared.frame, prepared.message.seq, generation)) return false;
      this.#authoritativeOutbox.shift();
    }
    return true;
  }

  #sendPayload(payload: OutgoingPayload, generation: number): PreparedMessage | null {
    const prepared = this.#prepareMessage(payload);
    if (!prepared) {
      this.#fail("internal-error", 0, generation);
      return null;
    }
    return this.#transmit(prepared, generation) ? prepared : null;
  }

  #sendHello(current: GameFingerprint, generation: number): boolean {
    const { identity } = this.#options;
    return (
      this.#sendPayload(
        {
          type: "hello",
          intent: identity.intent,
          signalingRole: identity.signalingRole,
          side: identity.localSide,
          gameSchemaVersion: XIANGQI_SCHEMA_VERSION,
          ruleset: POPULAR_RULESET_ID,
          revision: current.revision,
          positionHash: current.hash,
          features: ["rematch-v1", "snapshot-v1"],
        },
        generation,
      ) !== null
    );
  }

  #sendReady(current: GameFingerprint, generation: number): boolean {
    const key = `${current.revision}:${current.hash}`;
    if (this.#readySentKey === key) return true;
    if (
      !this.#sendPayload(
        { type: "ready", revision: current.revision, positionHash: current.hash },
        generation,
      )
    ) {
      return false;
    }
    this.#readySentKey = key;
    return true;
  }

  #trySendError(
    code: OnlineErrorCodeV1,
    fatal: boolean,
    relatedSeq: number,
    generation: number,
  ): void {
    if (!this.#isCurrent(generation) || !this.#transportAvailable) return;
    const prepared = this.#prepareMessage({ type: "error", code, fatal, relatedSeq });
    if (!prepared) return;
    try {
      if (this.#options.send(prepared.frame).ok) this.#nextLocalSeq += 1;
    } catch {
      return;
    }
  }

  #lock(
    phase: "repair-required" | "failed",
    code: OnlineErrorCodeV1,
    relatedSeq: number,
    generation: number,
    emit = true,
  ): void {
    if (!this.#isCurrent(generation)) return;
    this.#activeSnapshotRequest = null;
    this.#clearAllTimers();
    this.#pendingAcks.clear();
    this.#authoritativeOutbox.length = 0;
    this.#localResign = null;
    this.#publish({
      phase,
      pending: null,
      issue: null,
      error: Object.freeze({ code, fatal: true, relatedSeq }),
    });
    if (emit) this.#trySendError(code, true, relatedSeq, generation);
  }

  #repair(code: OnlineErrorCodeV1, seq: number, gen: number): void {
    this.#lock("repair-required", code, seq, gen);
  }

  #fail(code: OnlineErrorCodeV1, seq: number, gen: number, emit = true): void {
    this.#lock("failed", code, seq, gen, emit);
  }

  #rejectWithoutMutation(code: OnlineErrorCodeV1, relatedSeq: number, generation: number): void {
    this.#publish({ error: Object.freeze({ code, fatal: false, relatedSeq }) });
    this.#trySendError(code, false, relatedSeq, generation);
  }

  #hasRemoteIdentity(message: OnlineMessageV1): boolean {
    const { identity } = this.#options;
    return (
      message.pairingId === identity.pairingId &&
      message.sessionId === identity.sessionId &&
      message.matchId === identity.matchId &&
      message.senderPeerId === identity.remotePeerId &&
      message.senderPeerId !== identity.localPeerId
    );
  }

  async #commitAndVerify(
    before: GameFingerprint,
    command: GameCommand,
    context: OnlineCommitContext,
    generation: number,
    options: {
      expectedAfter?: { revision: number; hash: string };
      lockOnPreviewError: boolean;
      publishOnMismatch: boolean;
    },
  ): Promise<
    | { ok: true; actual: GameFingerprint }
    | { ok: false; reason: OnlineCoordinatorActionFailureReason }
  > {
    const relatedSeq = context.messageSeq ?? 0;
    const preview = dispatch(before.game, command);
    if (preview.error) {
      if (options.lockOnPreviewError) this.#repair("invalid-command", relatedSeq, generation);
      return { ok: false, reason: "invalid-command" };
    }
    const expected = await this.#fingerprint(preview.state);
    if (!this.#isCurrent(generation)) return { ok: false, reason: "disposed" };
    if (
      options.expectedAfter &&
      (options.expectedAfter.revision !== expected.revision ||
        options.expectedAfter.hash !== expected.hash)
    ) {
      this.#repair("position-mismatch", relatedSeq, generation);
      return { ok: false, reason: "state-mismatch" };
    }
    const receipt = await this.#options.commitCommand(command, context);
    if (!this.#isCurrent(generation)) return { ok: false, reason: "disposed" };
    if (receipt.status !== "committed") {
      this.#fail("internal-error", relatedSeq, generation);
      return { ok: false, reason: "commit-failed" };
    }
    const actual = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return { ok: false, reason: "disposed" };
    const targetRev = options.expectedAfter?.revision ?? expected.revision;
    const targetHash = options.expectedAfter?.hash ?? expected.hash;
    if (actual.revision !== targetRev || actual.hash !== targetHash) {
      if (options.publishOnMismatch) this.#publishFingerprint(actual);
      this.#repair("position-mismatch", relatedSeq, generation);
      return { ok: false, reason: "state-mismatch" };
    }
    this.#publishFingerprint(actual);
    return { ok: true, actual };
  }

  async #handleHello(message: HelloMessageV1, generation: number): Promise<void> {
    const { identity } = this.#options;
    if (
      message.signalingRole !== oppositeRole(identity.signalingRole) ||
      message.side !== oppositeSide(identity.localSide) ||
      message.intent !== identity.intent ||
      message.gameSchemaVersion !== XIANGQI_SCHEMA_VERSION ||
      message.ruleset !== POPULAR_RULESET_ID
    ) {
      return this.#fail("identity-mismatch", message.seq, generation);
    }

    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    this.#publishFingerprint(current);
    const snapshotSupported = message.features.includes("snapshot-v1");
    const rematchSupported = message.features.includes("rematch-v1");
    this.#remoteHello = {
      revision: message.revision,
      hash: message.positionHash,
      snapshotSupported,
      rematchSupported,
    };
    this.#readySentKey = null;
    this.#publish({
      remoteReady: false,
      error: null,
      rematch: Object.freeze({ ...this.#snapshot.rematch, supported: rematchSupported }),
    });

    if (message.revision === current.revision) {
      if (message.positionHash !== current.hash) {
        return this.#repair("position-mismatch", message.seq, generation);
      }
      this.#activeSnapshotRequest = null;
      this.#publish({ phase: "awaiting-ready" });
      if (this.#snapshot.localReady && !this.#sendReady(current, generation)) return;
      this.#publishPlayableIfReady(current.game);
      return;
    }

    if (!snapshotSupported) return this.#repair("recovery-conflict", message.seq, generation);

    this.#publish({ phase: "syncing" });
    if (message.revision < current.revision) {
      this.#activeSnapshotRequest = null;
      return;
    }

    const requestId = this.#options.createId();
    this.#activeSnapshotRequest = {
      requestId,
      remoteRevision: message.revision,
      remoteHash: message.positionHash,
    };
    this.#sendPayload(
      {
        type: "snapshot-request",
        requestId,
        reason: "snapshot-required",
        knownRevision: current.revision,
        knownHash: current.hash,
      },
      generation,
    );
  }

  async #handleReady(
    message: Extract<OnlineMessageV1, { type: "ready" }>,
    generation: number,
  ): Promise<void> {
    if (this.#snapshot.phase !== "awaiting-ready" && this.#snapshot.phase !== "playable") {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (
      !this.#readyMatches(current) ||
      message.revision !== current.revision ||
      message.positionHash !== current.hash
    ) {
      return this.#repair("position-mismatch", message.seq, generation);
    }
    this.#publish({
      remoteReady: true,
      revision: current.revision,
      hash: current.hash,
      error: null,
    });
    this.#publishPlayableIfReady(current.game);
  }

  #publishPlayableIfReady(game: GameState): void {
    if (!this.#snapshot.localReady || !this.#snapshot.remoteReady) return;
    this.#publish({ phase: this.#activePhaseForGame(game) });
    this.#refreshHeartbeat();
  }

  async #handleRemoteCommand(message: CommandMessageV1, generation: number): Promise<void> {
    if (this.#receipts.has(message.commandId)) {
      return this.#replayReceipt(
        message.commandId,
        message.seq,
        commandSignature(message),
        generation,
        false,
      );
    }
    if (
      (this.#snapshot.phase !== "playable" &&
        !this.#isHiddenLifecyclePause() &&
        this.#localResign === null) ||
      this.#snapshot.phase === "revalidating" ||
      !this.#transportAvailable
    ) {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const remoteSide = oppositeSide(this.#options.identity.localSide);
    const before = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (message.actorSide !== remoteSide || before.game.sideToMove !== remoteSide) {
      return this.#repair("invalid-command", message.seq, generation);
    }
    if (message.expectedRevision !== before.revision || message.beforeHash !== before.hash) {
      return this.#repair(
        message.expectedRevision !== before.revision ? "stale-revision" : "position-mismatch",
        message.seq,
        generation,
      );
    }

    const committed = await this.#commitAndVerify(
      before,
      {
        type: "move",
        expectedRevision: message.expectedRevision,
        from: message.command.from,
        to: message.command.to,
      },
      {
        origin: "remote",
        actorSide: message.actorSide,
        commandId: message.commandId,
        senderPeerId: message.senderPeerId,
        messageSeq: message.seq,
      },
      generation,
      {
        expectedAfter: { revision: message.afterRevision, hash: message.afterHash },
        lockOnPreviewError: true,
        publishOnMismatch: true,
      },
    );
    if (!committed.ok) return;
    this.#sendAckAndCache(
      message.commandId,
      message.seq,
      committed.actual,
      commandSignature(message),
      generation,
    );
  }

  #sendAckAndCache(
    commandId: string,
    ackedSeq: number,
    actual: GameFingerprint,
    signature: string,
    generation: number,
  ): void {
    const ack = this.#prepareMessage({
      type: "ack",
      ackedMessageId: commandId,
      ackedSeq,
      status: "applied",
      revision: actual.revision,
      positionHash: actual.hash,
    });
    if (!ack) return this.#fail("internal-error", ackedSeq, generation);
    this.#receipts.set(commandId, { signature, ackFrame: ack.frame });
    if (this.#receipts.size > MAX_CACHED_RECEIPTS) {
      const oldest = this.#receipts.keys().next().value;
      if (oldest) this.#receipts.delete(oldest);
    }
    if (this.#transmitAuthoritative(ack, generation)) this.#publishPending();
  }

  #replayReceipt(
    commandId: string,
    seq: number,
    signature: string,
    generation: number,
    requireCanSend: boolean,
  ): void {
    const cached = this.#receipts.get(commandId);
    if (!cached) return;
    if (cached.signature !== signature) return this.#repair("protocol-violation", seq, generation);
    if (requireCanSend && !this.#transportAvailable) return;
    this.#sendRawFrame(cached.ackFrame, seq, generation);
  }

  #clearTimeoutIssue(kind: "ack-timeout" | "pong-timeout", relatedId: string): void {
    if (this.#snapshot.issue?.kind === kind && this.#snapshot.issue.relatedId === relatedId) {
      this.#publish({ issue: null });
    }
  }

  async #handleAck(
    message: Extract<OnlineMessageV1, { type: "ack" }>,
    generation: number,
  ): Promise<void> {
    const pending = this.#pendingAcks.get(message.ackedMessageId);
    if (
      !pending ||
      message.ackedSeq !== pending.messageSeq ||
      message.revision !== pending.afterRevision ||
      message.positionHash !== pending.afterHash
    ) {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (current.revision !== pending.afterRevision || current.hash !== pending.afterHash) {
      this.#publishFingerprint(current);
      return this.#repair("position-mismatch", message.seq, generation);
    }
    this.#clearTimer(pending.timer);
    this.#pendingAcks.delete(pending.messageId);
    this.#clearTimeoutIssue("ack-timeout", pending.messageId);
    this.#publishFingerprint(current);
    this.#publishPending();
  }

  async #handleResignRequest(message: ResignRequestMessageV1, generation: number): Promise<void> {
    const { identity } = this.#options;
    if (message.resigningSide !== oppositeSide(identity.localSide)) {
      return this.#repair("invalid-command", message.seq, generation);
    }
    if (this.#processedResignProposals.has(message.proposalId)) return;
    if (
      !this.#transportAvailable ||
      (this.#snapshot.phase !== "playable" &&
        this.#snapshot.phase !== "awaiting-ack" &&
        !this.#isHiddenLifecyclePause())
    ) {
      return this.#rejectWithoutMutation("protocol-violation", message.seq, generation);
    }
    if (this.#localResign) {
      if (identity.signalingRole === "host") return;
      this.#clearLocalResign();
    }
    const before = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (before.game.status.kind !== "playing" || message.knownRevision > before.revision) {
      return this.#rejectWithoutMutation("stale-revision", message.seq, generation);
    }
    const known = await this.#fingerprintAtRevision(before.game, message.knownRevision);
    if (!this.#isCurrent(generation)) return;
    if (!known || known.hash !== message.knownHash) {
      return this.#repair("position-mismatch", message.seq, generation);
    }

    const commandId = this.#options.createId();
    const committed = await this.#commitAndVerify(
      before,
      { type: "resign", side: message.resigningSide, expectedRevision: before.revision },
      {
        origin: "remote",
        actorSide: message.resigningSide,
        commandId,
        senderPeerId: message.senderPeerId,
        messageSeq: message.seq,
      },
      generation,
      { lockOnPreviewError: true, publishOnMismatch: false },
    );
    if (!committed.ok) return;

    const prepared = this.#prepareMessage({
      type: "resign",
      action: "commit",
      proposalId: message.proposalId,
      commandId,
      resigningSide: message.resigningSide,
      expectedRevision: before.revision,
      beforeHash: before.hash,
      afterRevision: committed.actual.revision,
      afterHash: committed.actual.hash,
    });
    if (!prepared) return this.#fail("internal-error", message.seq, generation);
    this.#processedResignProposals.add(message.proposalId);
    this.#addAckExpectation(
      {
        kind: "resign-commit",
        messageId: commandId,
        messageSeq: prepared.message.seq,
        expectedRevision: before.revision,
        afterRevision: committed.actual.revision,
        afterHash: committed.actual.hash,
        proposalId: message.proposalId,
        resigningSide: message.resigningSide,
        timer: null,
        timedOut: false,
      },
      generation,
    );
    this.#transmitAuthoritative(prepared, generation);
  }

  async #handleResignCommit(message: ResignCommitMessageV1, generation: number): Promise<void> {
    if (this.#receipts.has(message.commandId)) {
      return this.#replayReceipt(
        message.commandId,
        message.seq,
        resignSignature(message),
        generation,
        true,
      );
    }
    const proposal = this.#localResign;
    if (
      !proposal ||
      proposal.proposalId !== message.proposalId ||
      message.resigningSide !== this.#options.identity.localSide
    ) {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const before = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (
      before.game.status.kind !== "playing" ||
      message.expectedRevision !== before.revision ||
      message.beforeHash !== before.hash
    ) {
      return this.#repair(
        message.expectedRevision !== before.revision ? "stale-revision" : "position-mismatch",
        message.seq,
        generation,
      );
    }

    const committed = await this.#commitAndVerify(
      before,
      { type: "resign", side: message.resigningSide, expectedRevision: message.expectedRevision },
      {
        origin: "remote",
        actorSide: message.resigningSide,
        commandId: message.commandId,
        senderPeerId: message.senderPeerId,
        messageSeq: message.seq,
      },
      generation,
      {
        expectedAfter: { revision: message.afterRevision, hash: message.afterHash },
        lockOnPreviewError: true,
        publishOnMismatch: false,
      },
    );
    if (!committed.ok) return;

    this.#clearLocalResign();
    this.#clearTimeoutIssue("ack-timeout", message.proposalId);
    this.#processedResignProposals.add(message.proposalId);
    this.#sendAckAndCache(
      message.commandId,
      message.seq,
      committed.actual,
      resignSignature(message),
      generation,
    );
  }

  async #handleSnapshotRequest(
    message: SnapshotRequestMessageV1,
    generation: number,
  ): Promise<void> {
    if (
      this.#snapshot.phase !== "syncing" ||
      this.#activeSnapshotRequest !== null ||
      this.#remoteHello === null ||
      message.knownRevision !== this.#remoteHello.revision ||
      message.knownHash !== this.#remoteHello.hash
    ) {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (current.revision <= message.knownRevision) {
      return this.#repair("recovery-conflict", message.seq, generation);
    }
    this.#publishFingerprint(current);
    const sent = this.#sendPayload(
      {
        type: "snapshot",
        requestId: message.requestId,
        revision: current.revision,
        positionHash: current.hash,
        serializedGame: current.serialized,
      },
      generation,
    );
    if (sent) this.#publish({ phase: "handshaking" });
  }

  async #handleSnapshot(message: SnapshotMessageV1, generation: number): Promise<void> {
    const request = this.#activeSnapshotRequest;
    if (
      this.#snapshot.phase !== "syncing" ||
      request === null ||
      message.requestId !== request.requestId ||
      message.revision !== request.remoteRevision ||
      message.positionHash !== request.remoteHash
    ) {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const validated = await validateSnapshotForFastForwardV1(
      this.#options.getGame(),
      message,
      this.#options.digest,
    );
    if (!this.#isCurrent(generation)) return;
    if (!validated.ok || validated.status !== "fast-forward") {
      return this.#repair("recovery-conflict", message.seq, generation);
    }
    const installed = await this.#options.installRecoveredGame(validated.game);
    if (!this.#isCurrent(generation)) return;
    if (!installed) return this.#fail("internal-error", message.seq, generation);
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    if (current.revision !== message.revision || current.hash !== message.positionHash) {
      this.#publishFingerprint(current);
      return this.#repair("position-mismatch", message.seq, generation);
    }

    this.#activeSnapshotRequest = null;
    this.#readySentKey = null;
    this.#publish({
      phase: "handshaking",
      remoteReady: false,
      revision: current.revision,
      hash: current.hash,
      error: null,
    });
    if (!this.#sendHello(current, generation)) return;
    this.#publish({ phase: "awaiting-ready" });
    if (this.#snapshot.localReady) this.#sendReady(current, generation);
  }

  async #handlePing(
    message: Extract<OnlineMessageV1, { type: "ping" }>,
    generation: number,
  ): Promise<void> {
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    this.#publishFingerprint(current);
    const advertised =
      message.purpose === "revalidation"
        ? current
        : await this.#fingerprintAtRevision(current.game, message.revision);
    if (!this.#isCurrent(generation)) return;
    if (
      !advertised ||
      message.revision !== advertised.revision ||
      message.positionHash !== advertised.hash
    ) {
      return this.#repair("position-mismatch", message.seq, generation);
    }
    if (!this.#transportAvailable) return;
    this.#sendPayload(
      {
        type: "pong",
        nonce: message.nonce,
        purpose: message.purpose,
        revision: advertised.revision,
        positionHash: advertised.hash,
      },
      generation,
    );
  }

  async #handlePong(
    message: Extract<OnlineMessageV1, { type: "pong" }>,
    generation: number,
  ): Promise<void> {
    const outstanding = this.#outstandingPing;
    if (
      !outstanding ||
      message.nonce !== outstanding.nonce ||
      message.purpose !== outstanding.purpose ||
      message.revision !== outstanding.revision ||
      message.positionHash !== outstanding.hash
    ) {
      return this.#repair("protocol-violation", message.seq, generation);
    }
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    this.#publishFingerprint(current);
    if (
      outstanding.purpose === "revalidation" &&
      (current.revision !== outstanding.revision || current.hash !== outstanding.hash)
    ) {
      return this.#repair("position-mismatch", message.seq, generation);
    }
    this.#clearTimer(outstanding.timer);
    this.#outstandingPing = null;
    this.#publishControl();
    if (this.#snapshot.issue?.kind === "pong-timeout" || this.#snapshot.phase === "revalidating") {
      this.#publish({ issue: null, error: null });
      this.#publishPending();
      this.#restartAckTimers(generation);
    }
    this.#refreshHeartbeat();
  }

  #armStallTimer(
    task: TimedTask,
    timeoutMs: number,
    generation: number,
    isActive: () => boolean,
    kind: "ack-timeout" | "pong-timeout",
    relatedId: string,
  ): void {
    task.timer = this.#options.timers.setTimeout(() => {
      void this.#enqueueVoid(async (currentGeneration) => {
        if (currentGeneration !== generation || !isActive()) return;
        task.timer = null;
        task.timedOut = true;
        this.#publish({ phase: "stalled", issue: Object.freeze({ kind, relatedId }) });
      });
    }, timeoutMs);
  }

  #armAckTimer(
    task: TimedTask,
    generation: number,
    isActive: () => boolean,
    relatedId: string,
  ): void {
    if (!this.#canInteract() || task.timer !== null) return;
    this.#armStallTimer(task, this.#ackTimeoutMs, generation, isActive, "ack-timeout", relatedId);
  }

  #addAckExpectation(expectation: AckExpectation, generation: number): void {
    this.#pendingAcks.set(expectation.messageId, expectation);
    this.#armAckTimer(
      expectation,
      generation,
      () => this.#pendingAcks.get(expectation.messageId) === expectation,
      expectation.messageId,
    );
    this.#publishPending();
  }

  #clearLocalResign(): void {
    this.#clearTimer(this.#localResign?.timer);
    this.#localResign = null;
  }

  #restartAckTimers(generation: number): void {
    if (!this.#canInteract()) return;
    for (const expectation of this.#pendingAcks.values()) {
      expectation.timedOut = false;
      this.#armAckTimer(
        expectation,
        generation,
        () => this.#pendingAcks.get(expectation.messageId) === expectation,
        expectation.messageId,
      );
    }
    const resign = this.#localResign;
    if (resign) {
      resign.timedOut = false;
      this.#armAckTimer(resign, generation, () => this.#localResign === resign, resign.proposalId);
    }
  }

  #refreshHeartbeat(): void {
    this.#heartbeatTimer = this.#clearTimer(this.#heartbeatTimer);
    if (
      !this.#canInteract() ||
      !this.#snapshot.localReady ||
      !this.#snapshot.remoteReady ||
      this.#outstandingPing ||
      this.#hasStickyPhase()
    ) {
      return;
    }
    const generation = this.#generation;
    this.#heartbeatTimer = this.#options.timers.setTimeout(() => {
      this.#heartbeatTimer = null;
      void this.#enqueueVoid(async (currentGeneration) => {
        if (currentGeneration === generation) await this.#sendHeartbeat(currentGeneration);
      });
    }, this.#heartbeatIntervalMs);
  }

  async #sendHeartbeat(generation: number): Promise<void> {
    if (!this.#canInteract() || this.#outstandingPing) return;
    const current = await this.#fingerprint();
    if (!this.#isCurrent(generation)) return;
    const nonce = this.#options.createId();
    const purpose: OnlineLivenessPurposeV1 =
      this.#snapshot.phase === "revalidating" ? "revalidation" : "heartbeat";
    if (
      !this.#sendPayload(
        { type: "ping", nonce, purpose, revision: current.revision, positionHash: current.hash },
        generation,
      )
    ) {
      return;
    }
    const outstanding: OutstandingPing = {
      nonce,
      purpose,
      revision: current.revision,
      hash: current.hash,
      timer: null,
      timedOut: false,
    };
    this.#outstandingPing = outstanding;
    this.#publishControl();
    this.#armStallTimer(
      outstanding,
      this.#pongTimeoutMs,
      generation,
      () => this.#outstandingPing === outstanding,
      "pong-timeout",
      nonce,
    );
  }

  #clearPendingTimers(): void {
    for (const expectation of this.#pendingAcks.values()) {
      expectation.timer = this.#clearTimer(expectation.timer);
    }
    if (this.#localResign) this.#localResign.timer = this.#clearTimer(this.#localResign.timer);
  }

  #pauseForLifecycle(kind: "transport-unavailable" | "hidden"): void {
    if (this.#hasStickyPhase()) return;
    if (this.#snapshot.phase !== "stalled" && this.#snapshot.phase !== "revalidating") {
      this.#resumePhase = this.#snapshot.phase;
    }
    this.#clearLivenessTimers(false);
    this.#clearPendingTimers();
    this.#publish({ phase: "stalled", issue: Object.freeze({ kind, relatedId: null }) });
  }

  #resumeAfterLifecycle(): Promise<void> {
    if (!this.#canInteract() || this.#hasStickyPhase()) return this.#chain;
    return this.#enqueueVoid(async (generation) => {
      if (this.#hasStickyPhase()) return;
      if (!this.#snapshot.localReady || !this.#snapshot.remoteReady) {
        this.#publish({ phase: this.#resumePhase ?? "handshaking", issue: null });
        this.#resumePhase = null;
        return;
      }
      if (!this.#flushAuthoritativeOutbox(generation)) return;
      this.#publish({ phase: "revalidating", issue: null });
      this.#clearTimer(this.#outstandingPing?.timer);
      this.#outstandingPing = null;
      this.#publishControl();
      await this.#sendHeartbeat(generation);
    });
  }

  #clearLivenessTimers(clearOutstanding: boolean): void {
    this.#heartbeatTimer = this.#clearTimer(this.#heartbeatTimer);
    if (this.#outstandingPing) {
      this.#outstandingPing.timer = this.#clearTimer(this.#outstandingPing.timer);
    }
    if (clearOutstanding) this.#outstandingPing = null;
    this.#publishControl();
  }

  #clearAllTimers(): void {
    this.#clearLivenessTimers(true);
    this.#clearPendingTimers();
  }

  async #handleRematch(message: RematchMessageV1, generation: number): Promise<void> {
    if (!this.#canUseRematch() || !this.#matchesExpectedRematch(message)) {
      return this.#rejectWithoutMutation("protocol-violation", message.seq, generation);
    }
    const incoming = this.#buildRematchProposal(message, "remote");
    const active = this.#activeRematch;
    if (message.action === "request") {
      if (active) {
        if (active.proposalId === incoming.proposalId) {
          if (!this.#sameRematchProposal(active, incoming)) {
            this.#rejectWithoutMutation("protocol-violation", message.seq, generation);
          }
          return;
        }
        if (active.ownerRole === "host") return;
        if (incoming.ownerRole !== "host") {
          return this.#rejectWithoutMutation("protocol-violation", message.seq, generation);
        }
      }
      this.#activeRematch = incoming;
      this.#publishRematch("received", incoming, null);
      return;
    }
    const expectedOwner = message.action === "cancel" ? "remote" : "local";
    if (
      !active ||
      active.proposalId !== message.proposalId ||
      !this.#sameRematchProposal(active, incoming) ||
      active.owner !== expectedOwner
    ) {
      return this.#rejectWithoutMutation("protocol-violation", message.seq, generation);
    }
    if (message.action === "accept") return this.#publishRematch("agreed", active, active);
    this.#activeRematch = null;
    this.#publishRematch(message.action === "decline" ? "declined" : "cancelled", null, null);
  }

  #respondToRematch(
    action: "accept" | "decline" | "cancel",
    requiredOwner: "local" | "remote",
    nextStatus: "agreed" | "declined" | "cancelled",
    clearOnSuccess: boolean,
  ): Promise<OnlineCoordinatorActionResult> {
    return this.#enqueueAction(async (generation) => {
      const proposal = this.#activeRematch;
      if (
        !this.#canUseRematch() ||
        !proposal ||
        proposal.owner !== requiredOwner ||
        !this.#canInteract()
      ) {
        return actionFailure("invalid-phase");
      }
      if (!this.#sendRematch(action, proposal, generation)) return actionFailure("send-failed");
      if (clearOnSuccess) {
        this.#activeRematch = null;
        this.#publishRematch(nextStatus, null, null);
      } else {
        this.#publishRematch(nextStatus, proposal, proposal);
      }
      return { ok: true };
    });
  }

  #canUseRematch(): boolean {
    return (
      this.#snapshot.phase === "terminal" &&
      this.#remoteHello?.rematchSupported === true &&
      this.#options.getGame().status.kind === "ended"
    );
  }

  #currentHostSide(): Side {
    const { identity } = this.#options;
    return identity.signalingRole === "host"
      ? identity.localSide
      : oppositeSide(identity.localSide);
  }

  #buildRematchProposal(fields: RematchCore, owner: "local" | "remote"): ActiveRematchProposal {
    const { signalingRole } = this.#options.identity;
    return Object.freeze({
      ...pickRematchCore(fields),
      owner,
      ownerRole: owner === "local" ? signalingRole : oppositeRole(signalingRole),
    });
  }

  #matchesExpectedRematch(message: RematchMessageV1): boolean {
    const { identity } = this.#options;
    return (
      message.nextRematchIndex === (identity.rematchIndex ?? 0) + 1 &&
      message.nextMatchId !== identity.matchId &&
      message.hostSide === oppositeSide(this.#currentHostSide()) &&
      message.terminalRevision === this.#snapshot.revision &&
      message.terminalHash === this.#snapshot.hash
    );
  }

  #sameRematchProposal(left: RematchCore, right: RematchCore): boolean {
    return REMATCH_KEYS.every((key) => left[key] === right[key]);
  }

  #sendRematch(
    action: RematchMessageV1["action"],
    proposal: RematchCore,
    generation: number,
  ): boolean {
    return (
      this.#sendPayload({ type: "rematch", action, ...pickRematchCore(proposal) }, generation) !==
      null
    );
  }

  #publishRematch(
    status: OnlineMatchCoordinatorSnapshot["rematch"]["status"],
    proposal: OnlineRematchProposal | null,
    agreedProposal: OnlineRematchProposal | null,
  ): void {
    this.#publish({
      rematch: Object.freeze({
        supported: this.#remoteHello?.rematchSupported === true,
        status,
        proposal,
        agreedProposal,
      }),
    });
  }

  #handleRemoteError(message: ErrorMessageV1): void {
    const preserveRepair = this.#snapshot.phase === "repair-required";
    if (message.fatal) {
      this.#clearAllTimers();
      this.#pendingAcks.clear();
      this.#localResign = null;
    }
    this.#publish({
      phase: message.fatal && !preserveRepair ? "failed" : this.#snapshot.phase,
      pending: message.fatal && !preserveRepair ? null : this.#snapshot.pending,
      error: Object.freeze({
        code: message.code,
        fatal: message.fatal,
        relatedSeq: message.relatedSeq,
      }),
    });
  }
}
