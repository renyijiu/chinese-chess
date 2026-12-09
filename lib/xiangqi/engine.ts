import {
  POPULAR_RULESET_ID,
  XIANGQI_SCHEMA_VERSION,
  type Board,
  type CapturedPiece,
  type DispatchResult,
  type DomainEvent,
  type GameCommand,
  type GameState,
  type GameStatus,
  type MoveRecord,
  type Piece,
  type PositionState,
  type ReplayCommand,
  type Role,
  type Side,
  type Square,
} from "./types";

const FILE_COUNT = 9;
const RANK_COUNT = 10;
const BOARD_SIZE = FILE_COUNT * RANK_COUNT;

const ORTHO = [
  [0, 1],
  [1, 0],
  [0, -1],
  [-1, 0],
] as const;

const DIAG = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
] as const;

const ROLE_CODE: Record<Role, string> = {
  general: "G",
  advisor: "A",
  elephant: "E",
  chariot: "R",
  horse: "H",
  cannon: "C",
  soldier: "S",
};

const ROLE_LABELS: Record<Side, Record<Role, string>> = {
  red: {
    general: "帅",
    advisor: "仕",
    elephant: "相",
    chariot: "车",
    horse: "马",
    cannon: "炮",
    soldier: "兵",
  },
  black: {
    general: "将",
    advisor: "士",
    elephant: "象",
    chariot: "车",
    horse: "马",
    cannon: "炮",
    soldier: "卒",
  },
};

const inBounds = (f: number, r: number): boolean =>
  f >= 0 && f < FILE_COUNT && r >= 0 && r < RANK_COUNT;
const otherSide = (side: Side): Side => (side === "red" ? "black" : "red");
const cloneSquare = (square: Square): Square => ({ file: square.file, rank: square.rank });
const insidePalace = (side: Side, f: number, r: number): boolean =>
  f >= 3 && f <= 5 && (side === "red" ? r >= 0 && r <= 2 : r >= 7 && r <= 9);
const crossedRiver = (side: Side, rank: number): boolean =>
  side === "red" ? rank >= 5 : rank <= 4;

export function boardIndex(square: Square): number {
  return square.rank * FILE_COUNT + square.file;
}

export function isSquare(square: Square): boolean {
  return (
    Number.isInteger(square.file) &&
    Number.isInteger(square.rank) &&
    inBounds(square.file, square.rank)
  );
}

function pieceAt(board: Board, square: Square): Piece | null {
  return isSquare(square) ? (board[boardIndex(square)] ?? null) : null;
}

export function getPieceAt(state: Pick<GameState, "board">, square: Square): Piece | null {
  return pieceAt(state.board, square);
}

function createInitialBoard(): Board {
  const board: Array<Piece | null> = Array.from({ length: BOARD_SIZE }, () => null);
  const backRank: ReadonlyArray<Role> = [
    "chariot",
    "horse",
    "elephant",
    "advisor",
    "general",
    "advisor",
    "elephant",
    "horse",
    "chariot",
  ];

  for (const side of ["red", "black"] as const) {
    const homeRank = side === "red" ? 0 : 9;
    const cannonRank = side === "red" ? 2 : 7;
    const soldierRank = side === "red" ? 3 : 6;
    const counts: Partial<Record<Role, number>> = {};

    const put = (role: Role, ordinal: number, file: number, rank: number) => {
      board[rank * FILE_COUNT + file] = {
        id: `${side}:${role}:${ordinal}`,
        side,
        role,
        square: { file, rank },
      };
    };

    for (const [file, role] of backRank.entries()) {
      const ordinal = counts[role] ?? 0;
      counts[role] = ordinal + 1;
      put(role, ordinal, file, homeRank);
    }
    for (const [ordinal, file] of [1, 7].entries()) put("cannon", ordinal, file, cannonRank);
    for (const [ordinal, file] of [0, 2, 4, 6, 8].entries())
      put("soldier", ordinal, file, soldierRank);
  }
  return board;
}

export function getPositionKey(
  state: Pick<GameState, "board" | "sideToMove" | "rulesetId">,
): string {
  const cells = new Array<string>(BOARD_SIZE);
  for (let i = 0; i < BOARD_SIZE; i += 1) {
    const piece = state.board[i];
    cells[i] = piece ? `${piece.side === "red" ? "r" : "b"}${ROLE_CODE[piece.role]}` : "--";
  }
  return `${state.rulesetId}|${state.sideToMove}|${cells.join(".")}`;
}

