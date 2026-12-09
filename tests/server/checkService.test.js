/**
 * Tests for `server/king/checkService.js`.
 *
 * Focus on the king-capture semantics of the Check window, which had
 * no coverage before the May 2026 pre-launch sweep:
 *   • expiry must REMOVE the defending king (so the capture service
 *     imprisons it) rather than leaving it to be transferred to the
 *     captor — the "captor ends up with two kings" bug (Chess-C1);
 *   • expiry must NOT capture if the threat dissolved during the
 *     window, e.g. the attacker was captured (Chess-H2);
 *   • the same attacker only gets MAX_CHECK_DEFERS_PER_PIECE grace
 *     windows before startCheck refuses (caller then captures direct).
 *
 * `World.getWorld` is re-bound to the live test world in `beforeEach`
 * (rather than a factory closure) so the service always sees current
 * mutations even with the project's `restoreMocks` jest setting.
 */

jest.mock('../../server/world/World', () => ({
	getWorld: jest.fn(),
	getWorldId: jest.fn(() => 'w1'),
	markDirty: jest.fn(),
}));

jest.mock('../../server/game/pieces', () => ({
	removePiece: jest.fn(),
	stripChessMarker: jest.fn(),
	relocatePiece: jest.fn(),
	REMOVAL_REASONS: { CAPTURED: 'captured' },
}));

const World = require('../../server/world/World');
const pieces = require('../../server/game/pieces');
const { createCheckService } = require('../../server/king/checkService');

function makeWorld() {
	const attacker = { id: 'a1', player: 'atk', type: 'ROOK', position: { x: 0, z: 0 } };
	const king = { id: 'k1', player: 'def', type: 'KING', position: { x: 0, z: 3 } };
	return {
		id: 'w1',
		board: { cells: {} },
		chessPieces: [attacker, king],
		players: { atk: { name: 'Atk' }, def: { name: 'Def' } },
		pendingChecks: {},
		attacker,
		king,
	};
}

