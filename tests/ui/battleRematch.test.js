/**
 * @jest-environment jsdom
 *
 * Rematch (and every other switch of the local identity) drops the piece
 * in hand. 2026-12-09 playtest: "Hitting Rematch.. there is no board or
 * cells or anything but the sea". The last battle's falling tetromino
 * stayed in gameState: it hovered over the OLD arena, the new seat never
 * got a piece (spawns only happen with nothing in hand), and the
 * home-view camera "pans halfway toward a piece still waiting to fall",
 * so it parked over open sea between the two arenas.
 */

const mockListeners = {};
let mockSocket;
const mockPlayerId = 'real-player-1';

jest.mock('../../public/js/utils/networkManager.js', () => ({
	getSocket: jest.fn(() => mockSocket),
	getPlayerId: jest.fn(() => mockPlayerId),
	getGameId: jest.fn(() => 'global_game'),
	ensureConnected: jest.fn(() => Promise.resolve(true)),
	on: jest.fn((eventType, handler) => {
		mockListeners[eventType] = mockListeners[eventType] || [];
		mockListeners[eventType].push(handler);
	}),
}));
jest.mock('../../public/js/showToastMessage.js', () => ({ showToastMessage: jest.fn() }));
jest.mock('../../public/js/audio/soundManager.js', () => ({ playSound: jest.fn() }));
jest.mock('../../public/js/paintings/index.js', () => ({ paintingEvent: jest.fn(), startPaintings: jest.fn() }));

import { dropPieceInHand } from '../../public/js/battle/pieceInHand.js';

let socketResponses;
function emitServerEvent(eventType, payload) {
	for (const handler of mockListeners[eventType] || []) handler(payload);
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };

function battle(id, overrides = {}) {
	return {
		id, code: `C${id.toUpperCase()}`, status: 'active', mode: 'quick', edition: 'standard',
		centre: { x: 2000, z: 2000 }, playRadius: 14, seatCount: 2, hostId: mockPlayerId, botDifficulty: 'auto',
		seats: [
			{ seatId: `battle-${id}-s0`, index: 0, isAi: false, name: 'Me', controlledBy: mockPlayerId },
			{ seatId: `battle-${id}-s1`, index: 1, isAi: true, name: 'Bot', controlledBy: null },
		],
		...overrides,
	};
}

const finished = (b, winnerSeatId) => ({
	battle: { ...b, status: 'finished', winnerSeatId },
	results: { reason: 'elimination', durationMs: 60000, standings: [
		{ seatId: b.seats[1].seatId, name: 'Bot', place: 1, alive: true },
		{ seatId: b.seats[0].seatId, name: 'Me', place: 2, alive: false, knockedOutBy: 'the sea' },
	] },
});

/** A piece falling over the given arena, with a chess piece selected. */
function holdPiece(gameState, x, z) {
	gameState.currentTetromino = { type: 'T', shape: [[1, 1, 1]], position: { x, z }, heightAboveBoard: 10 };
	gameState.currentTetrominoShapeGroup = { children: [] };
	gameState.selectedChessPiece = { id: 'p1' };
	gameState.validMoves = [{ x: 1, z: 1 }];
	gameState.processingMove = true;
}

