/**
 * @jest-environment jsdom
 *
 * A drop the server refuses keeps the server's reason and message all
 * the way to the player (2026-12-04 client hunt). Re-labelled a
 * 'network_error' on the way, every refusal read "Placement rejected -
 * tetromino exploded." with the explode effect, and "No connected path
 * to your king" — which contains 'connect' — passed for a network fault.
 */

// (the drop modules import each other in a circle; stub the ones the
// submission path doesn't need)
jest.mock('../../public/js/tetromino/validation.js', () => ({ validatePlacementLocally: () => ({ valid: true }) }));
jest.mock('../../public/js/tetromino/rendering.js', () => ({ cleanupCurrentTetromino: () => {}, cleanupGhostPiece: () => {} }));
jest.mock('../../public/js/tetromino/animations.js', () => ({ highlightClearedLines: () => {}, showPlacementEffect: () => {}, pulseHomeSquares: () => {} }));

const NMC = require('../../public/js/utils/NetworkManagerClass.js').default;

const refusal = { success: false, error: 'invalid_placement', reason: 'no_path_to_king', message: 'No connected path to your king' };

beforeEach(() => {
	jest.spyOn(console, 'error').mockImplementation(() => {});
	jest.spyOn(console, 'log').mockImplementation(() => {});
	jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

function connected(nm, ack) {
	nm.state.socket = { connected: true, emit: (ev, data, cb) => cb(ack) };
	nm.state.connectionStatus = 'connected';
	nm.state.gameId = 'global_game';
}

test('submitTetrominoPlacement passes a refusal through with its reason and message', async () => {
	const nm = new NMC();
	connected(nm, refusal);
	await expect(nm.submitTetrominoPlacement({ type: 'I' })).rejects.toMatchObject({
		reason: 'no_path_to_king', message: 'No connected path to your king',
	});
});

test('the drop code hands the UI the server\'s reason, not a network error', async () => {
	const inst = require('../../public/js/utils/networkManager.js').default;
	connected(inst, refusal);
	const { sendTetrominoPlacementToServer } = require('../../public/js/tetromino/network.js');
	const gs = { board: { cells: {} }, chessPieces: [], players: {}, localPlayerId: 'p1' };
	const resp = await sendTetrominoPlacementToServer({ type: 'I', shape: [[1, 1, 1, 1]], position: { x: 0, z: 0 } }, gs);
	expect(resp).toMatchObject({ success: false, reason: 'no_path_to_king', message: 'No connected path to your king' });
});

test('a real network failure is still a network error', async () => {
	const nm = new NMC();
	nm.state.socket = { connected: false };
	nm.state.connectionStatus = 'disconnected';
	await expect(nm.submitTetrominoPlacement({ type: 'I' })).rejects.toMatchObject({});
	const err = await nm.submitTetrominoPlacement({ type: 'I' }).catch(e => e);
	expect(String(err.reason || '')).not.toBe('no_path_to_king');
});

test('the tetrominoFailed event is left to the reply while our own drop awaits it', () => {
	const inst = require('../../public/js/utils/networkManager.js').default;
	const handlers = {};
	jest.spyOn(inst, 'addEventListener').mockImplementation((event, fn) => { handlers[event] = fn; });
	const net = require('../../public/js/tetromino/network.js');
	const failures = [];
	net.setPlacementFailureHandler((x, z, message) => failures.push(message));
	const gameState = { currentTetromino: { position: { x: 3, z: 4 } }, isSubmittingTetrominoPlacement: true };
	net.initializeTetrominoSocketListeners(gameState);
	handlers.tetrominoFailed(refusal);
	expect(failures).toEqual([]);                 // (the reply handles it, once)
	gameState.isSubmittingTetrominoPlacement = false;
	handlers.tetrominoFailed(refusal);            // an unprompted refusal is still shown
	expect(failures).toHaveLength(1);
});

// A refusal the server answered without a `reason` field (2026-12-09
// review): `in_check` / `king_in_check` used to fall back to the label
// 'network_error', which now reads "Connection lost — reconnecting…" —
// a false notice while still connected. Only a reply that never came
// (`transport`) is a lost connection.
describe('an answer without a reason is a refusal, not a lost connection', () => {
	const inCheck = { success: false, error: 'in_check' };

	test('sendMessage: the bare code is the reason; no transport flag', async () => {
		const nm = new NMC();
		connected(nm, inCheck);
		const err = await nm.sendMessage('tetromino_placed', {}).catch(e => e);
		expect(err).toMatchObject({ reason: 'in_check', details: inCheck });
		expect(err.transport).toBeFalsy();
	});

	test('a chess move on a king already in check keeps its reason', async () => {
		const nm = new NMC();
		connected(nm, { success: false, error: 'king_in_check', message: 'That king is already in check' });
		const err = await nm.submitChessMove({ pieceId: 'q1', toX: 1, toZ: 2 }).catch(e => e);
		expect(err.reason).toBe('king_in_check');
		expect(err.transport).toBeFalsy();
	});

	test('free text with no reason is a server error, not a network error', async () => {
		const nm = new NMC();
		connected(nm, { success: false, error: 'Server error processing move' });
		const err = await nm.sendMessage('chess_move', {}).catch(e => e);
		expect(err.reason).toBe('server_error');
		expect(err.transport).toBeFalsy();
	});

	test('the drop code shows it as a refusal, not "Connection lost"', async () => {
		const inst = require('../../public/js/utils/networkManager.js').default;
		connected(inst, inCheck);
		const { sendTetrominoPlacementToServer } = require('../../public/js/tetromino/network.js');
		const { CONNECTION_LOST_TEXT } = require('../../public/js/utils/reconnectRecovery.js');
		const gs = { board: { cells: {} }, chessPieces: [], players: {}, localPlayerId: 'p1' };
		const resp = await sendTetrominoPlacementToServer({ type: 'I', shape: [[1, 1, 1, 1]], position: { x: 0, z: 0 } }, gs);
		expect(resp).toMatchObject({ success: false, reason: 'in_check' });
		expect(resp.transport).toBeFalsy();
		expect(resp.message).not.toBe(CONNECTION_LOST_TEXT);
	});

	test('a drop whose reply never came is the lost connection', async () => {
		const inst = require('../../public/js/utils/networkManager.js').default;
		inst.state.socket = { connected: true, emit: () => {} };   // never answers
		inst.state.connectionStatus = 'connected';
		inst.state.gameId = 'global_game';
		inst.scheduleReconnect = () => {};
		const { sendTetrominoPlacementToServer } = require('../../public/js/tetromino/network.js');
		const { CONNECTION_LOST_TEXT } = require('../../public/js/utils/reconnectRecovery.js');
		const gs = { board: { cells: {} }, chessPieces: [], players: {}, localPlayerId: 'p1' };
		const pending = sendTetrominoPlacementToServer({ type: 'I', shape: [[1, 1, 1, 1]], position: { x: 0, z: 0 } }, gs);
		await Promise.resolve(); await Promise.resolve();
		inst.handleSocketDisconnect('transport close');
		const resp = await pending;
		expect(resp).toMatchObject({ success: false, reason: 'network_error', transport: true, message: CONNECTION_LOST_TEXT });
		delete inst.scheduleReconnect;
	});
});