export function createInitialGame(): GameState {
  const board = createInitialBoard();
  const initialKey = getPositionKey({ board, sideToMove: "red", rulesetId: POPULAR_RULESET_ID });
  return {
    schemaVersion: XIANGQI_SCHEMA_VERSION,
    rulesetId: POPULAR_RULESET_ID,
    initialPosition: "standard",
    board,
    sideToMove: "red",
    revision: 0,
    noCapturePlies: 0,
    history: [],
    repetitionCounts: { [initialKey]: 1 },
    status: { kind: "playing", check: null },
    lastAction: null,
    commandLog: [],
  };
}

function canLandAt(board: Board, side: Side, f: number, r: number): boolean {
  if (!inBounds(f, r)) return false;
  const occupant = board[r * FILE_COUNT + f];
  return !occupant || (occupant.side !== side && occupant.role !== "general");
}

function pseudoMoves(board: Board, piece: Piece): Square[] {
  const moves: Square[] = [];
  const { file: pf, rank: pr } = piece.square;
  const { side, role } = piece;
  const push = (f: number, r: number) => {
    if (canLandAt(board, side, f, r)) moves.push({ file: f, rank: r });
  };

  if (role === "chariot" || role === "cannon") {
    const cannon = role === "cannon";
    for (const [df, dr] of ORTHO) {
      let screened = false;
      for (let f = pf + df, r = pr + dr; inBounds(f, r); f += df, r += dr) {
        const occ = board[r * FILE_COUNT + f];
        if (!cannon) {
          if (!occ) {
            moves.push({ file: f, rank: r });
            continue;
          }
          if (occ.side !== side && occ.role !== "general") moves.push({ file: f, rank: r });
          break;
        }
        if (!screened) {
          if (!occ) moves.push({ file: f, rank: r });
          else screened = true;
        } else if (occ) {
          if (occ.side !== side && occ.role !== "general") moves.push({ file: f, rank: r });
          break;
        }
      }
    }
    return moves;
  }

  switch (role) {
    case "horse":
      for (const [df, dr] of DIAG) {
        if (inBounds(pf, pr + dr) && !board[(pr + dr) * FILE_COUNT + pf])
          push(pf + df, pr + dr * 2);
        if (inBounds(pf + df, pr) && !board[pr * FILE_COUNT + pf + df]) push(pf + df * 2, pr + dr);
      }
      return moves;
    case "elephant":
      for (const [df, dr] of DIAG) {
        const nr = pr + dr * 2;
        if (
          (side === "red" ? nr <= 4 : nr >= 5) &&
          inBounds(pf + df, pr + dr) &&
          !board[(pr + dr) * FILE_COUNT + pf + df]
        ) {
          push(pf + df * 2, nr);
        }
      }
      return moves;
    case "advisor":
      for (const [df, dr] of DIAG) if (insidePalace(side, pf + df, pr + dr)) push(pf + df, pr + dr);
      return moves;
    case "general":
      for (const [df, dr] of ORTHO)
        if (insidePalace(side, pf + df, pr + dr)) push(pf + df, pr + dr);
      return moves;
    case "soldier":
      push(pf, pr + (side === "red" ? 1 : -1));
      if (crossedRiver(side, pr)) {
        push(pf - 1, pr);
        push(pf + 1, pr);
      }
      return moves;
  }
}

function findGeneral(board: Board, side: Side): Piece | null {
  const homeRank = side === "red" ? 0 : 7;
  for (let rank = homeRank; rank < homeRank + 3; rank += 1) {
    for (let file = 3; file <= 5; file += 1) {
      const piece = board[rank * FILE_COUNT + file];
      if (piece?.role === "general" && piece.side === side) return piece;
    }
  }
  return board.find((piece) => piece?.side === side && piece.role === "general") ?? null;
}

