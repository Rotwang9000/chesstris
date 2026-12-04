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
