/**
 * Checks that no longer stand, and the ways round a check (2026-12-03 bug
 * hunt). Each case drives the real chess handler and check service:
 *
 *   • only the CHECKING piece may be taken outright by a player in check;
 *     any other king they attack is a check of its own (an open check, even
 *     a stale one, used to let them take a neighbour's realm on the spot);
 *   • a check whose piece is lost, changes hands, or whose owner falls is
 *     cancelled within a second, and never hands a realm to the fallen;
 *   • a check follows its players through sign-in (World.reassignPlayerId);
 *   • no pausing out of a check, and a pause doesn't hide a king from one;
 *   • no castling out of check;
 *   • a bot escapes only with pieces a human could move.
 */
const path = require('path');
const R = (...p) => require(path.join('..', '..', 'server', ...p));
const World = R('world', 'World');
const BoardManager = R('game', 'BoardManager');
const IslandManager = R('game', 'IslandManager');
const ChessManager = R('game', 'ChessManager');
const TetrominoManager = R('game', 'TetrominoManager');
const pieces = R('game', 'pieces');
const captureShield = R('world', 'captureShield');
const { registerChessHandlers } = R('sockets', 'chess');
const { createCheckService } = R('king', 'checkService');
const { createKingCaptureService } = R('king', 'capture');

function fakeSocket() {
	const handlers = new Map();
	return {
		id: 's', emitted: [],
		on(e, h) { handlers.set(e, h); },
		emit(e, p) { this.emitted.push({ e, p }); },
		to() { return { emit() {} }; },
		trigger(e, d, cb) { return handlers.get(e)(d, cb); },
	};
}
function fakeIo() {
	const emitted = [];
	return { emitted, to() { return { emit(event, payload) { emitted.push({ event, payload }); } }; } };
}
const broadcaster = { broadcastGameUpdate() {}, emitFullStateTo() {}, emitCapturedBasket() {}, emitToPlayer() {} };
const integrityService = { runIslandIntegrityPass() { return { changed: false }; } };

function place(world, id, type, player, x, z) {
	const piece = { id, type, player, position: { x, z }, hasMoved: true, moveCount: 1, orientation: 0 };
	world.chessPieces.push(piece);
	const key = `${x},${z}`;
	world.board.cells[key] = world.board.cells[key] || [{ type: 'tetromino', player }];
	world.board.cells[key].push({ type: 'chess', player, pieceId: id, pieceType: type.toLowerCase() });
	return piece;
}
function ground(world, player, x0, x1, z0, z1) {
	for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
		world.board.cells[`${x},${z}`] = world.board.cells[`${x},${z}`] || [{ type: 'tetromino', player }];
	}
}

let boardManager, islandManager, chessManager, io, gameManager;
beforeEach(() => {
	jest.useFakeTimers();
	World.resetWorld({ id: 'global_game' });
	boardManager = new BoardManager();
	islandManager = new IslandManager();
	chessManager = new ChessManager(boardManager, islandManager);
	io = fakeIo();
	gameManager = { boardManager, islandManager, chessManager, tetrominoManager: new TetrominoManager(boardManager, islandManager) };
	for (const id of ['p1', 'p2', 'p3']) World.upsertPlayer(id, { color: 1, name: id });
});
afterEach(() => { jest.useRealTimers(); });

function services() {
	const kingCaptureService = createKingCaptureService({ io, gameManager, broadcaster });
	const checkService = createCheckService({ io, gameManager, broadcaster, kingCaptureService });
	return { kingCaptureService, checkService };
}
function ctxFor(playerId, extra) {
	const socket = fakeSocket();
	registerChessHandlers(socket, {
		playerId, io, gameManager, broadcaster, integrityService,
		spectatorRegistry: { broadcastUpdate() {} }, activityLog: null, ...extra,
	});
	return socket;
}