function isInCheckOnBoard(board: Board, side: Side): boolean {
  const general = findGeneral(board, side);
  if (!general) return true;
  const { file: gf, rank: gr } = general.square;
  const enemy = otherSide(side);

  // Orthogonal rays: enemy chariot, flying general, or cannon behind one screen.
  for (const [df, dr] of ORTHO) {
    let screened = false;
    for (let f = gf + df, r = gr + dr; inBounds(f, r); f += df, r += dr) {
      const p = board[r * FILE_COUNT + f];
      if (!p) continue;
      if (!screened) {
        if (p.side === enemy) {
          if (p.role === "chariot") return true;
          if (
            p.role === "general" &&
            (df === 0 || (Math.abs(f - gf) + Math.abs(r - gr) === 1 && insidePalace(enemy, gf, gr)))
          ) {
            return true;
          }
        }
        screened = true;
      } else {
        if (p.side === enemy && p.role === "cannon") return true;
        break;
      }
    }
  }

  // Enemy soldiers: forward attack or sideways attack after crossing the river.
  const backRank = gr - (enemy === "red" ? 1 : -1);
  if (inBounds(gf, backRank)) {
    const p = board[backRank * FILE_COUNT + gf];
    if (p?.side === enemy && p.role === "soldier") return true;
  }
  if (crossedRiver(enemy, gr)) {
    for (const df of [-1, 1]) {
      const nf = gf + df;
      if (inBounds(nf, gr)) {
        const p = board[gr * FILE_COUNT + nf];
        if (p?.side === enemy && p.role === "soldier") return true;
      }
    }
  }

  // Enemy horses (legs lie on the four diagonal squares adjacent to the general).
  for (const [df, dr] of DIAG) {
    const lf = gf + df;
    const lr = gr + dr;
    if (!inBounds(lf, lr) || board[lr * FILE_COUNT + lf]) continue;
    for (const [hf, hr] of [
      [gf + df, gr + dr * 2],
      [gf + df * 2, gr + dr],
    ] as const) {
      if (inBounds(hf, hr)) {
        const p = board[hr * FILE_COUNT + hf];
        if (p?.side === enemy && p.role === "horse") return true;
      }
    }
  }

  // Synthetic fixture guard: general placed in enemy half could face enemy advisor/elephant.
  if (side === "red" ? gr >= 5 : gr <= 4) {
    const advOk = insidePalace(enemy, gf, gr);
    for (const [df, dr] of DIAG) {
      if (advOk && inBounds(gf + df, gr + dr)) {
        const p = board[(gr + dr) * FILE_COUNT + gf + df];
        if (p?.side === enemy && p.role === "advisor") return true;
      }
      const ef = gf + df * 2;
      const er = gr + dr * 2;
      if (inBounds(ef, er) && !board[(gr + dr) * FILE_COUNT + gf + df]) {
        const p = board[er * FILE_COUNT + ef];
        if (p?.side === enemy && p.role === "elephant") return true;
      }
    }
  }
  return false;
}

export function isInCheck(state: Pick<GameState, "board">, side: Side): boolean {
  return isInCheckOnBoard(state.board, side);
}

function movePiece(board: Board, piece: Piece, to: Square): Board {
  const next = [...board];
  next[boardIndex(piece.square)] = null;
  next[boardIndex(to)] = { ...piece, square: cloneSquare(to) };
  return next;
}

function moveWithoutSelfCheck(board: Board, piece: Piece, to: Square): Board | null {
  const next = movePiece(board, piece, to);
  return isInCheckOnBoard(next, piece.side) ? null : next;
}

export function getLegalMoves(state: GameState, pieceId: string): Square[] {
  if (state.status.kind !== "playing") return [];
  const piece = state.board.find((candidate) => candidate?.id === pieceId);
  if (!piece || piece.side !== state.sideToMove) return [];
  return pseudoMoves(state.board, piece).filter(
    (to) => moveWithoutSelfCheck(state.board, piece, to) !== null,
  );
}

function sideHasLegalMove(board: Board, side: Side): boolean {
  return board.some(
    (piece) =>
      piece?.side === side &&
      pseudoMoves(board, piece).some((to) => moveWithoutSelfCheck(board, piece, to) !== null),
  );
}

export function formatSquareCoordinate(square: Square): string {
  return `${String.fromCharCode(97 + square.file)}${square.rank}`;
}

function notation(piece: Piece, from: Square, to: Square): string {
  return `${piece.side === "red" ? "红" : "黑"}·${ROLE_LABELS[piece.side][piece.role]} ${formatSquareCoordinate(from)} → ${formatSquareCoordinate(to)}`;
}

function rejected(
  state: GameState,
  code:
    | "stale-revision"
    | "game-over"
    | "invalid-square"
    | "no-piece"
    | "not-your-turn"
    | "illegal-move"
    | "cannot-undo",
  message: string,
): DispatchResult {
  return { state, events: [], error: { code, message } };
}