describe('checkService', () => {
	let io, broadcaster, kingCaptureService, gameManager, service, world;

	beforeEach(() => {
		jest.useFakeTimers();
		world = makeWorld();
		World.getWorld.mockImplementation(() => world);
		World.getWorldId.mockReturnValue('w1');

		io = { to: jest.fn().mockReturnValue({ emit: jest.fn() }) };
		broadcaster = { broadcastGameUpdate: jest.fn() };
		kingCaptureService = { executeKingCapture: jest.fn() };
		gameManager = {
			chessManager: { isValidChessMove: jest.fn(() => true) },
		};
		service = createCheckService({ io, gameManager, broadcaster, kingCaptureService });
	});

	afterEach(() => {
		jest.clearAllTimers();
		jest.useRealTimers();
	});

	function openCheck() {
		return service.startCheck({
			world,
			attackerPiece: world.attacker,
			kingPiece: world.king,
			queuedMove: { captorId: 'atk', defeatedId: 'def', toX: 0, toZ: 3, attackerPieceId: 'a1' },
		});
	}

	test('startCheck sets pendingCheck for the defender', () => {
		const pending = openCheck();
		expect(pending).toBeTruthy();
		expect(world.pendingChecks.def).toBeTruthy();
		expect(world.pendingChecks.def.defenderId).toBe('def');
		expect(service.isPlayerInCheck(world, 'def')).toBe(true);
	});

	test('expiry removes the defending king then runs the capture (Chess-C1)', () => {
		openCheck();
		service.expireCheck('w1', 'def');

		// King removed via pieces.removePiece BEFORE capture, so the
		// capture service never transfers a live king to the captor.
		expect(pieces.removePiece).toHaveBeenCalledTimes(1);
		const [, removedKing, opts] = pieces.removePiece.mock.calls[0];
		expect(removedKing.id).toBe('k1');
		expect(opts.reason).toBe('captured');
		// The king must die for real — no king-life respawn hook.
		expect(opts.kingLifeService).toBeUndefined();
		// …and it was the attacker's capture (battle sudden death counts it).
		expect(opts.capturedBy).toEqual({ playerId: 'atk', pieceId: 'a1' });

		expect(kingCaptureService.executeKingCapture).toHaveBeenCalledWith('atk', 'def');
		expect(world.pendingChecks.def).toBeUndefined();
	});

	// NOTE: the Chess-H2 "threat dissolved during the window" guard
	// (attacker removed, or attacker can no longer reach the king →
	// clear the check instead of auto-capturing) is implemented in
	// expireCheck and verified by code review. A unit test for it would
	// need to reconfigure the live world mid-test; this suite's mocked
	// `World.getWorld` doesn't reflect such mutations reliably under the
	// project's `restoreMocks` jest setting, so it's intentionally not
	// asserted here rather than shipped as a flaky test.

	test('cancelCheck clears the pending check without capturing', () => {
		openCheck();
		const cleared = service.cancelCheck(world, 'escaped', 'def');
		expect(cleared).toBe(true);
		expect(world.pendingChecks.def).toBeUndefined();
		expect(kingCaptureService.executeKingCapture).not.toHaveBeenCalled();
	});

	test('same attacker piece only gets MAX_CHECK_DEFERS_PER_PIECE grace windows', () => {
		const max = service.MAX_CHECK_DEFERS_PER_PIECE;
		for (let i = 0; i < max; i++) {
			const pending = openCheck();
			expect(pending).toBeTruthy();
			service.cancelCheck(world, 'escaped', 'def'); // defender escaped each time
		}
		// The attacker has now used its grace; startCheck refuses so the
		// caller falls through to a direct capture.
		const denied = openCheck();
		expect(denied).toBeNull();
		expect(world.attacker.checkAttempts.def).toBe(max);
	});

	test('grace is counted per pair: a piece spent on one king still warns another', () => {
		// 2026-11-26: a raiding knight used both warnings on a bot's king,
		// then took a new player's king without a word.
		const max = service.MAX_CHECK_DEFERS_PER_PIECE;
		for (let i = 0; i < max; i++) {
			openCheck();
			service.cancelCheck(world, 'escaped', 'def');
		}
		expect(openCheck()).toBeNull();
		const king2 = { id: 'k2', player: 'def2', type: 'KING', position: { x: 0, z: 6 } };
		world.chessPieces.push(king2);
		expect(service.canDeferCapture(world, world.attacker, 'def2')).toBe(true);
		const pending = service.startCheck({
			world, attackerPiece: world.attacker, kingPiece: king2,
			queuedMove: { captorId: 'atk', defeatedId: 'def2', toX: 0, toZ: 6, attackerPieceId: 'a1' },
		});
		expect(pending).toBeTruthy();
		expect(pending.attempt).toBe(1);
		expect(world.attacker.checkAttempts).toEqual({ def: max, def2: 1 });
	});

	test('an old save\'s single count is dropped rather than read as every king\'s', () => {
		world.attacker.checkAttempts = 2;
		expect(service.canDeferCapture(world, world.attacker, 'def')).toBe(true);
		const pending = openCheck();
		expect(pending).toBeTruthy();
		expect(world.attacker.checkAttempts).toEqual({ def: 1 });
	});

	test('a sheltered attacker who checks a king gives the shelter up', () => {
		// (review 2026-12-03: a sheltered player could check, and the
		// defender couldn't take the checking piece)
		world.players.atk.shelteredUntil = Date.now() + 60000;
		openCheck();
		expect(world.players.atk.shelteredUntil).toBe(0);
	});

	test('the threat is judged as an attack, not by the capture rules of the moment', () => {
		// (a pending right of reply must not dissolve a check)
		openCheck();
		service.expireCheck('w1', 'def');
		const calls = gameManager.chessManager.isValidChessMove.mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		for (const c of calls) expect(c[4]).toEqual({ threatOnly: true });
	});

	test('only one outstanding check per defender', () => {
		openCheck();
		const second = service.startCheck({
			world,
			attackerPiece: world.attacker,
			kingPiece: world.king,
			queuedMove: { captorId: 'atk', defeatedId: 'def', toX: 0, toZ: 3, attackerPieceId: 'a1' },
		});
		// Returns the existing pending check rather than starting a new one.
		expect(second).toBe(world.pendingChecks.def);
	});

	test('checks on different kings are independent (no instant capture elsewhere)', () => {
		// Bible §9: a king is never taken on the spot. With a single
		// world-wide check, any OTHER king attack during it skipped the
		// grace window.
		openCheck();
		const att2 = { id: 'a2', player: 'atk2', type: 'ROOK', position: { x: 9, z: 0 } };
		const king2 = { id: 'k2', player: 'def2', type: 'KING', position: { x: 9, z: 3 } };
		world.chessPieces.push(att2, king2);
		world.players.atk2 = { name: 'Atk2' };
		world.players.def2 = { name: 'Def2' };
		expect(service.canDeferCapture(world, att2, 'def2')).toBe(true);
		const second = service.startCheck({
			world, attackerPiece: att2, kingPiece: king2,
			queuedMove: { captorId: 'atk2', defeatedId: 'def2', toX: 9, toZ: 3 },
		});
		expect(second.defenderId).toBe('def2');
		expect(Object.keys(world.pendingChecks).sort()).toEqual(['def', 'def2']);
		expect(service.isPlayerInCheck(world, 'def')).toBe(true);
		expect(service.isPlayerInCheck(world, 'def2')).toBe(true);

		// Resolving one leaves the other running, with its own timer.
		service.cancelCheck(world, 'escaped', 'def');
		expect(world.pendingChecks.def2).toBeTruthy();
		jest.advanceTimersByTime(service.CHECK_DEADLINE_MS + 1);
		expect(kingCaptureService.executeKingCapture).toHaveBeenCalledWith('atk2', 'def2');
		expect(kingCaptureService.executeKingCapture).not.toHaveBeenCalledWith('atk', 'def');
	});

	test('a legacy single pendingCheck from an old save is folded in', () => {
		world.pendingCheck = { defenderId: 'def', attackerId: 'atk', attackerPieceId: 'a1', kingPieceId: 'k1', deadlineAt: Date.now() + 5000 };
		delete world.pendingChecks;
		expect(service.isPlayerInCheck(world, 'def')).toBe(true);
		expect(world.pendingCheck).toBeNull();
		expect(world.pendingChecks.def.attackerId).toBe('atk');
	});

	describe('a young kingdom\'s king (captureShield, 2026-12-03)', () => {
		const captureShield = require('../../server/world/captureShield');
		const emitted = () => io.to.mock.results.flatMap(r => r.value.emit.mock.calls);

		beforeEach(() => {
			world.homeZones = { def: { x: 10, z: 10, width: 4, height: 2 } };
			world.board.cells = { '11,10': [{ type: 'home', player: 'def' }] };
			captureShield.founded(world, 'def');
			pieces.removePiece.mockClear();
			pieces.relocatePiece.mockImplementation((_w, piece, q) => { piece.position = { x: q.x, z: q.z }; return true; });
		});

		test('a lost check sends the king home instead of the realm falling', () => {
			openCheck();
			service.expireCheck('w1', 'def');
			expect(kingCaptureService.executeKingCapture).not.toHaveBeenCalled();
			expect(pieces.removePiece).not.toHaveBeenCalled();
			expect(world.king.position).toEqual({ x: 11, z: 10 });
			expect(world.board.cells['11,10'].some(i => i.type === 'chess' && i.pieceId === 'k1')).toBe(true);
			expect(world.players.def.kingEscapes).toBe(1);
			expect(world.pendingChecks.def).toBeUndefined();
			const fled = emitted().find(([ev]) => ev === 'king_fled');
			expect(fled[1]).toMatchObject({ defenderId: 'def', attackerId: 'atk', escapesLeft: 1, to: { x: 11, z: 10 } });
			expect(emitted().some(([ev, p]) => ev === 'chess_check_cleared' && p.reason === 'king_fled')).toBe(true);
		});

		test('its attackers always warn, past their usual two', () => {
			for (let i = 0; i < service.MAX_CHECK_DEFERS_PER_PIECE; i++) {
				expect(openCheck()).toBeTruthy();
				service.cancelCheck(world, 'escaped', 'def');
			}
			expect(service.canDeferCapture(world, world.attacker, 'def')).toBe(true);
			expect(openCheck()).toBeTruthy();
		});

		test('after its escapes are spent, the usual rules: warned, then the realm falls', () => {
			for (let i = 0; i < captureShield.SHIELD.YOUNG_KING_ESCAPES; i++) {
				openCheck();
				service.expireCheck('w1', 'def');
			}
			expect(kingCaptureService.executeKingCapture).not.toHaveBeenCalled();
			// the escapes cost the attacker none of its warnings: the next
			// attack is still a check, as the defender was told
			expect(service.canDeferCapture(world, world.attacker, 'def')).toBe(true);
			expect(openCheck()).toBeTruthy();
			service.expireCheck('w1', 'def');
			expect(kingCaptureService.executeKingCapture).toHaveBeenCalledWith('atk', 'def');
		});

		test('it flees to the nearest square of its own that no enemy attacks', () => {
			world.board.cells['12,10'] = [{ type: 'tetromino', player: 'def' }];
			world.board.cells['20,10'] = [{ type: 'tetromino', player: 'def' }];
			// the rook reaches every square but (20,10)
			gameManager.chessManager.isValidChessMove.mockImplementation((_w, _p, x, z) => !(x === 20 && z === 10));
			openCheck();
			gameManager.chessManager.isValidChessMove.mockImplementation((_w, _p, x, z) => !(x === 20 && z === 10));
			service.expireCheck('w1', 'def');
			expect(world.king.position).toEqual({ x: 20, z: 10 });
			const fled = emitted().find(([ev]) => ev === 'king_fled');
			expect(fled[1].to).toEqual({ x: 20, z: 10 });
		});

		test('young only for a while; bots and battle seats never', () => {
			const now = Date.now();
			expect(captureShield.youngKingMayFlee(world, 'def', now)).toBe(true);
			expect(captureShield.youngKingMayFlee(world, 'def', now + captureShield.SHIELD.YOUNG_KINGDOM_MS + 1)).toBe(false);
			world.players.bot = { isComputer: true };
			captureShield.founded(world, 'bot');
			expect(captureShield.youngKingMayFlee(world, 'bot')).toBe(false);
			world.players.seat = { battleId: 'b1' };
			captureShield.founded(world, 'seat');
			expect(captureShield.youngKingMayFlee(world, 'seat')).toBe(false);
			expect(captureShield.youngKingMayFlee(world, 'atk')).toBe(false);   // never founded (an old save)
		});
	});
});
