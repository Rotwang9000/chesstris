/**
 * @jest-environment jsdom
 *
 * A deploy restarted the server mid-battle (2026-12-09). The page came
 * back with the board it had (updates are deltas; a battle player never
 * re-joins the world, so nothing sent it a fresh snapshot), the drop it
 * had in flight never got its reply — so its "still submitting" flag
 * refused every later drop — and identical notices piled up. These pin
 * the recovery: requests in flight fail when the connection goes, one
 * notice each way, a full snapshot on the way back, and repeats of one
 * notice counted on the toast already showing.
 */

import NetworkManager, {
	ACK_TIMEOUT_MS, FAST_RECONNECT_ROUNDS, SLOW_RECONNECT_MS,
} from '../../public/js/utils/NetworkManagerClass.js';
import {
	noteConnectionLost, recoverAfterReconnect, CONNECTION_LOST_TEXT, RECONNECTED_TEXT,
} from '../../public/js/utils/reconnectRecovery.js';

function connectedManager() {
	const nm = new NetworkManager();
	nm.state.hasAutoInitialized = true;
	const socket = {
		connected: true,
		id: 'sock-1',
		emit: jest.fn(),
	};
	nm.state.socket = socket;
	nm.state.connectionStatus = 'connected';
	nm.state.gameId = 'global_game';
	nm.scheduleReconnect = jest.fn();   // not under test here
	return { nm, socket };
}

describe('requests in flight when the connection goes', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		jest.spyOn(console, 'warn').mockImplementation(() => {});
		jest.spyOn(console, 'error').mockImplementation(() => {});
		jest.spyOn(console, 'log').mockImplementation(() => {});
	});
	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	test('a drop awaiting its reply fails as a network error on disconnect', async () => {
		const { nm, socket } = connectedManager();
		const sent = nm.submitTetrominoPlacement({ type: 'T' });
		await Promise.resolve();
		expect(socket.emit).toHaveBeenCalledWith('tetromino_placed', expect.any(Object), expect.any(Function));
		socket.connected = false;
		nm.handleSocketDisconnect('transport close');
		await expect(sent).rejects.toMatchObject({ reason: 'network_error' });
	});

	test('a chess move awaiting its reply fails too, and a late reply is ignored', async () => {
		const { nm, socket } = connectedManager();
		const sent = nm.submitChessMove({ pieceId: 'k1', toX: 1, toZ: 2 });
		await Promise.resolve();
		const reply = socket.emit.mock.calls.find(c => c[0] === 'chess_move')[2];
		nm.handleSocketDisconnect('transport close');
		await expect(sent).rejects.toMatchObject({ reason: 'network_error' });
		expect(() => reply({ success: true })).not.toThrow();
	});

	test('no reply at all: fails after the timeout instead of waiting for ever', async () => {
		const { nm } = connectedManager();
		const sent = nm.sendMessage('tetromino_placed', {});
		const settled = jest.fn();
		sent.catch(settled);
		jest.advanceTimersByTime(ACK_TIMEOUT_MS - 1);
		await Promise.resolve();
		expect(settled).not.toHaveBeenCalled();
		jest.advanceTimersByTime(2);
		await expect(sent).rejects.toMatchObject({ reason: 'network_error' });
	});

	test('a reply that arrives settles it once, and the timer is gone', async () => {
		const { nm, socket } = connectedManager();
		const sent = nm.sendMessage('tetromino_placed', {});
		socket.emit.mock.calls[0][2]({ success: true });
		await expect(sent).resolves.toEqual({ success: true });
		expect(nm.failPendingRequests()).toBe(0);
		jest.advanceTimersByTime(ACK_TIMEOUT_MS * 2);
	});

	test('requestFullState asks the server for a snapshot', () => {
		const { nm, socket } = connectedManager();
		expect(nm.requestFullState()).toBe(true);
		expect(socket.emit).toHaveBeenCalledWith('request_game_state', expect.objectContaining({ playerId: expect.any(String) }));
		socket.connected = false;
		expect(nm.requestFullState()).toBe(false);
	});
});