describe('Rematch starts clean', () => {
	let battleMode;
	let gameState;

	function boot() {
		jest.resetModules();
		for (const k of Object.keys(mockListeners)) delete mockListeners[k];
		document.body.innerHTML = '';
		socketResponses = { battle_state: { success: true, battles: [] } };
		mockSocket = {
			emit: jest.fn((event, data, cb) => {
				const r = socketResponses[event];
				if (typeof cb === 'function') cb(typeof r === 'function' ? r(data) : (r || { success: true }));
			}),
		};
		gameState = { localPlayerId: mockPlayerId, activeBattle: null };
		window.gameCore = {
			isWorldEntered: jest.fn(() => false),
			startBattleSession: jest.fn(),
			showWelcomeOverview: jest.fn(),
			flyToPlayerKing: jest.fn(() => true),
			dropPieceForIdentitySwitch: jest.fn(() => dropPieceInHand(gameState)),
		};
		battleMode = require('../../public/js/battle/battleMode.js');
		battleMode.initBattleMode(gameState);
	}

	const resultsCard = () => document.getElementById('tetches-battle-results');
	const button = (re) => [...document.querySelectorAll('button')].find(b => re.test(b.textContent));

	/** The server answers the rematch's create + start with this battle. */
	function serveRematch(next) {
		socketResponses.battle_create = { success: true, battle: { ...next, status: 'lobby' } };
		socketResponses.battle_start = { success: true, battle: next };
	}

	afterEach(() => { delete window.gameCore; });

	test('the end card drops the battle\'s piece; Rematch adopts the new seat with nothing in hand', async () => {
		boot();
		const first = battle('b1');
		emitServerEvent('battle_started', { battle: first });
		expect(gameState.localPlayerId).toBe('battle-b1-s0');
		holdPiece(gameState, 2001, 1996);

		emitServerEvent('battle_finished', finished(first, 'battle-b1-s1'));
		expect(gameState.activeBattle).toBeNull();
		expect(gameState.currentTetromino).toBeNull();
		expect(window.gameCore.dropPieceForIdentitySwitch).toHaveBeenCalled();
		expect(resultsCard().dataset.outcome).toBe('defeat');

		// Behind the card the world identity may get a piece of its own.
		holdPiece(gameState, 33, 118);
		const second = battle('b2', { centre: { x: 2064, z: 2000 } });
		serveRematch(second);
		button(/Rematch/).click();
		await settle();

		expect(resultsCard()).toBeNull();
		expect(gameState.activeBattle?.id).toBe('b2');
		expect(gameState.activeBattle.centre).toEqual({ x: 2064, z: 2000 });
		expect(gameState.localPlayerId).toBe('battle-b2-s0');
		expect(gameState.currentTetromino).toBeNull();
		expect(gameState.currentTetrominoShapeGroup).toBeNull();
		expect(gameState.selectedChessPiece).toBeNull();
		expect(gameState.processingMove).toBe(false);
		expect(gameState.turnPhase).toBe('tetris');
	});

	test('Rematch twice in a row, the second after a win', async () => {
		boot();
		const first = battle('b1');
		emitServerEvent('battle_started', { battle: first });
		holdPiece(gameState, 2001, 1996);
		emitServerEvent('battle_finished', finished(first, 'battle-b1-s1'));

		const second = battle('b2', { centre: { x: 2064, z: 2000 } });
		serveRematch(second);
		button(/Rematch/).click();
		await settle();
		expect(gameState.localPlayerId).toBe('battle-b2-s0');
		// The new seat's piece spawns over the new arena…
		holdPiece(gameState, 2065, 1996);

		// …and this time we win.
		emitServerEvent('battle_finished', finished(second, 'battle-b2-s0'));
		expect(resultsCard().dataset.outcome).toBe('victory');
		expect(gameState.currentTetromino).toBeNull();

		const third = battle('b3');
		serveRematch(third);
		button(/Rematch/).click();
		await settle();
		expect(gameState.activeBattle?.id).toBe('b3');
		expect(gameState.localPlayerId).toBe('battle-b3-s0');
		expect(gameState.currentTetromino).toBeNull();
	});

	test('a world player taking a seat leaves the world piece behind, and comes home without the battle one', async () => {
		boot();
		window.gameCore.isWorldEntered.mockReturnValue(true);
		holdPiece(gameState, 46, 94);  // the kingdom's piece
		const first = battle('b1');
		emitServerEvent('battle_started', { battle: first });
		expect(gameState.localPlayerId).toBe('battle-b1-s0');
		expect(gameState.currentTetromino).toBeNull();

		holdPiece(gameState, 2001, 1996);
		emitServerEvent('battle_finished', finished(first, 'battle-b1-s1'));
		button(/Back to my kingdom/).click();
		await settle();
		expect(gameState.localPlayerId).toBe(mockPlayerId);
		expect(gameState.activeBattle).toBeNull();
		expect(gameState.currentTetromino).toBeNull();
	});

	test('the same seat adopted twice (push + ack) keeps the piece it already has', () => {
		boot();
		const first = battle('b1');
		emitServerEvent('battle_started', { battle: first });
		holdPiece(gameState, 2001, 1996);
		emitServerEvent('battle_started', { battle: first });
		expect(gameState.currentTetromino?.position).toEqual({ x: 2001, z: 1996 });
	});

	test('without gameCore\'s scene hook (lite mode) the state is still cleared', async () => {
		boot();
		delete window.gameCore.dropPieceForIdentitySwitch;
		const first = battle('b1');
		emitServerEvent('battle_started', { battle: first });
		holdPiece(gameState, 2001, 1996);
		emitServerEvent('battle_finished', finished(first, 'battle-b1-s1'));
		expect(gameState.currentTetromino).toBeNull();
	});

	// Quick deals 10 pieces and Tide 16 unless a battle chose its own: a
	// rematch keeps a chosen army, and otherwise lets the mode decide.
	test.each([
		['no army chosen: the new battle follows its mode', { army: 'five', armyChosen: false }, undefined],
		['a chosen army carries over', { army: 'half', armyChosen: true }, 'half'],
		['a battle from before armies: the mode decides', {}, undefined],
	])('%s', async (_label, armyFields, sent) => {
		boot();
		const first = battle('b1', armyFields);
		emitServerEvent('battle_started', { battle: first });
		emitServerEvent('battle_finished', finished(first, 'battle-b1-s1'));
		serveRematch(battle('b2', { centre: { x: 2064, z: 2000 } }));
		button(/Rematch/).click();
		await settle();
		const create = mockSocket.emit.mock.calls.find(c => c[0] === 'battle_create');
		expect(create[1].mode).toBe('quick');
		expect(create[1].army).toBe(sent);
		expect('army' in create[1]).toBe(sent !== undefined);
	});
});

describe('dropPieceInHand', () => {
	test('runs every clean-up hook, clears the state and says whether a piece was held', () => {
		const calls = [];
		const hook = name => () => calls.push(name);
		const gameState = {};
		holdPiece(gameState, 1, 2);
		gameState.ghostTetromino = {};
		const deps = {
			cleanupCurrentTetromino: hook('tetromino'),
			cleanupGhostPiece: hook('ghost'),
			clearChessSelection: hook('selection'),
			cancelSkipChessTimer: hook('skipChess'),
			cancelSkipDropTimer: hook('skipDrop'),
		};
		expect(dropPieceInHand(gameState, deps)).toBe(true);
		expect(calls).toEqual(['tetromino', 'ghost', 'selection', 'skipChess', 'skipDrop']);
		expect(gameState).toMatchObject({
			currentTetromino: null, currentTetrominoShapeGroup: null, ghostTetromino: null,
			selectedChessPiece: null, validMoves: [], processingMove: false,
		});
		expect(dropPieceInHand(gameState, deps)).toBe(false);
	});

	test('a hook that throws does not stop the rest', () => {
		const gameState = {};
		holdPiece(gameState, 1, 2);
		const later = jest.fn();
		dropPieceInHand(gameState, { cleanupCurrentTetromino: () => { throw new Error('no scene'); }, cancelSkipDropTimer: later });
		expect(later).toHaveBeenCalled();
		expect(gameState.currentTetromino).toBeNull();
	});

	test('no game state: nothing to do', () => {
		expect(dropPieceInHand(null)).toBe(false);
	});
});