const eventId = (revision: number, sequence: number): string => `${revision}:${sequence}`;

function replayCommand(command: GameCommand): ReplayCommand {
  if (command.type === "move") {
    return { type: "move", from: cloneSquare(command.from), to: cloneSquare(command.to) };
  }
  return command.type === "resign" && command.side
    ? { type: "resign", side: command.side }
    : { type: command.type };
}

function endedStatus(
  winner: Side | null,
  reason: Extract<GameStatus, { kind: "ended" }>["reason"],
): Extract<GameStatus, { kind: "ended" }> {
  return { kind: "ended", outcome: winner ? `${winner}-win` : "draw", winner, reason };
}

function advancePosition(
  state: PositionState,
  board: Board,
  captured: Piece | null,
  inCheck: boolean,
  layerRepetition = false,
): PositionState {
  const sideToMove = otherSide(state.sideToMove);
  const noCapturePlies = captured ? 0 : state.noCapturePlies + 1;
  const positionKey = getPositionKey({ board, sideToMove, rulesetId: state.rulesetId });
  const repetitionCount = (state.repetitionCounts[positionKey] ?? 0) + 1;
  let repetitionCounts: Readonly<Record<string, number>>;
  if (layerRepetition) {
    const layered = Object.create(state.repetitionCounts) as Record<string, number>;
    layered[positionKey] = repetitionCount;
    repetitionCounts = layered;
  } else {
    repetitionCounts = { ...state.repetitionCounts, [positionKey]: repetitionCount };
  }
  const status: GameStatus = !sideHasLegalMove(board, sideToMove)
    ? endedStatus(state.sideToMove, inCheck ? "checkmate" : "stalemate")
    : repetitionCount >= 3
      ? endedStatus(null, "repetition")
      : noCapturePlies >= 100
        ? endedStatus(null, "no-capture")
        : { kind: "playing", check: inCheck ? sideToMove : null };
  return {
    board,
    sideToMove,
    rulesetId: state.rulesetId,
    noCapturePlies,
    repetitionCounts,
    status,
  };
}

export function getLegalPositionMoves(
  state: PositionState,
  { layerRepetition = false }: { layerRepetition?: boolean } = {},
) {
  const moves: Array<{
    from: Square;
    to: Square;
    givesCheck: boolean;
    advance: () => PositionState;
  }> = [];
  if (state.status.kind !== "playing") return moves;
  const enemy = otherSide(state.sideToMove);
  for (const piece of state.board) {
    if (!piece || piece.side !== state.sideToMove) continue;
    for (const to of pseudoMoves(state.board, piece)) {
      const board = moveWithoutSelfCheck(state.board, piece, to);
      if (!board) continue;
      const captured = pieceAt(state.board, to);
      const givesCheck = isInCheckOnBoard(board, enemy);
      moves.push({
        from: piece.square,
        to,
        givesCheck,
        advance: () => advancePosition(state, board, captured, givesCheck, layerRepetition),
      });
    }
  }
  return moves;
}