test('a player in check attacking an unrelated (young) king opens a check on it, even with their own check stale', () => {
	const world = World.getWorld();
	ground(world, 'p2', 0, 6, 0, 6);
	ground(world, 'p3', 5, 5, 7, 12);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const p1Knight = place(world, 'p1-N', 'KNIGHT', 'p1', 1, 2);
	place(world, 'p2-R', 'ROOK', 'p2', 5, 5);
	place(world, 'p3-K', 'KING', 'p3', 5, 10);
	captureShield.founded(world, 'p3');
	const { checkService, kingCaptureService } = services();
	expect(checkService.startCheck({ world, attackerPiece: p1Knight, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } })).toBeTruthy();
	pieces.removePiece(world, p1Knight, { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER, silent: true });

	const socket = ctxFor('p2', { checkService, kingCaptureService });
	let ack = null;
	socket.trigger('chess_move', { pieceId: 'p2-R', targetPosition: { x: 5, z: 10 } }, (r) => { ack = r; });
	expect(ack.check).toBe(true);
	expect(World.getPlayer('p3').eliminated).toBeFalsy();
	expect(world.chessPieces.find(p => p.id === 'p3-K')).toBeTruthy();
	checkService.reset();
});

test('a king stepping out of check onto another king does not take that realm outright', () => {
	const world = World.getWorld();
	ground(world, 'p2', -1, 3, -1, 3);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const knight = place(world, 'p1-N', 'KNIGHT', 'p1', 2, 1);
	place(world, 'p3-K', 'KING', 'p3', 0, 1);
	captureShield.founded(world, 'p3');
	const { checkService, kingCaptureService } = services();
	checkService.startCheck({ world, attackerPiece: knight, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	const socket = ctxFor('p2', { checkService, kingCaptureService });
	socket.trigger('chess_move', { pieceId: 'p2-K', targetPosition: { x: 0, z: 1 } }, () => {});
	expect(World.getPlayer('p3').eliminated).toBeFalsy();
	expect(world.chessPieces.find(p => p.id === 'p3-K')).toBeTruthy();
	checkService.reset();
});

test('a check whose checking piece is lost is cancelled within a second', () => {
	const world = World.getWorld();
	ground(world, 'p2', 0, 4, 0, 4);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const knight = place(world, 'p1-N', 'KNIGHT', 'p1', 1, 2);
	const { checkService } = services();
	checkService.startCheck({ world, attackerPiece: knight, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	pieces.removePiece(world, knight, { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER, silent: true });
	jest.advanceTimersByTime(1100);
	expect(checkService.isPlayerInCheck(world, 'p2')).toBe(false);
	const cleared = io.emitted.find(e => e.event === 'chess_check_cleared');
	expect(cleared.payload).toMatchObject({ defenderId: 'p2', reason: 'attacker_gone' });
	checkService.reset();
});

test('when the attacker falls mid-check, the check is lifted and nothing goes to the fallen', () => {
	const world = World.getWorld();
	ground(world, 'p2', 0, 4, 0, 4);
	ground(world, 'p3', 20, 22, 0, 2);
	ground(world, 'p1', 10, 12, 0, 2);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	place(world, 'p2-P', 'PAWN', 'p2', 4, 4);
	const p1Rook = place(world, 'p1-R', 'ROOK', 'p1', 0, 4);
	place(world, 'p1-K', 'KING', 'p1', 11, 1);
	place(world, 'p3-K', 'KING', 'p3', 21, 1);
	const { checkService, kingCaptureService } = services();
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	pieces.removePiece(world, world.chessPieces.find(p => p.id === 'p1-K'), { reason: 'captured', silent: true });
	kingCaptureService.executeKingCapture('p3', 'p1');
	expect(p1Rook.player).toBe('p3');

	jest.advanceTimersByTime(1100);
	expect(checkService.isPlayerInCheck(world, 'p2')).toBe(false);
	// p3 may now use the rook it inherited
	const s3 = ctxFor('p3', { checkService, kingCaptureService });
	let ack = null;
	s3.trigger('chess_move', { pieceId: 'p1-R', targetPosition: { x: 0, z: 3 } }, (r) => { ack = r; });
	expect(ack.reason).not.toBe('attacker_locked');

	jest.advanceTimersByTime(checkService.CHECK_DEADLINE_MS);
	expect(World.getPlayer('p2').eliminated).toBeFalsy();
	expect(world.chessPieces.find(p => p.id === 'p2-P').player).toBe('p2');
	checkService.reset();
});

test('a check follows its attacker and defender through sign-in', () => {
	const world = World.getWorld();
	ground(world, 'p2', 0, 4, 0, 4);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	place(world, 'p2-P', 'PAWN', 'p2', 4, 4);
	const p1Rook = place(world, 'p1-R', 'ROOK', 'p1', 0, 4);
	const { checkService } = services();
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	expect(p1Rook.checkAttempts).toEqual({ p2: 1 });
	expect(World.reassignPlayerId('p1', 'acct-1')).toBe(true);
	expect(World.reassignPlayerId('p2', 'acct-2')).toBe(true);
	expect(checkService.isPlayerInCheck(world, 'acct-2')).toBe(true);
	expect(p1Rook.checkAttempts).toEqual({ 'acct-2': 1 });

	jest.advanceTimersByTime(1100);   // (the sweep keeps it: it still stands)
	expect(checkService.isPlayerInCheck(world, 'acct-2')).toBe(true);
	jest.advanceTimersByTime(checkService.CHECK_DEADLINE_MS);
	expect(World.getPlayer('acct-2').eliminated).toBe(true);
	expect(world.chessPieces.find(p => p.id === 'p2-P').player).toBe('acct-1');
	checkService.reset();
});

test('an answered check\'s old timer never ends a later check early', () => {
	const world = World.getWorld();
	ground(world, 'p2', -2, 4, -2, 4);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const p1Rook = place(world, 'p1-R', 'ROOK', 'p1', 0, 4);
	const { checkService } = services();
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	World.reassignPlayerId('p2', 'acct-2');            // the timer was filed under p2
	checkService.cancelCheck(world, 'escaped', 'acct-2');
	jest.advanceTimersByTime(checkService.CHECK_DEADLINE_MS - 5000);
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	jest.advanceTimersByTime(6000);                    // the first check's deadline passes
	expect(checkService.isPlayerInCheck(world, 'acct-2')).toBe(true);
	expect(World.getPlayer('acct-2').eliminated).toBeFalsy();
	checkService.reset();
});

test('no pausing while in check; a paused king is still threatened', () => {
	const { createPauseService } = R('world', 'pause');
	const world = World.getWorld();
	ground(world, 'p2', 0, 4, 0, 4);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const p1Rook = place(world, 'p1-R', 'ROOK', 'p1', 0, 4);
	const { checkService } = services();
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	const pauseService = createPauseService({});
	expect(pauseService.pause('p2')).toMatchObject({ ok: false, error: 'in_check' });

	World.getPlayer('p2').paused = true;
	expect(chessManager.isValidChessMove(world, p1Rook, 0, 0, { threatOnly: true })).toBe(true);
	expect(chessManager.isValidChessMove(world, p1Rook, 0, 0)).toBe(false);   // (but can't be taken while paused)
	checkService.reset();
});

test('no castling out of check', () => {
	const world = World.getWorld();
	ground(world, 'p2', -1, 7, -1, 3);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	p2King.hasMoved = false;
	const p2Rook = place(world, 'p2-R', 'ROOK', 'p2', 3, 0);
	p2Rook.hasMoved = false;
	const knight = place(world, 'p1-N', 'KNIGHT', 'p1', 2, 1);
	place(world, 'p1-R', 'ROOK', 'p1', 6, 0);
	const { checkService, kingCaptureService } = services();
	checkService.startCheck({ world, attackerPiece: knight, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	const socket = ctxFor('p2', { checkService, kingCaptureService });
	let ack = null;
	socket.trigger('chess_move', { pieceId: 'p2-K', targetPosition: { x: 2, z: 0 } }, (r) => { ack = r; });
	expect(ack).toMatchObject({ success: false, reason: 'check_not_escaped', error: 'You cannot castle out of check.' });
	expect(p2King.position).toEqual({ x: 0, z: 0 });
	expect(checkService.isPlayerInCheck(world, 'p2')).toBe(true);
	checkService.reset();
});

test('a bot does not escape with a piece committed to its own check', () => {
	const { createAiActions } = R('ai', 'actions');
	World.upsertPlayer('p2', { isComputer: true });
	const world = World.getWorld();
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const knight = place(world, 'p1-N', 'KNIGHT', 'p1', 1, 2);
	const rook = place(world, 'p2-R', 'ROOK', 'p2', 1, 5);
	ground(world, 'p2', 1, 1, 3, 4);
	ground(world, 'p2', 2, 3, 5, 5);
	const p3King = place(world, 'p3-K', 'KING', 'p3', 4, 5);
	const { checkService, kingCaptureService } = services();
	checkService.startCheck({ world, attackerPiece: rook, kingPiece: p3King, queuedMove: { toX: 4, toZ: 5 } });
	checkService.startCheck({ world, attackerPiece: knight, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	const ai = createAiActions({ io, gameManager, broadcaster, integrityService, spectatorRegistry: { broadcastUpdate() {} }, lineClearService: {} });
	expect(ai.performCheckEscape('p2', checkService, kingCaptureService)).toBe(false);
	expect(rook.position).toEqual({ x: 1, z: 5 });
	checkService.reset();
});

test('a check begun on a young king lets it flee even if the deadline falls after its youth', () => {
	const world = World.getWorld();
	ground(world, 'p2', -3, 6, -3, 6);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const p1Rook = place(world, 'p1-R', 'ROOK', 'p1', 0, 4);
	captureShield.founded(world, 'p2', Date.now() - captureShield.SHIELD.YOUNG_KINGDOM_MS + 5000);
	const { checkService } = services();
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	jest.advanceTimersByTime(checkService.CHECK_DEADLINE_MS + 10);
	expect(World.getPlayer('p2').eliminated).toBeFalsy();
	expect(world.chessPieces.find(p => p.id === 'p2-K')).toBeTruthy();
	expect(io.emitted.some(e => e.event === 'king_fled')).toBe(true);
	checkService.reset();
});

test('a bot in check escapes: takes the checking piece, or steps its king away', () => {
	const { createAiActions } = R('ai', 'actions');
	World.upsertPlayer('p2', { isComputer: true });
	const world = World.getWorld();
	ground(world, 'p2', -2, 4, -2, 4);
	const p2King = place(world, 'p2-K', 'KING', 'p2', 0, 0);
	const p1Rook = place(world, 'p1-R', 'ROOK', 'p1', 0, 4);
	place(world, 'p2-B', 'BISHOP', 'p2', 2, 2);   // on a diagonal with the rook: it may take it
	const { checkService, kingCaptureService } = services();
	checkService.startCheck({ world, attackerPiece: p1Rook, kingPiece: p2King, queuedMove: { toX: 0, toZ: 0 } });
	const ai = createAiActions({ io, gameManager, broadcaster, integrityService, spectatorRegistry: { broadcastUpdate() {} }, lineClearService: {} });
	expect(ai.performCheckEscape('p2', checkService, kingCaptureService)).toBe(true);
	expect(checkService.isPlayerInCheck(world, 'p2')).toBe(false);
	const rookAlive = world.chessPieces.some(p => p.id === 'p1-R');
	const kingMoved = p2King.position.x !== 0 || p2King.position.z !== 0;
	expect(!rookAlive || kingMoved).toBe(true);
	expect(chessManager.isValidChessMove(world, world.chessPieces.find(p => p.id === 'p1-R') || p1Rook,
		p2King.position.x, p2King.position.z, { threatOnly: true }) && rookAlive).toBe(false);
	checkService.reset();
});