describe('one notice each way, and a clean slate on the way back', () => {
	test('lost: said once however often the reconnect rounds fail', () => {
		const gameState = {};
		const toast = jest.fn();
		noteConnectionLost(gameState, { toast });
		noteConnectionLost(gameState, { toast });
		expect(toast).toHaveBeenCalledTimes(1);
		expect(toast).toHaveBeenCalledWith(CONNECTION_LOST_TEXT, expect.any(Number));
		expect(gameState.connectionLost).toBe(true);
	});

	test('back in a battle: stuck flags cleared, pins dropped, a full snapshot asked for', () => {
		const gameState = {
			connectionLost: true,
			activeBattle: { id: 'b1' },
			isSubmittingTetrominoPlacement: true,
			processingMove: true,
			inFlightMove: { pieceId: 'k1' },
		};
		const deps = {
			toast: jest.fn(),
			requestFullState: jest.fn(() => true),
			clearInFlightMove: jest.fn((gs) => { gs.inFlightMove = null; }),
			clearAirbornePieces: jest.fn(),
		};
		const out = recoverAfterReconnect(gameState, deps);
		expect(out).toEqual({ wasLost: true, fullStateRequested: true });
		expect(gameState.isSubmittingTetrominoPlacement).toBe(false);
		expect(gameState.processingMove).toBe(false);
		expect(gameState.inFlightMove).toBeNull();
		expect(gameState.connectionLost).toBe(false);
		expect(deps.clearAirbornePieces).toHaveBeenCalled();
		expect(deps.requestFullState).toHaveBeenCalledTimes(1);
		expect(deps.toast).toHaveBeenCalledTimes(1);
		expect(deps.toast).toHaveBeenCalledWith(RECONNECTED_TEXT, expect.any(Number));
	});

	test('in the world: the re-join brings the snapshot; no "Reconnected!" without an outage', () => {
		const gameState = { activeBattle: null };
		const deps = { toast: jest.fn(), requestFullState: jest.fn() };
		const out = recoverAfterReconnect(gameState, deps);
		expect(out.wasLost).toBe(false);
		expect(deps.requestFullState).not.toHaveBeenCalled();
		expect(deps.toast).not.toHaveBeenCalled();
	});

	test('a repeat "connect" with no outage leaves a drop in flight alone', () => {
		const gameState = { activeBattle: { id: 'b1' }, isSubmittingTetrominoPlacement: true, processingMove: true };
		const deps = { requestFullState: jest.fn(), clearInFlightMove: jest.fn(), clearAirbornePieces: jest.fn() };
		recoverAfterReconnect(gameState, deps);
		expect(gameState.isSubmittingTetrominoPlacement).toBe(true);
		expect(gameState.processingMove).toBe(true);
		expect(deps.clearInFlightMove).not.toHaveBeenCalled();
		expect(deps.clearAirbornePieces).not.toHaveBeenCalled();
		expect(deps.requestFullState).not.toHaveBeenCalled();
	});
});

describe('repeats of one notice', () => {
	let showToastMessage;
	beforeEach(() => {
		jest.resetModules();
		jest.useFakeTimers();
		document.body.innerHTML = '';
		({ showToastMessage } = require('../../public/js/showToastMessage.js'));
	});
	afterEach(() => jest.useRealTimers());

	const toasts = () => Array.from(document.querySelectorAll('.toast-message'));

	test('the same words while one shows: counted on it, not stacked', () => {
		showToastMessage('Connection lost — reconnecting…', 4000);
		jest.advanceTimersByTime(2500);
		showToastMessage('Connection lost — reconnecting…', 4000);
		jest.advanceTimersByTime(2500);
		showToastMessage('Connection lost — reconnecting…', 4000);
		expect(toasts()).toHaveLength(1);
		expect(toasts()[0].textContent).toBe('Connection lost — reconnecting… (×3)');
		// Each repeat keeps it up for its own duration.
		jest.advanceTimersByTime(3500);
		expect(toasts()).toHaveLength(1);
		jest.advanceTimersByTime(1000);
		expect(toasts()).toHaveLength(0);
	});

	test('the same event announced twice at once is still one, uncounted', () => {
		showToastMessage('Reconnected!', 2000);
		showToastMessage('Reconnected!', 2000);
		expect(toasts()).toHaveLength(1);
		expect(toasts()[0].textContent).toBe('Reconnected!');
	});

	test('different words still show as their own toasts', () => {
		showToastMessage('Placing…', 900);
		showToastMessage('Line cleared! row 3', 3000);
		expect(toasts().map(t => t.textContent)).toEqual(['Placing…', 'Line cleared! row 3']);
	});

	test('once it has gone, the same words show afresh', () => {
		showToastMessage('Make your chess move!', 1000);
		jest.advanceTimersByTime(3000);
		expect(toasts()).toHaveLength(0);
		showToastMessage('Make your chess move!', 1000);
		expect(toasts()).toHaveLength(1);
		expect(toasts()[0].textContent).toBe('Make your chess move!');
	});
});

