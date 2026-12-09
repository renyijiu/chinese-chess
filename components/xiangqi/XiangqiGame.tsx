"use client";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { BoardViewer } from "../../app/BoardViewer";
import { LIGHTWEIGHT_TIER_LIMITS, MASTER_SEARCH_LIMITS } from "../../lib/xiangqi/ai/search-limits";
import {
  fingerprintGame,
  formatSquareCoordinate,
  serializeGame,
  sha256Hex,
  type GameCommand,
  type GameState,
  type Side,
  type Square,
} from "../../lib/xiangqi/index";
import {
  OpponentCoordinator,
  type OpponentCandidateRelease,
  type OpponentCoordinatorSnapshot,
} from "./ai/OpponentCoordinator";
import {
  canIssueHumanCommand,
  deriveBoardCommandsLocked,
  isComputerTurn,
  opponentTurnRequestKey,
  shouldRequestOpponentTurn,
  type GameActionHandler,
  type GameActionTransition,
  type GamePhase,
} from "./game/actions";
import { ControllerRuntime } from "./game/ControllerRuntime";
import {
  commandErrorMessage,
  describeKeyboardSquare,
  eventAnnouncement,
  formatGameOutcome,
} from "./game/announcements";
import { AnimationRegistry } from "./animation/AnimationRegistry";
import { AudioEngine } from "./audio/AudioEngine";
import { handlePresentationAudioCue } from "./audio/presentation-audio";
import { SemanticAudioDirector } from "./audio/SemanticAudioDirector";
import {
  AuthoritativeCommandGate,
  type CommandCommit,
  type CommandGateReceipt,
} from "./game/command-gate";
import { AuthoritativeInstallLedger } from "./game/authoritative-install-ledger";
import {
  deriveSelection,
  isKeyboardNavigationKey,
  moveKeyboardCursor,
  resolveBoardClick,
} from "./game/controller";
import { GameBoardLayer } from "./game/GameBoardLayer";
import {
  createComputerMatch,
  createLocalMatch,
  createOnlineMatch,
  ONLINE_MATCH_PROTOCOL_VERSION,
  onlineSideForRematch,
  setEffectiveOpponentTier,
  type ComputerDifficulty,
  type SavedMatch,
} from "./game/match";
import type {
  BoundOnlineMatchIdentity,
  OnlineMatchSession,
  OnlineMatchSessionIdentity,
  OnlineMatchSessionSnapshot,
} from "./online/OnlineMatchSession";
import type { OnlineCommitContext } from "./online/OnlineMatchCoordinator";
import { resolveOnlineRuntimeConfig } from "./online/config";
import { PresentationStore } from "./presentation/PresentationStore";
import { attachAudioDiagnostics, attachPresentationDiagnostics } from "./runtime/test-faults";
import {
  DEFAULT_GAME_SETTINGS,
  GAME_SETTINGS_KEY,
  loadGameSettings,
  loadGameSnapshot,
  saveGameSettings,
  saveGameSnapshot,
  type GameSettings,
  type StorageLike,
} from "./game/storage";
import {
  ConfirmDialog,
  deriveGameHudPermissions,
  GameHud,
  GameMenu,
  GameOverPanel,
} from "./hud/GameHud";
import { GameInitializationShell } from "./hud/GameInitializationShell";
import { KeyboardBoardControl } from "./hud/KeyboardBoardControl";

const OnlineStatusCard = lazy(() =>
  import("./online/OnlineStatusCard").then((m) => ({ default: m.OnlineStatusCard })),
);
const SignalingWizard = lazy(() =>
  import("./online/SignalingWizard").then((m) => ({ default: m.SignalingWizard })),
);

type NewGameTarget =
  | Readonly<{ mode: "local" }>
  | Readonly<{ mode: "computer"; difficulty: ComputerDifficulty }>
  | Readonly<{ mode: "online"; role: "host" | "guest" }>;

type OnlineSetup = Readonly<{
  role: "host" | "guest";
  intent: "new" | "resume";
  resumeMatch: SavedMatch | null;
  busy: boolean;
  error: string | undefined;
}>;

type Confirmation =
  | Readonly<{ kind: "new-game"; target: NewGameTarget }>
  | Readonly<{ kind: "restart" }>
  | Readonly<{ kind: "resign"; revision: number; side: GameState["sideToMove"] }>
  | null;

const ONLINE_RUNTIME_CONFIG = resolveOnlineRuntimeConfig(
  process.env.NEXT_PUBLIC_XIANGQI_ONLINE_ENABLED,
  process.env.NEXT_PUBLIC_XIANGQI_STUN_URLS,
);
const DEFAULT_SQUARE: Square = { file: 4, rank: 0 };
const sideLabel = (side: Side) => (side === "red" ? "红方" : "黑方");

function randomOnlineId(prefix: string): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
}

function browserStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const audioMix = (s: GameSettings) => ({
  ambient: s.ambientVolume,
  master: s.masterVolume,
  music: s.musicVolume,
  sfx: s.sfxVolume,
  ui: s.uiVolume,
  voice: s.voiceVolume,
});

const isFreshComputerMatch = (candidate: SavedMatch | null | undefined): candidate is SavedMatch =>
  candidate?.config.mode === "computer" &&
  candidate.revision === 0 &&
  candidate.game.history.length === 0;

const createBoundOnlineMatch = (bound: BoundOnlineMatchIdentity, rematchIndex: number) =>
  createOnlineMatch({
    mode: "online",
    protocolVersion: ONLINE_MATCH_PROTOCOL_VERSION,
    pairingId: bound.pairingId,
    matchId: bound.matchId,
    rematchIndex,
    localPeerId: bound.localPeerId,
    remotePeerId: bound.remotePeerId,
    localSide: bound.localSide,
    signalingRole: bound.signalingRole,
  });