function dispatchMove(
  state: GameState,
  command: Extract<GameCommand, { type: "move" }>,
): DispatchResult {
  if (state.status.kind === "ended")
    return rejected(state, "game-over", "The game has already ended.");
  if (!isSquare(command.from) || !isSquare(command.to)) {
    return rejected(state, "invalid-square", "Move coordinates must be on the 9 by 10 board.");
  }
  const piece = pieceAt(state.board, command.from);
  if (!piece) return rejected(state, "no-piece", "There is no piece on the source square.");
  if (piece.side !== state.sideToMove) {
    return rejected(
      state,
      "not-your-turn",
      "The selected piece does not belong to the side to move.",
    );
  }
  const nextBoard = pseudoMoves(state.board, piece).some(
    (sq) => sq.file === command.to.file && sq.rank === command.to.rank,
  )
    ? moveWithoutSelfCheck(state.board, piece, command.to)
    : null;
  if (!nextBoard) {
    return rejected(state, "illegal-move", "The destination is not legal for the selected piece.");
  }

  const target = pieceAt(state.board, command.to);
  if (target?.role === "general") {
    return rejected(
      state,
      "illegal-move",
      "Generals are never captured; mate ends the game first.",
    );
  }
  const captured: CapturedPiece | null = target
    ? { ...target, square: cloneSquare(target.square) }
    : null;
  const nextSide = otherSide(state.sideToMove);
  const nextRevision = state.revision + 1;
  const inCheck = isInCheckOnBoard(nextBoard, nextSide);
  const { noCapturePlies, repetitionCounts, status } = advancePosition(
    state,
    nextBoard,
    target,
    inCheck,
  );

  const move: MoveRecord = {
    revision: nextRevision,
    pieceId: piece.id,
    side: piece.side,
    role: piece.role,
    from: cloneSquare(command.from),
    to: cloneSquare(command.to),
    captured,
    notation: notation(piece, command.from, command.to),
    beforeNoCapturePlies: state.noCapturePlies,
    beforeRepetitionCounts: state.repetitionCounts,
    beforeStatus: state.status,
  };
  const nextState: GameState = {
    ...state,
    board: nextBoard,
    sideToMove: nextSide,
    revision: nextRevision,
    noCapturePlies,
    history: [...state.history, move],
    repetitionCounts,
    status,
    lastAction: { kind: "move", move },
    commandLog: [...state.commandLog, replayCommand(command)],
  };

  const events: DomainEvent[] = [
    { type: "MoveCommitted", revision: nextRevision, eventId: eventId(nextRevision, 0), move },
  ];
  if (captured) {
    events.push({
      type: "PieceCaptured",
      revision: nextRevision,
      eventId: eventId(nextRevision, events.length),
      piece: captured,
      byPieceId: piece.id,
    });
  }
  if (inCheck) {
    events.push({
      type: "CheckDeclared",
      revision: nextRevision,
      eventId: eventId(nextRevision, events.length),
      side: nextSide,
      byPieceId: piece.id,
    });
  }
  if (status.kind === "ended") {
    events.push({
      type: "GameEnded",
      revision: nextRevision,
      eventId: eventId(nextRevision, events.length),
      status,
    });
  }
  return { state: nextState, events };
}

function dispatchUndo(
  state: GameState,
  command: Extract<GameCommand, { type: "undo" }>,
): DispatchResult {
  if (state.lastAction?.kind !== "move") {
    return rejected(state, "cannot-undo", "Only the immediately preceding move can be undone.");
  }
  const move = state.history.at(-1);
  if (!move) return rejected(state, "cannot-undo", "There is no move to undo.");
  const movedPiece = pieceAt(state.board, move.to);
  if (!movedPiece || movedPiece.id !== move.pieceId) {
    return rejected(state, "cannot-undo", "The board no longer matches the move being undone.");
  }
  const board = [...state.board];
  board[boardIndex(move.to)] = move.captured
    ? { ...move.captured, square: cloneSquare(move.captured.square) }
    : null;
  board[boardIndex(move.from)] = { ...movedPiece, square: cloneSquare(move.from) };
  const revision = state.revision + 1;
  return {
    state: {
      ...state,
      board,
      sideToMove: move.side,
      revision,
      noCapturePlies: move.beforeNoCapturePlies,
      history: state.history.slice(0, -1),
      repetitionCounts: move.beforeRepetitionCounts,
      status: move.beforeStatus,
      lastAction: { kind: "undo", move },
      commandLog: [...state.commandLog, replayCommand(command)],
    },
    events: [{ type: "MoveUndone", revision, eventId: eventId(revision, 0), move }],
  };
}

function dispatchResign(
  state: GameState,
  command: Extract<GameCommand, { type: "resign" }>,
): DispatchResult {
  if (state.status.kind === "ended")
    return rejected(state, "game-over", "The game has already ended.");
  const resigningSide = command.side ?? state.sideToMove;
  const revision = state.revision + 1;
  const status = endedStatus(otherSide(resigningSide), "resignation");
  return {
    state: {
      ...state,
      revision,
      status,
      lastAction: { kind: "resign", side: resigningSide },
      commandLog: [...state.commandLog, replayCommand(command)],
    },
    events: [
      { type: "Resigned", revision, eventId: eventId(revision, 0), side: resigningSide },
      { type: "GameEnded", revision, eventId: eventId(revision, 1), status },
    ],
  };
}

export function dispatch(state: GameState, command: GameCommand): DispatchResult {
  if (command.expectedRevision !== state.revision) {
    return rejected(state, "stale-revision", "The command was created for an older game revision.");
  }
  switch (command.type) {
    case "move":
      return dispatchMove(state, command);
    case "undo":
      return dispatchUndo(state, command);
    case "resign":
      return dispatchResign(state, command);
  }
}