// The page must never stop trying (2026-12-09 review): after the ~4 min
// of backing-off rounds it used to give up, and only the browser's
// 'online' event (the device's network, not the server) tried again —
// a deploy or outage longer than that left the page offline for good.
describe('reconnecting never gives up', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		jest.spyOn(console, 'warn').mockImplementation(() => {});
		jest.spyOn(console, 'error').mockImplementation(() => {});
		jest.spyOn(console, 'log').mockImplementation(() => {});
	});
	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

	function downManager() {
		const nm = new NetworkManager();
		nm.state.connectionStatus = 'disconnected';
		nm.state.socket = null;
		nm.ensureConnected = jest.fn().mockResolvedValue(false);   // server still down
		return nm;
	}

	test('past the backing-off rounds it keeps a round every 30 s', async () => {
		const nm = downManager();
		nm.handleSocketDisconnect('transport close');
		// Every backing-off round, then well beyond: 20 rounds in all.
		for (let round = 1; round <= FAST_RECONNECT_ROUNDS + 8; round++) {
			jest.advanceTimersByTime(SLOW_RECONNECT_MS);
			await flush();
			expect(nm.ensureConnected).toHaveBeenCalledTimes(round);
		}
		expect(nm._reconnectTimer).toBeTruthy();   // the next one is waiting
	});

	test('the server back: the rounds stop', async () => {
		const nm = downManager();
		nm.handleSocketDisconnect('transport close');
		nm.ensureConnected.mockImplementation(async () => {
			nm.state.connectionStatus = 'connected';
			return true;
		});
		jest.advanceTimersByTime(SLOW_RECONNECT_MS);
		await flush();
		expect(nm.ensureConnected).toHaveBeenCalledTimes(1);
		expect(nm._reconnectTimer).toBeFalsy();
		jest.advanceTimersByTime(SLOW_RECONNECT_MS * 4);
		await flush();
		expect(nm.ensureConnected).toHaveBeenCalledTimes(1);
	});

	test('coming back to the tab tries at once (not more than every few seconds)', async () => {
		const nm = downManager();
		nm.handleSocketDisconnect('transport close');
		// Into the slow rounds: the next one is up to 30 s away.
		nm._reconnectRound = FAST_RECONNECT_ROUNDS + 3;
		const before = nm.ensureConnected.mock.calls.length;
		window.dispatchEvent(new Event('focus'));
		await flush();
		expect(nm.ensureConnected).toHaveBeenCalledTimes(before + 1);
		window.dispatchEvent(new Event('focus'));      // a second focus at once: no hammering
		await flush();
		expect(nm.ensureConnected).toHaveBeenCalledTimes(before + 1);
		expect(nm._reconnectTimer).toBeTruthy();       // and the rounds carry on
	});

	test('a page that is connected ignores focus', async () => {
		const nm = downManager();
		nm.state.connectionStatus = 'connected';
		window.dispatchEvent(new Event('focus'));
		await flush();
		expect(nm.ensureConnected).not.toHaveBeenCalled();
	});
});