export function XiangqiGame({ onAction }: { onAction?: GameActionHandler }) {
  const [animations] = useState(() => new AnimationRegistry());
  const [animateDieMatchId, setAnimateDieMatchId] = useState<string | null>(null);
  const [audio] = useState(() => new AudioEngine());
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [semanticAudio] = useState(() => new SemanticAudioDirector(audio));
  const [confirmation, setConfirmation] = useState<Confirmation>(null);
  const [match, setMatch] = useState<SavedMatch>(() => createLocalMatch());
  const [commandBusy, setCommandBusy] = useState(false);
  const [keyboardActive, setKeyboardActive] = useState(false);
  const [keyboardSquare, setKeyboardSquare] = useState<Square>(DEFAULT_SQUARE);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("准备开始本机双人对局。");
  const [onlineSession, setOnlineSession] = useState<OnlineMatchSession | null>(null);
  const [onlineSnapshot, setOnlineSnapshot] = useState<OnlineMatchSessionSnapshot | null>(null);
  const [onlineSetup, setOnlineSetup] = useState<OnlineSetup | null>(null);
  const [phase, setPhase] = useState<GamePhase>("menu");
  const [presentation] = useState(() => new PresentationStore());
  const [resumableMatch, setResumableMatch] = useState<SavedMatch | null>(null);
  const [selectedPieceId, setSelectedPieceId] = useState<string | null>(null);
  const [settings, setSettings] = useState<GameSettings>(DEFAULT_GAME_SETTINGS);
  const [storageWarning, setStorageWarning] = useState<string>();
  const [unsafeSavePresent, setUnsafeSavePresent] = useState(false);
  const [viewSide, setViewSide] = useState<Side>("red");
  const focusBoardWhenReady = useRef(false);
  const keyboardControlRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const matchEpoch = useRef(0);
  const storageRef = useRef<StorageLike | null>(null);
  const matchRef = useRef(match);
  const gameRef = useRef(match.game);
  const phaseRef = useRef<GamePhase>(phase);
  const settingsRef = useRef(settings);
  const viewSideRef = useRef(viewSide);
  const onActionRef = useRef(onAction);
  const onlineSessionRef = useRef<OnlineMatchSession | null>(null);
  const onlineSessionGeneration = useRef(0);
  const [runtime] = useState(() => new ControllerRuntime(match));
  const [installLedger] = useState(() => new AuthoritativeInstallLedger());
  const [opponent] = useState(
    () =>
      new OpponentCoordinator({
        providerFactory: async (tier) => {
          if (tier === "fairy-master") {
            const { createMasterEngineProvider } = await import("./ai/MasterEngineAdapter");
            return createMasterEngineProvider();
          }
          const { LightweightWorkerProvider } = await import("./ai/LightweightWorkerProvider");
          return new LightweightWorkerProvider();
        },
        onFallback: ({ matchId, toTier }) => {
          if (toTier !== "lightweight-hard") return;
          return runtime.fallback(matchId, toTier);
        },
      }),
  );
  const [opponentSnapshot, setOpponentSnapshot] = useState<OpponentCoordinatorSnapshot>(() =>
    opponent.getSnapshot(),
  );
  const [commandGate] = useState(
    () =>
      new AuthoritativeCommandGate({
        getCurrentMatch: () => runtime.currentMatch,
        commit: (commit) => runtime.commit(commit),
        onBusyChange: (busy) => {
          if (runtime.isMounted) setCommandBusy(busy);
        },
      }),
  );

  const game = match.game;

  const patchOnlineSetup = useCallback((busy: boolean, error?: string) => {
    setOnlineSetup((current) => (current ? { ...current, busy, error } : current));
  }, []);

  const persistMatch = useCallback((nextMatch: SavedMatch): boolean => {
    const storage = storageRef.current;
    if (!storage) {
      setStorageWarning("浏览器存储不可用，本局不会存档，刷新后会丢失。");
      return false;
    }
    const result = saveGameSnapshot(storage, nextMatch);
    if (!result.ok) setStorageWarning(result.warning);
    return result.ok;
  }, []);

  const syncMatchRefs = useCallback(
    (nextMatch: SavedMatch, persist: "persist" | "already-persisted" | "skip") => {
      const resumable =
        persist === "persist" ? persistMatch(nextMatch) : persist === "already-persisted";
      matchRef.current = nextMatch;
      gameRef.current = nextMatch.game;
      runtime.synchronize(nextMatch);
      setMatch(nextMatch);
      if (persist !== "skip") setResumableMatch(resumable ? nextMatch : null);
      return resumable;
    },
    [persistMatch, runtime],
  );

  const runOnlineAction = useCallback(
    (
      action: (session: OnlineMatchSession) => Promise<{ ok: boolean }>,
      failureNotice: string,
      missingNotice?: string,
    ) => {
      const session = onlineSessionRef.current;
      if (!session) {
        if (missingNotice) setNotice(missingNotice);
        return;
      }
      void action(session).then((result) => {
        if (!result.ok && mounted.current && onlineSessionRef.current === session) {
          setNotice(failureNotice);
        }
      });
    },
    [],
  );

  useEffect(() => {
    matchRef.current = match;
    gameRef.current = match.game;
    phaseRef.current = phase;
    settingsRef.current = settings;
    viewSideRef.current = viewSide;
    onActionRef.current = onAction;
    runtime.synchronize(match);
  }, [match, onAction, phase, runtime, settings, viewSide]);

  const selection = useMemo(() => deriveSelection(game, selectedPieceId), [game, selectedPieceId]);

  useEffect(() => {
    mounted.current = true;
    runtime.setMounted(true);
    const initializationFrame = window.requestAnimationFrame(() => {
      const storage = browserStorage();
      storageRef.current = storage;
      if (!storage) {
        setStorageWarning("浏览器存储不可用，本局不会存档，刷新后会丢失。");
        setLoading(false);
        return;
      }

      const loaded = loadGameSnapshot(storage);
      const loadedSettings = loadGameSettings(storage);
      let hasStoredSettings = false;
      try {
        hasStoredSettings = Boolean(storage.getItem(GAME_SETTINGS_KEY));
      } catch {
        // loadGameSettings already recovers to safe defaults.
      }
      const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      setSettings(
        hasStoredSettings
          ? loadedSettings
          : { ...loadedSettings, reducedMotion: prefersReducedMotion },
      );
      setResumableMatch(loaded.savedMatch);
      setStorageWarning(loaded.warning);
      setUnsafeSavePresent(loaded.source === "none" && Boolean(loaded.warning?.includes("损坏")));
      setLoading(false);
    });

    return () => {
      mounted.current = false;
      runtime.setMounted(false);
      onlineSessionGeneration.current += 1;
      commandGate.invalidate();
      installLedger.invalidate();
      onlineSessionRef.current?.dispose();
      onlineSessionRef.current = null;
      opponent.dispose();
      semanticAudio.dispose();
      presentation.dispose();
      animations.dispose();
      window.cancelAnimationFrame(initializationFrame);
    };
  }, [animations, commandGate, installLedger, opponent, presentation, runtime, semanticAudio]);

  useEffect(() => {
    if (!onlineSession) return;
    return onlineSession.subscribe((snapshot) => {
      if (mounted.current) setOnlineSnapshot(snapshot);
    });
  }, [onlineSession]);

  useEffect(
    () =>
      opponent.subscribe((snapshot) => {
        if (mounted.current) setOpponentSnapshot(snapshot);
      }),
    [opponent],
  );

  useEffect(() => {
    const handleVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      opponent.setVisible(visible);
      void onlineSessionRef.current?.setVisible(visible);
      if (!visible && matchRef.current.config.mode === "online") persistMatch(matchRef.current);
    };
    document.addEventListener("visibilitychange", handleVisibility);
    handleVisibility();
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [onlineSession, opponent, persistMatch]);

  useEffect(() => {
    const unsubscribeCue = presentation.subscribeCue((cue) => {
      semanticAudio.marker(cue.actionId, cue.marker);
      handlePresentationAudioCue(audio, cue);
    });
    const detachVisibility = audio.attachVisibility(document);
    const detachDiagnostics = attachAudioDiagnostics(audio);
    const detachPresentationDiagnostics = attachPresentationDiagnostics(presentation);
    return () => {
      unsubscribeCue();
      detachVisibility();
      detachDiagnostics();
      detachPresentationDiagnostics();
      void audio.dispose();
    };
  }, [audio, presentation, semanticAudio]);

  useEffect(() => {
    audio.setMix(audioMix(settings));
    audio.setMuted(settings.muted);
  }, [audio, settings]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (confirmation) {
        setConfirmation(null);
        setNotice("已取消确认操作。");
      } else if (selectedPieceId) {
        setSelectedPieceId(null);
        setNotice("已取消选择。 ");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmation, selectedPieceId]);

  useEffect(() => {
    if (phase !== "playing" || !focusBoardWhenReady.current) return;
    focusBoardWhenReady.current = false;
    if (!window.matchMedia("(max-width: 680px) and (pointer: coarse)").matches) {
      keyboardControlRef.current?.focus();
    }
  }, [game, phase]);

  const handleCommandCommit = useCallback(
    async (commit: CommandCommit) => {
      const nextMatch = commit.after;
      const actionEpoch = matchEpoch.current;
      syncMatchRefs(nextMatch, "persist");
      setSelectedPieceId(null);
      setUnsafeSavePresent(false);
      setNotice(eventAnnouncement(commit.events, nextMatch.game));
      installLedger.markInstalled(commit.token);

      const domainEventId = commit.events[0]?.eventId ?? `${nextMatch.revision}:ui`;
      const transition: GameActionTransition = {
        actionId: `${actionEpoch}:${domainEventId}:${commit.token}`,
        before: commit.before.game,
        after: nextMatch.game,
        events: commit.events,
        reducedMotion: settingsRef.current.reducedMotion,
        viewSide: viewSideRef.current,
      };

      let settledVisualAction: Promise<unknown> = Promise.resolve();
      try {
        if (presentation.active) {
          semanticAudio.cancelAll("game-replaced");
          presentation.skip("game-replaced");
        }
        semanticAudio.begin(transition);
        settledVisualAction = presentation.play(transition).then((result) => {
          semanticAudio.settle(
            transition.actionId,
            result.reason === "duplicate" ? "game-replaced" : result.reason,
          );
          return result;
        });
      } catch {
        semanticAudio.settle(transition.actionId, "presentation-error");
        presentation.skip("presentation-error");
        if (mounted.current) setNotice("动画未能播放，棋盘已直接更新到最新局面。");
      }

      const externalAction = onActionRef.current
        ? Promise.resolve().then(() => onActionRef.current?.(transition))
        : Promise.resolve();
      const settled = await Promise.allSettled([settledVisualAction, externalAction]);
      if (
        settled.some((result) => result.status === "rejected") &&
        mounted.current &&
        matchEpoch.current === actionEpoch
      ) {
        setNotice("动画未能播完，棋盘已直接更新到最新局面。");
      }
    },
    [installLedger, presentation, semanticAudio, syncMatchRefs],
  );

  const handleOpponentFallback = useCallback(
    async (matchId: string, toTier: "lightweight-hard") => {
      const current = matchRef.current;
      if (current.config.mode !== "computer" || current.config.matchId !== matchId) return;
      syncMatchRefs(setEffectiveOpponentTier(current, toTier), "persist");
      if (mounted.current) setNotice("大师引擎不可用，本局已改用困难难度。");
    },
    [syncMatchRefs],
  );

  useEffect(() => {
    runtime.setHandlers(handleCommandCommit, handleOpponentFallback);
  }, [handleCommandCommit, handleOpponentFallback, runtime]);

  const beforeCommandCommit = useCallback(
    (commit: CommandCommit) => {
      if (commit.after.config.mode === "computer" && commit.after.game.status.kind === "ended") {
        opponent.setTerminal();
      }
    },
    [opponent],
  );

  const applyCommand = useCallback(
    async (
      command: GameCommand,
      source: "human" | "opponent" = "human",
      opponentGuard?: (current: SavedMatch) => boolean,
    ): Promise<CommandGateReceipt> => {
      if (source === "human" && !canIssueHumanCommand(matchRef.current, command)) {
        audio.play("ui.invalid");
        setNotice(command.type === "undo" ? "人机对局不能悔棋。" : "现在轮到电脑，请等它落子。");
        return { status: "superseded", reason: "guard" };
      }

      const receipt = await commandGate.execute(command, {
        guard: (latest) =>
          source === "human"
            ? canIssueHumanCommand(latest, command)
            : Boolean(opponentGuard?.(latest)),
        beforeCommit: beforeCommandCommit,
      });
      if (receipt.status === "rejected") {
        audio.play("ui.invalid");
        if (mounted.current) setNotice(commandErrorMessage(receipt.error.code));
      } else if (
        receipt.status === "superseded" &&
        receipt.reason === "busy" &&
        source === "human" &&
        mounted.current
      ) {
        setNotice("上一步的动画还没播完，请稍候。");
      }
      return receipt;
    },
    [audio, beforeCommandCommit, commandGate],
  );

  const commitOnlineCommand = useCallback(
    async (
      command: GameCommand,
      context: OnlineCommitContext,
      isCurrentSession: () => boolean,
    ): Promise<{ status: "committed" | "rejected" | "superseded" }> => {
      await commandGate.whenIdle();
      if (!isCurrentSession()) return { status: "superseded" };
      const holder: { token?: string; installed?: Promise<void> } = {};
      const gateReceipt = commandGate.execute(command, {
        guard: (latest) =>
          isCurrentSession() &&
          latest.config.mode === "online" &&
          latest.game.status.kind === "playing" &&
          command.expectedRevision === latest.revision &&
          (command.type === "resign"
            ? command.side === context.actorSide
            : command.type === "move" && latest.game.sideToMove === context.actorSide),
        beforeCommit: (commit) => {
          beforeCommandCommit(commit);
          holder.token = commit.token;
          holder.installed = installLedger.waitFor(commit.token);
        },
      });

      const installed = holder.installed;
      if (!installed) {
        const receipt = await gateReceipt;
        return { status: receipt.status };
      }

      return new Promise((resolve) => {
        let resolved = false;
        const finish = (status: "committed" | "rejected" | "superseded") => {
          if (resolved) return;
          resolved = true;
          resolve({ status });
        };
        void installed.then(() => finish("committed"));
        void gateReceipt.then((receipt) => {
          if (receipt.status !== "committed" && holder.token) installLedger.cancel(holder.token);
          finish(receipt.status);
        });
      });
    },
    [beforeCommandCommit, commandGate, installLedger],
  );

  const installRecoveredOnlineGame = useCallback(
    async (recoveredGame: GameState, isCurrentSession: () => boolean) => {
      await commandGate.whenIdle();
      if (!isCurrentSession()) return false;
      const current = matchRef.current;
      if (current.config.mode !== "online") return false;
      commandGate.invalidate();
      semanticAudio.cancelAll("game-replaced");
      presentation.skip("game-replaced");
      syncMatchRefs(
        { config: current.config, game: recoveredGame, revision: recoveredGame.revision },
        "persist",
      );
      setSelectedPieceId(null);
      setNotice("已恢复到双方一致的棋局。");
      return true;
    },
    [commandGate, presentation, semanticAudio, syncMatchRefs],
  );

  const installFreshMatch = useCallback(
    (fresh: SavedMatch, nextPhase: GamePhase, alreadyPersisted = false) => {
      opponent.invalidate();
      commandGate.invalidate();
      installLedger.invalidate();
      semanticAudio.cancelAll("match-reset");
      presentation.skip("match-reset");
      const resumable = syncMatchRefs(fresh, alreadyPersisted ? "already-persisted" : "persist");
      matchEpoch.current += 1;
      phaseRef.current = nextPhase;
      focusBoardWhenReady.current = nextPhase === "playing";
      setKeyboardSquare(DEFAULT_SQUARE);
      setSelectedPieceId(null);
      setUnsafeSavePresent(false);
      setConfirmation(null);
      setPhase(nextPhase);
      return resumable;
    },
    [commandGate, installLedger, opponent, presentation, semanticAudio, syncMatchRefs],
  );

  const replaceOnlineSession = useCallback(
    (next: OnlineMatchSession | null) => {
      const previous = onlineSessionRef.current;
      if (!next) onlineSessionGeneration.current += 1;
      if (previous === next) return;
      onlineSessionRef.current = next;
      if (previous) {
        commandGate.invalidate();
        installLedger.invalidate();
        previous.dispose();
      }
      setOnlineSession(next);
      setOnlineSnapshot(next?.getSnapshot() ?? null);
    },
    [commandGate, installLedger],
  );

  const createBrowserOnlineSession = useCallback(
    async (identity: OnlineMatchSessionIdentity, resumeMatch: SavedMatch | null) => {
      const generation = onlineSessionGeneration.current + 1;
      onlineSessionGeneration.current = generation;
      const { OnlineMatchSession } = await import("./online/OnlineMatchSession");
      if (!mounted.current || onlineSessionGeneration.current !== generation) {
        throw new Error("online-session-superseded");
      }
      let session: OnlineMatchSession | null = null;
      const isCurrentSession = () =>
        mounted.current &&
        session !== null &&
        onlineSessionGeneration.current === generation &&
        onlineSessionRef.current === session;

      session = new OnlineMatchSession({
        identity,
        rtcConfiguration: ONLINE_RUNTIME_CONFIG.rtcConfiguration,
        peerConnectionFactory: (configuration) => new RTCPeerConnection(configuration),
        getGame: () => gameRef.current,
        bindMatch: async (bound: BoundOnlineMatchIdentity) => {
          if (!isCurrentSession()) return false;
          if (resumeMatch) {
            const config = resumeMatch.config;
            if (
              config.mode !== "online" ||
              bound.intent !== "resume" ||
              config.pairingId !== bound.pairingId ||
              config.matchId !== bound.matchId ||
              config.localPeerId !== bound.localPeerId ||
              config.remotePeerId !== bound.remotePeerId ||
              config.signalingRole !== bound.signalingRole ||
              config.localSide !== bound.localSide
            ) {
              return false;
            }
            installFreshMatch(resumeMatch, "menu");
            setViewSide(config.localSide);
            setNotice("已连上好友，正在核对双方的棋局。");
            return true;
          }
          if (bound.intent !== "new") return false;
          installFreshMatch(createBoundOnlineMatch(bound, 0), "menu");
          setViewSide(bound.localSide);
          setNotice(`已连接好友，你执${sideLabel(bound.localSide)}。`);
          return true;
        },
        commitCommand: (command, context) =>
          commitOnlineCommand(command, context, isCurrentSession),
        installRecoveredGame: (recovered) =>
          installRecoveredOnlineGame(recovered, isCurrentSession),
        installRematch: async (bound, proposal) => {
          await commandGate.whenIdle();
          if (!isCurrentSession()) return false;
          const current = matchRef.current;
          if (
            current.config.mode !== "online" ||
            current.game.status.kind !== "ended" ||
            current.revision !== proposal.terminalRevision ||
            current.config.pairingId !== bound.pairingId ||
            current.config.localPeerId !== bound.localPeerId ||
            current.config.remotePeerId !== bound.remotePeerId ||
            current.config.signalingRole !== bound.signalingRole ||
            proposal.nextMatchId !== bound.matchId ||
            proposal.nextRematchIndex !== current.config.rematchIndex + 1 ||
            bound.localSide !== onlineSideForRematch(proposal.nextRematchIndex, bound.signalingRole)
          ) {
            return false;
          }
          const terminalHash = await fingerprintGame(current.game);
          if (
            !isCurrentSession() ||
            matchRef.current !== current ||
            terminalHash !== proposal.terminalHash
          ) {
            return false;
          }
          const fresh = createBoundOnlineMatch(bound, proposal.nextRematchIndex);
          if (!isCurrentSession()) return false;
          const resumable = installFreshMatch(fresh, "menu");
          setViewSide(bound.localSide);
          setNotice(
            `再来一局已创建，你执${sideLabel(bound.localSide)}；${
              resumable ? "请双方重新准备。" : "本局刷新后无法恢复，请双方重新准备。"
            }`,
          );
          return true;
        },
        digest: sha256Hex,
        createId: () => randomOnlineId("command"),
      });
      return session;
    },
    [commandGate, commitOnlineCommand, installFreshMatch, installRecoveredOnlineGame],
  );

  const beginOnlinePairing = useCallback(
    async (role: "host" | "guest", intent: "new" | "resume", resumeMatch: SavedMatch | null) => {
      if (!ONLINE_RUNTIME_CONFIG.enabled) return;
      replaceOnlineSession(null);
      setOnlineSetup({ role, intent, resumeMatch, busy: role === "host", error: undefined });

      if (role === "guest") {
        setNotice(
          intent === "resume"
            ? "请粘贴好友为这局棋新生成的邀请文本。"
            : "请粘贴房主发来的邀请文本。",
        );
        return;
      }

      const resumedConfig = resumeMatch?.config.mode === "online" ? resumeMatch.config : null;
      const identity: OnlineMatchSessionIdentity = resumedConfig
        ? {
            role,
            sessionId: randomOnlineId("session"),
            pairingId: resumedConfig.pairingId,
            matchId: resumedConfig.matchId,
            localPeerId: resumedConfig.localPeerId,
            remotePeerId: resumedConfig.remotePeerId,
            intent,
            localSide: resumedConfig.localSide,
            rematchIndex: resumedConfig.rematchIndex,
          }
        : {
            role,
            sessionId: randomOnlineId("session"),
            pairingId: randomOnlineId("pairing"),
            matchId: randomOnlineId("match"),
            localPeerId: randomOnlineId("peer"),
            intent,
            localSide: onlineSideForRematch(0, role),
          };
      let session: OnlineMatchSession | null = null;
      let generation = onlineSessionGeneration.current;
      try {
        const pendingSession = createBrowserOnlineSession(identity, resumeMatch);
        generation = onlineSessionGeneration.current;
        session = await pendingSession;
        replaceOnlineSession(session);
        await session.createOffer();
        if (
          onlineSessionGeneration.current !== generation ||
          onlineSessionRef.current !== session
        ) {
          return;
        }
        patchOnlineSetup(false);
        setNotice("邀请已生成，请发给好友，并等待对方的回复。");
      } catch {
        if (
          onlineSessionGeneration.current !== generation ||
          (session && onlineSessionRef.current !== session)
        ) {
          return;
        }
        patchOnlineSetup(false, "无法生成邀请，请关闭后重试。");
      }
    },
    [createBrowserOnlineSession, patchOnlineSetup, replaceOnlineSession],
  );

  const handleOnlineSignal = useCallback(
    async (signal: string): Promise<boolean> => {
      const setup = onlineSetup;
      if (!setup || setup.busy) return false;
      setOnlineSetup({ ...setup, busy: true, error: undefined });
      let session = onlineSessionRef.current;
      let generation = onlineSessionGeneration.current;
      try {
        if (setup.role === "guest" && !session) {
          const { decodeSignalingMessageV1 } = await import("../../lib/xiangqi/online/signaling");
          const decoded = decodeSignalingMessageV1(signal, "offer");
          if (
            !decoded.ok ||
            decoded.value.kind !== "offer" ||
            decoded.value.intent !== setup.intent
          ) {
            throw new Error("invalid-offer");
          }
          const offer = decoded.value;
          const resumedConfig =
            setup.resumeMatch?.config.mode === "online" ? setup.resumeMatch.config : null;
          if (
            resumedConfig &&
            (offer.pairingId !== resumedConfig.pairingId ||
              offer.matchId !== resumedConfig.matchId ||
              offer.hostPeerId !== resumedConfig.remotePeerId ||
              resumedConfig.signalingRole !== "guest")
          ) {
            throw new Error("resume-identity-mismatch");
          }
          const pendingSession = createBrowserOnlineSession(
            {
              role: "guest",
              sessionId: offer.sessionId,
              pairingId: offer.pairingId,
              matchId: offer.matchId,
              localPeerId: resumedConfig?.localPeerId ?? randomOnlineId("peer"),
              remotePeerId: offer.hostPeerId,
              intent: offer.intent,
              localSide: resumedConfig?.localSide ?? onlineSideForRematch(0, "guest"),
              rematchIndex: resumedConfig?.rematchIndex ?? 0,
            },
            setup.resumeMatch,
          );
          generation = onlineSessionGeneration.current;
          session = await pendingSession;
          replaceOnlineSession(session);
        }
        if (!session) throw new Error("session-missing");
        if (setup.role === "guest") {
          await session.acceptOffer(signal);
          if (onlineSessionRef.current !== session) return false;
          setNotice("回复已生成，请发回给房主；之后会自动连接。");
        } else {
          await session.acceptAnswer(signal);
          if (onlineSessionRef.current !== session) return false;
          setNotice("已收到回复，正在连接好友。");
        }
        patchOnlineSetup(false);
        return true;
      } catch {
        if (
          onlineSessionGeneration.current !== generation ||
          (session && onlineSessionRef.current !== session)
        ) {
          return false;
        }
        patchOnlineSetup(false, "这段文本无效、已过期，或不属于当前棋局，请重新配对。");
        return false;
      }
    },
    [createBrowserOnlineSession, onlineSetup, patchOnlineSetup, replaceOnlineSession],
  );

  const handleOnlineReady = useCallback(async () => {
    const session = onlineSessionRef.current;
    if (!session || onlineSetup?.busy) return;
    patchOnlineSetup(true);
    const result = await session.setLocalReady();
    if (onlineSessionRef.current !== session) return;
    patchOnlineSetup(false, result.ok ? undefined : "现在还不能准备，请等连接和棋局核对完成。");
  }, [onlineSetup?.busy, patchOnlineSetup]);

  const cancelOnlinePairing = useCallback(() => {
    replaceOnlineSession(null);
    setOnlineSetup(null);
    setPhase("menu");
    phaseRef.current = "menu";
    setNotice("已断开本次连接；想继续这局棋，请重新配对。");
  }, [replaceOnlineSession]);

  useEffect(() => {
    const coordinatorPhase = onlineSnapshot?.coordinator?.phase;
    if (
      (coordinatorPhase !== "playable" && coordinatorPhase !== "terminal") ||
      phaseRef.current === "playing"
    ) {
      return;
    }
    phaseRef.current = "playing";
    focusBoardWhenReady.current = coordinatorPhase === "playable";
    setPhase("playing");
    patchOnlineSetup(false);
    setNotice(
      coordinatorPhase === "terminal"
        ? formatGameOutcome(matchRef.current.game)
        : "双方已准备，红方先行。",
    );
  }, [onlineSnapshot?.coordinator?.phase, patchOnlineSetup]);

  const startLocalGame = useCallback(() => {
    installFreshMatch(createLocalMatch(), "playing");
    setAnimateDieMatchId(null);
    setViewSide("red");
    setNotice("本机双人新局开始，红方先行。");
  }, [installFreshMatch]);

  const prepareComputerGame = useCallback(
    (difficulty: ComputerDifficulty) => {
      const fresh = createComputerMatch(difficulty);
      installFreshMatch(fresh, "menu");
      if (fresh.config.mode !== "computer") return;
      setViewSide(fresh.config.humanSide);
      setAnimateDieMatchId(fresh.config.matchId);
      setNotice(`掷出 ${fresh.config.dieResult}，你执${sideLabel(fresh.config.humanSide)}。`);
    },
    [installFreshMatch],
  );

  const startPreparedComputerGame = useCallback(() => {
    const current = isFreshComputerMatch(matchRef.current)
      ? matchRef.current
      : isFreshComputerMatch(resumableMatch)
        ? resumableMatch
        : null;
    if (!current || current.config.mode !== "computer") return;
    opponent.invalidate();
    commandGate.invalidate();
    matchEpoch.current += 1;
    phaseRef.current = "playing";
    syncMatchRefs(current, "skip");
    focusBoardWhenReady.current = true;
    setSelectedPieceId(null);
    setPhase("playing");
    setViewSide(current.config.humanSide);
    setAnimateDieMatchId(null);
    setNotice(
      current.config.humanSide === "red"
        ? "你执红方，轮到你先行。"
        : "你执黑方，电脑将以红方先行。",
    );
  }, [commandGate, opponent, resumableMatch, syncMatchRefs]);

  const activatedMatchId = useRef<string | null>(null);
  const requestedOpponentTurn = useRef<string | null>(null);
  useEffect(() => {
    const current = matchRef.current;
    if (phase !== "playing" || current.config.mode !== "computer") {
      activatedMatchId.current = null;
      if (current.config.mode !== "computer") opponent.deactivate();
      return;
    }
    const { matchId, seed, effectiveTier } = current.config;
    if (activatedMatchId.current === matchId) return;
    activatedMatchId.current = matchId;
    void opponent.activateMatch({ matchId, seed, tier: effectiveTier }).then(() => {
      const latest = matchRef.current;
      if (
        latest.config.mode === "computer" &&
        latest.config.matchId === matchId &&
        latest.game.status.kind === "ended"
      ) {
        opponent.setTerminal();
      }
    });
  }, [match.config, opponent, phase]);

  useEffect(() => {
    if (
      !shouldRequestOpponentTurn(
        match,
        phase,
        opponentSnapshot.phase,
        opponentSnapshot.generation,
        requestedOpponentTurn.current,
      )
    ) {
      return;
    }
    const { config } = match;
    const tier = opponentSnapshot.effectiveTier;
    if (config.mode !== "computer" || !tier) return;
    const requestKey = opponentTurnRequestKey(match, opponentSnapshot.generation);
    if (!requestKey || requestedOpponentTurn.current === requestKey) return;
    requestedOpponentTurn.current = requestKey;
    const limits = tier === "fairy-master" ? MASTER_SEARCH_LIMITS : LIGHTWEIGHT_TIER_LIMITS[tier];
    void opponent.requestTurn({
      matchId: config.matchId,
      serializedGame: serializeGame(match.game),
      positionRevision: match.revision,
      sideToMove: match.game.sideToMove,
      status: "playing",
      ...limits,
    });
  }, [
    match,
    opponent,
    opponentSnapshot.effectiveTier,
    opponentSnapshot.generation,
    opponentSnapshot.phase,
    phase,
  ]);

  const commitOpponentCandidate = useCallback(
    async (release: OpponentCandidateRelease, serializedAtRelease: string) => {
      const receipt = await applyCommand(
        {
          type: "move",
          expectedRevision: release.turn.positionRevision,
          from: release.candidate.from,
          to: release.candidate.to,
        },
        "opponent",
        (current) =>
          current.config.mode === "computer" &&
          current.config.matchId === release.turn.matchId &&
          current.revision === release.turn.positionRevision &&
          current.game.sideToMove === release.turn.sideToMove &&
          current.game.status.kind === "playing" &&
          phaseRef.current === "playing" &&
          current.game.sideToMove !== current.config.humanSide &&
          serializeGame(current.game) === serializedAtRelease,
      );
      return { ...release.turn, status: receipt.status };
    },
    [applyCommand],
  );

  useEffect(() => {
    if (opponentSnapshot.phase !== "candidatePending") return;
    void (async () => {
      await commandGate.whenIdle();
      const serializedGame = serializeGame(gameRef.current);
      let positionFingerprint: string;
      try {
        positionFingerprint = await fingerprintGame(gameRef.current);
      } catch {
        opponent.invalidate();
        if (mounted.current) setNotice("无法校验电脑落子，本次计算已取消。");
        return;
      }
      const latest = matchRef.current;
      await opponent.commitPending(
        {
          matchId: latest.config.mode === "computer" ? latest.config.matchId : "local",
          positionRevision: latest.revision,
          positionFingerprint,
          sideToMove: latest.game.sideToMove,
          status: latest.game.status.kind === "playing" ? "playing" : "terminal",
        },
        (release) => commitOpponentCandidate(release, serializedGame),
      );
    })();
  }, [commandGate, commitOpponentCandidate, opponent, opponentSnapshot.phase]);

  const unlockAudio = useCallback(async () => {
    try {
      await audio.unlock();
      if (mounted.current && audio.state === "running") setAudioUnlocked(true);
      audio.play("ui.confirm");
      return true;
    } catch {
      setNotice("音频系统不可用，棋局仍可正常进行。");
      return false;
    }
  }, [audio]);

  const launchNewGame = (target: NewGameTarget) => {
    void unlockAudio();
    if (target.mode === "online" && !ONLINE_RUNTIME_CONFIG.enabled) return;
    if (resumableMatch || unsafeSavePresent) {
      setConfirmation({ kind: "new-game", target });
      return;
    }
    if (target.mode === "local") startLocalGame();
    else if (target.mode === "computer") prepareComputerGame(target.difficulty);
    else void beginOnlinePairing(target.role, "new", null);
  };

  const handleContinue = async () => {
    void unlockAudio();
    if (!resumableMatch) return;
    const resumableConfig = resumableMatch.config;
    if (resumableConfig.mode === "online") {
      if (!ONLINE_RUNTIME_CONFIG.enabled) {
        setNotice("好友直连目前未启用；存档仍然保留，启用后可以重新配对。");
        return;
      }
      installFreshMatch(resumableMatch, "menu");
      setViewSide(resumableConfig.localSide);
      await beginOnlinePairing(resumableConfig.signalingRole, "resume", resumableMatch);
      return;
    }
    opponent.invalidate();
    commandGate.invalidate();
    semanticAudio.cancelAll("game-replaced");
    presentation.skip("game-replaced");
    matchEpoch.current += 1;
    phaseRef.current = "playing";
    syncMatchRefs(resumableMatch, "skip");
    focusBoardWhenReady.current = true;
    if (resumableConfig.mode === "computer") setViewSide(resumableConfig.humanSide);
    setKeyboardSquare(
      resumableMatch.game.lastAction?.kind === "move"
        ? resumableMatch.game.lastAction.move.to
        : DEFAULT_SQUARE,
    );
    setPhase("playing");
    setSelectedPieceId(null);
    setNotice(
      resumableMatch.game.status.kind === "ended"
        ? formatGameOutcome(resumableMatch.game)
        : `${sideLabel(resumableMatch.game.sideToMove)}继续行动。`,
    );
  };

  const computerOwnsTurn = isComputerTurn(match);
  const onlineCommandsLocked =
    match.config.mode === "online" &&
    (onlineSnapshot?.peer.phase !== "open" ||
      onlineSnapshot.coordinator?.phase !== "playable" ||
      match.game.sideToMove !== match.config.localSide);
  const boardCommandsLocked =
    onlineCommandsLocked ||
    deriveBoardCommandsLocked({
      phase,
      commandBusy,
      computerOwnsTurn,
      confirmationOpen: confirmation !== null,
      terminal: game.status.kind === "ended",
    });

  const handleSquarePress = (square: Square) => {
    setKeyboardSquare(square);
    if (boardCommandsLocked) return;
    const decision = resolveBoardClick(game, selection, square);
    if (decision.kind === "move") {
      if (matchRef.current.config.mode === "online") {
        runOnlineAction(
          (session) => session.submitLocalMove(decision.command),
          "这步棋没有发出，请等连接和棋局就绪后再试。",
          "好友直连尚未就绪，请重新配对。",
        );
      } else {
        void applyCommand(decision.command);
      }
    } else {
      audio.play(
        decision.selection.pieceId || decision.announcement === "已取消选择。"
          ? "ui.select"
          : "ui.invalid",
      );
      setSelectedPieceId(decision.selection.pieceId);
      setNotice(decision.announcement);
    }
  };

  const squarePressRef = useRef(handleSquarePress);
  useLayoutEffect(() => {
    squarePressRef.current = handleSquarePress;
  });
  const pressSquare = useCallback((square: Square) => squarePressRef.current(square), []);
  const boardKeyboardSquare = keyboardActive ? keyboardSquare : null;
  const pieceLayer = useMemo(
    () => (
      <GameBoardLayer
        animations={animations}
        disabled={boardCommandsLocked}
        game={game}
        keyboardSquare={boardKeyboardSquare}
        legalMoves={selection.legalMoves}
        onSquarePress={pressSquare}
        presentation={presentation}
        quality={settings.quality}
        selectedPieceId={selection.pieceId}
      />
    ),
    [
      animations,
      boardCommandsLocked,
      boardKeyboardSquare,
      game,
      pressSquare,
      presentation,
      selection.legalMoves,
      selection.pieceId,
      settings.quality,
    ],
  );

  const handleKeyboardBoardKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isKeyboardNavigationKey(event.key)) {
      event.preventDefault();
      const nextSquare = moveKeyboardCursor(keyboardSquare, event.key);
      setKeyboardSquare(nextSquare);
      setNotice(
        `${formatSquareCoordinate(nextSquare)}，${describeKeyboardSquare(game, nextSquare)}。`,
      );
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (boardCommandsLocked) {
      setNotice(
        onlineCommandsLocked
          ? "正在等待好友连接、准备或行动。"
          : computerOwnsTurn
            ? "电脑正在思考，请稍候。"
            : "上一步的动画还没播完，请稍候。",
      );
      return;
    }
    handleSquarePress(keyboardSquare);
  };

  const handleSettingsChange = (nextSettings: GameSettings) => {
    settingsRef.current = nextSettings;
    audio.setMix(audioMix(nextSettings));
    audio.setMuted(nextSettings.muted);
    if (!audioUnlocked && !nextSettings.muted && nextSettings.masterVolume > 0) void unlockAudio();
    setSettings(nextSettings);
    const storage = storageRef.current;
    if (!storage) {
      setStorageWarning("设置仅在当前页面有效；浏览器存储不可用。 ");
      return;
    }
    const result = saveGameSettings(storage, nextSettings);
    if (!result.ok) setStorageWarning(result.warning);
  };

  const confirmDetails =
    confirmation?.kind === "resign"
      ? {
          title: "确认认输？",
          description: `${sideLabel(confirmation.side)}认输后立即判负，且不能悔棋。`,
          label: "确认认输",
        }
      : confirmation?.kind === "restart"
        ? {
            title: "确认重新开局？",
            description:
              match.config.mode === "computer"
                ? "当前棋局会被清除，并重新掷骰决定你执红还是执黑。"
                : "当前棋局和它的备份会被清除，从初始局面重新开始。",
            label: "重新开局",
          }
        : {
            title: "覆盖当前棋局？",
            description: unsafeSavePresent
              ? "本地存档已损坏。确认后会用一局新棋覆盖它。"
              : "当前棋局和它的备份会被清除，从初始局面重新开始。",
            label: "开始新局",
          };

  const handleConfirm = () => {
    if (!confirmation) return;
    if (confirmation.kind === "resign") {
      const { revision: expectedRevision, side: resigningSide } = confirmation;
      setConfirmation(null);
      const current = matchRef.current;
      if (current.config.mode === "online") {
        if (current.revision !== expectedRevision || current.config.localSide !== resigningSide) {
          setNotice("棋局刚刚有变化，请重新确认是否认输。");
          return;
        }
        runOnlineAction(
          (session) => session.submitLocalResign(),
          "认输暂时发不出去，请等连接恢复或重新配对。",
          "好友直连已关闭，请返回菜单重新配对。",
        );
      } else {
        void applyCommand({ type: "resign", expectedRevision });
      }
      return;
    }
    if (confirmation.kind === "new-game") {
      if (confirmation.target.mode === "computer") {
        prepareComputerGame(confirmation.target.difficulty);
      } else if (confirmation.target.mode === "online") {
        setConfirmation(null);
        void beginOnlinePairing(confirmation.target.role, "new", null);
      } else {
        startLocalGame();
      }
      return;
    }
    if (matchRef.current.config.mode === "computer") {
      prepareComputerGame(matchRef.current.config.requestedDifficulty);
    } else if (matchRef.current.config.mode === "online") {
      setConfirmation(null);
      cancelOnlinePairing();
    } else {
      startLocalGame();
    }
  };

  const boardStatus =
    game.status.kind === "ended"
      ? formatGameOutcome(game)
      : `${sideLabel(game.sideToMove)}行动${game.status.check ? " · 将军" : ""}`;
  const preparedComputerMatch =
    phase === "menu"
      ? isFreshComputerMatch(match)
        ? match.config.mode === "computer"
          ? match.config
          : null
        : isFreshComputerMatch(resumableMatch) && resumableMatch.config.mode === "computer"
          ? resumableMatch.config
          : null
      : null;
  const hudPermissions = deriveGameHudPermissions(
    match,
    commandBusy,
    match.config.mode === "online"
      ? {
          peerOpen: onlineSnapshot?.peer.phase === "open",
          coordinatorPhase: onlineSnapshot?.coordinator?.phase ?? null,
          conflict: Boolean(
            onlineSnapshot?.error ||
            onlineSnapshot?.reconnectRequired ||
            onlineSnapshot?.coordinator?.error ||
            onlineSnapshot?.coordinator?.issue,
          ),
        }
      : undefined,
  );
  const undoLastMove = () => void applyCommand({ type: "undo", expectedRevision: game.revision });

  return (
    <div
      className="xiangqi-game-shell"
      data-audio-state={settings.muted ? "muted" : audioUnlocked ? "running" : "locked"}
      data-game-revision={game.revision}
      data-match-mode={match.config.mode}
      data-quality={settings.quality}
      data-reduced-motion={settings.reducedMotion ? "true" : "false"}
      data-human-side={
        match.config.mode === "computer"
          ? match.config.humanSide
          : match.config.mode === "online"
            ? match.config.localSide
            : undefined
      }
    >
      <div inert={confirmation ? true : undefined} aria-hidden={confirmation ? true : undefined}>
        {loading ? (
          <GameInitializationShell
            onContinue={() => void handleContinue()}
            onStart={() => launchNewGame({ mode: "local" })}
          />
        ) : (
          <BoardViewer
            animations={animations}
            audio={audio}
            sceneActive={phase === "playing" && !confirmation}
            overlay={
              phase === "menu" ? (
                onlineSetup ? (
                  <Suspense fallback={null}>
                    <SignalingWizard
                      busy={onlineSetup.busy}
                      error={onlineSetup.error}
                      role={onlineSetup.role}
                      snapshot={onlineSnapshot}
                      onCancel={cancelOnlinePairing}
                      onReady={handleOnlineReady}
                      onSubmitSignal={handleOnlineSignal}
                    />
                  </Suspense>
                ) : (
                  <GameMenu
                    animateMatchId={animateDieMatchId}
                    hasSave={Boolean(resumableMatch)}
                    key={preparedComputerMatch?.matchId ?? "new-match-menu"}
                    loading={false}
                    onConfirmComputer={() => {
                      void unlockAudio();
                      startPreparedComputerGame();
                    }}
                    onContinue={() => void handleContinue()}
                    onCreateOnline={() => launchNewGame({ mode: "online", role: "host" })}
                    onJoinOnline={() => launchNewGame({ mode: "online", role: "guest" })}
                    onRollComputer={(difficulty) => launchNewGame({ mode: "computer", difficulty })}
                    onStart={() => launchNewGame({ mode: "local" })}
                    onlineEnabled={ONLINE_RUNTIME_CONFIG.enabled}
                    preparedComputerMatch={preparedComputerMatch}
                    reducedMotion={settings.reducedMotion}
                    resumeMode={resumableMatch?.config.mode}
                    warning={storageWarning}
                  />
                )
              ) : (
                <>
                  <GameHud
                    game={game}
                    onlineStatus={
                      onlineSnapshot ? (
                        <Suspense fallback={null}>
                          <OnlineStatusCard
                            snapshot={onlineSnapshot}
                            onReconnect={cancelOnlinePairing}
                          />
                        </Suspense>
                      ) : undefined
                    }
                    opponent={
                      match.config.mode === "computer"
                        ? { config: match.config, computerOwnsTurn, snapshot: opponentSnapshot }
                        : undefined
                    }
                    onResign={() => {
                      if (match.config.mode === "online") {
                        setConfirmation({
                          kind: "resign",
                          revision: game.revision,
                          side: match.config.localSide,
                        });
                      } else if (
                        match.config.mode === "computer" &&
                        game.sideToMove !== match.config.humanSide
                      ) {
                        setNotice("只能在你的回合认输。");
                      } else {
                        setConfirmation({
                          kind: "resign",
                          revision: game.revision,
                          side: game.sideToMove,
                        });
                      }
                    }}
                    onRestart={() =>
                      match.config.mode === "online"
                        ? cancelOnlinePairing()
                        : setConfirmation({ kind: "restart" })
                    }
                    onUndo={undoLastMove}
                    onSettingsChange={handleSettingsChange}
                    onVolumePreview={(key, value) =>
                      audio.setMix(audioMix({ ...settingsRef.current, [key]: value }))
                    }
                    onSkip={() => presentation.skip("user-skip")}
                    permissions={hudPermissions}
                    presentationBusy={commandBusy}
                    restartLabel={match.config.mode === "online" ? "重新配对" : "重新开局"}
                    selectedMoveCount={selection.legalMoves.length}
                    settings={settings}
                    warning={storageWarning}
                  />
                  {game.status.kind === "playing" ? (
                    <KeyboardBoardControl
                      active={keyboardActive}
                      announcement={describeKeyboardSquare(game, keyboardSquare)}
                      controlRef={keyboardControlRef}
                      coordinate={formatSquareCoordinate(keyboardSquare)}
                      interactionLocked={boardCommandsLocked}
                      onBlur={() => setKeyboardActive(false)}
                      onFocus={() => setKeyboardActive(true)}
                      onKeyDown={handleKeyboardBoardKeyDown}
                    />
                  ) : null}
                  {game.status.kind === "ended" ? (
                    <GameOverPanel
                      canUndo={
                        match.config.mode === "local" &&
                        game.lastAction?.kind === "move" &&
                        !commandBusy
                      }
                      game={game}
                      onRestart={
                        match.config.mode === "online"
                          ? undefined
                          : () => setConfirmation({ kind: "restart" })
                      }
                      onUndo={undoLastMove}
                      onlineRematch={
                        match.config.mode === "online" && onlineSnapshot?.coordinator
                          ? {
                              supported: onlineSnapshot.coordinator.rematch.supported,
                              available:
                                onlineSnapshot.peer.phase === "open" &&
                                onlineSnapshot.coordinator.phase === "terminal",
                              status: onlineSnapshot.coordinator.rematch.status,
                              onRequest: () =>
                                runOnlineAction(
                                  (s) => s.requestRematch(),
                                  "暂时无法邀请再来一局，请检查连接状态。",
                                ),
                              onAccept: () =>
                                runOnlineAction(
                                  (s) => s.acceptRematch(),
                                  "未能接受重开邀请，请重新配对。",
                                ),
                              onDecline: () =>
                                runOnlineAction(
                                  (s) => s.declineRematch(),
                                  "未能发送拒绝响应，请检查连接状态。",
                                ),
                              onCancel: () =>
                                runOnlineAction(
                                  (s) => s.cancelRematch(),
                                  "未能取消邀请，请检查连接状态。",
                                ),
                              onReconnect: cancelOnlinePairing,
                            }
                          : undefined
                      }
                    />
                  ) : null}
                </>
              )
            }
            pieceLayer={pieceLayer}
            quality={settings.quality}
            presentation={presentation}
            reducedMotion={settings.reducedMotion}
            status={boardStatus}
            viewSide={viewSide}
            onViewSideChange={setViewSide}
          />
        )}
      </div>

      {confirmation ? (
        <ConfirmDialog
          confirmLabel={confirmDetails.label}
          description={confirmDetails.description}
          onCancel={() => setConfirmation(null)}
          onConfirm={handleConfirm}
          title={confirmDetails.title}
        />
      ) : null}

      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {notice}
      </p>
    </div>
  );
}
