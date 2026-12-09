/**
 * @jest-environment jsdom
 *
 * Battle-mode client tests (public/js/battle/battleMode.js).
 *
 * Pins the two bugs the user hit:
 *   1. "Start battle does nothing" — battle events arrive as plain
 *      forwarded socket events; subscribing via onMessage() left them
 *      unheard. The module must subscribe with `on(...)`.
 *   2. Battle-only entry — adopting a seat must start the battle
 *      session via gameCore WITHOUT any world join, and finishing a
 *      battle as a homeless player must return to the welcome screen.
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

jest.mock('../../public/js/showToastMessage.js', () => ({
	showToastMessage: jest.fn(),
}));

jest.mock('../../public/js/audio/soundManager.js', () => ({
	playSound: jest.fn(),
}));

function emitServerEvent(eventType, payload) {
	for (const handler of mockListeners[eventType] || []) handler(payload);
}

/** Battle fixtures the fake socket serves for battle_* commands. */
let socketResponses;

function makeFakeSocket() {
	return {
		emit: jest.fn((event, data, cb) => {
			const responder = socketResponses[event];
			if (typeof cb === 'function') {
				cb(typeof responder === 'function' ? responder(data) : (responder || { success: true }));
			}
		}),
	};
}

function lobbyBattle(overrides = {}) {
	return {
		id: 'CODE99',
		code: 'CODE99',
		status: 'lobby',
		centre: null,
		seatCount: 2,
		hostId: mockPlayerId,
		seats: [
			{ seatId: 'battle-code99-s0', index: 0, isAi: false, name: 'Hosty', controlledBy: mockPlayerId },
		],
		...overrides,
	};
}

function activeBattle(overrides = {}) {
	return lobbyBattle({
		status: 'active',
		centre: { x: 2000, z: 2000 },
		seats: [
			{ seatId: 'battle-code99-s0', index: 0, isAi: false, name: 'Hosty', controlledBy: mockPlayerId },
			{ seatId: 'battle-code99-s1', index: 1, isAi: true, name: 'Bot 2', controlledBy: null },
		],
		...overrides,
	});
}

describe('battleMode client', () => {
	let battleMode;
	let gameState;
	let showToastMessage;

	beforeEach(() => {
		jest.resetModules();
		for (const key of Object.keys(mockListeners)) delete mockListeners[key];
		document.body.innerHTML = '';
		socketResponses = { battle_state: { success: true, battle: null } };
		mockSocket = makeFakeSocket();
		gameState = { localPlayerId: mockPlayerId, activeBattle: null };
		window.gameCore = {
			isWorldEntered: jest.fn(() => false),
			startBattleSession: jest.fn(() => true),
			showWelcomeOverview: jest.fn(),
			flyToPlayerKing: jest.fn(() => true),
		};
		// Re-require AFTER resetModules so the module under test and the
		// assertions see the same fresh mock instances.
		({ showToastMessage } = require('../../public/js/showToastMessage.js'));
		showToastMessage.mockClear();
		battleMode = require('../../public/js/battle/battleMode.js');
		battleMode.initBattleMode(gameState);
	});

	afterEach(() => {
		jest.useRealTimers();
		delete window.gameCore;
	});

	test('subscribes to battle events on the PLAIN event bus (not onMessage)', () => {
		// The regression: events forwarded by the socket bridge fire as
		// `on('battle_started')`. If nothing registered for them, the
		// "Start battle" click looks like it does nothing.
		for (const eventType of [
			'battle_lobby_update', 'battle_started', 'battle_finished', 'battle_cancelled',
		]) {
			expect(mockListeners[eventType]?.length || 0).toBeGreaterThan(0);
		}
	});

	test('create/join dialog shows both sections and a Back button pre-entry', async () => {
		await battleMode.showBattleDialog();
		const dialog = document.getElementById('tetches-battle-dialog');
		expect(dialog).toBeTruthy();
		expect(dialog.textContent).toContain('START A NEW BATTLE');
		expect(dialog.textContent).toContain('JOIN A FRIEND');
		// Not entered the world → dismissing goes back to the welcome
		// screen, and the button says so.
		expect(dialog.textContent).toContain('← Back');
	});

	test('lobby renders the code, live seats, and a bot-count start hint', async () => {
		socketResponses.battle_state = { success: true, battle: lobbyBattle() };
		await battleMode.showBattleDialog();
		const dialog = document.getElementById('tetches-battle-dialog');
		expect(dialog.textContent).toContain('CODE99');
		expect(dialog.textContent).toContain('Hosty');
		expect(dialog.textContent).toContain('Open seat');
		// Host with one empty seat → start button spells out the bot fill.
		const startBtn = [...dialog.querySelectorAll('button')]
			.find(btn => btn.textContent.includes('Start'));
		expect(startBtn).toBeTruthy();
		expect(startBtn.textContent).toContain('1 bot');

		// A live lobby update re-renders the seat list in place.
		emitServerEvent('battle_lobby_update', {
			battle: lobbyBattle({
				seats: [
					...lobbyBattle().seats,
					{ seatId: 'battle-code99-s1', index: 1, isAi: false, name: 'Guesty', controlledBy: 'real-player-2' },
				],
			}),
		});
		expect(document.getElementById('tetches-battle-dialog').textContent).toContain('Guesty');
	});

	test('the lobby says how many pieces each side starts with', async () => {
		socketResponses.battle_state = { success: true, battle: lobbyBattle({ mode: 'quick', army: 'five', armySize: 10 }) };
		await battleMode.showBattleDialog();
		expect(document.getElementById('tetches-battle-dialog').textContent).toContain('Last king above water wins. 10 pieces each');
		expect(battleMode.lobbyModeText({ mode: 'tide', army: 'full', armySize: 16 })).toMatch(/About 20 minutes\. 16 pieces each$/);
		// A battle saved before armies: the full army.
		expect(battleMode.lobbyModeText({ mode: 'quick' })).toMatch(/16 pieces each$/);
	});

	test('battle_started adopts the seat and starts the battle session (no world join)', () => {
		emitServerEvent('battle_started', { battle: activeBattle() });

		expect(gameState.localPlayerId).toBe('battle-code99-s0');
		expect(gameState.myPlayerId).toBe('battle-code99-s0');
		expect(gameState.activeBattle).toEqual(
			expect.objectContaining({ id: 'CODE99', centre: { x: 2000, z: 2000 } })
		);
		expect(gameState.turnPhase).toBe('tetris');
		expect(window.gameCore.startBattleSession).toHaveBeenCalledTimes(1);
	});

	function finishedResults(winnerSeatId) {
		const loser = winnerSeatId === 'battle-code99-s0' ? 'battle-code99-s1' : 'battle-code99-s0';
		const name = id => (id === 'battle-code99-s0' ? 'Hosty' : 'Bot 2');
		return {
			durationMs: 272000,
			standings: [
				{ seatId: winnerSeatId, name: name(winnerSeatId), isAi: winnerSeatId.endsWith('s1'),
					alive: true, moves: 31, captures: 6, piecesLeft: 12, place: 1 },
				{ seatId: loser, name: name(loser), isAi: loser.endsWith('s1'), alive: false,
					knockedOutBy: name(winnerSeatId), moves: 27, captures: 2, piecesLeft: 0, place: 2 },
			],
		};
	}

	const resultsCard = () => document.getElementById('tetches-battle-results');
	const cardButton = (text) => [...resultsCard().querySelectorAll('button')]
		.find(btn => btn.textContent.includes(text));

	test('battle_finished shows the victory card with standings; Done returns a battle-only player to the welcome overview', () => {
		emitServerEvent('battle_started', { battle: activeBattle() });
		emitServerEvent('battle_finished', {
			battle: activeBattle({ status: 'finished', winnerSeatId: 'battle-code99-s0' }),
			results: finishedResults('battle-code99-s0'),
		});

		// Identity restored to the real player straight away…
		expect(gameState.activeBattle).toBeNull();
		expect(gameState.localPlayerId).toBe(mockPlayerId);
		// …and the end scene is up: headline, duration, standings.
		const card = resultsCard();
		expect(card).toBeTruthy();
		expect(card.dataset.outcome).toBe('victory');
		expect(card.textContent).toContain('Victory!');
		expect(card.textContent).toContain('4m 32s');
		expect(card.textContent).toContain('Hosty (you)');
		expect(card.textContent).toContain('Out \u2014 Hosty');
		// The welcome screen waits for the player's choice.
		expect(window.gameCore.showWelcomeOverview).not.toHaveBeenCalled();

		cardButton('Done').click();
		expect(resultsCard()).toBeNull();
		expect(window.gameCore.showWelcomeOverview).toHaveBeenCalled();
		// No flight to a kingdom that does not exist.
		expect(window.gameCore.flyToPlayerKing).not.toHaveBeenCalledWith(mockPlayerId);
	});

	test('battle_finished defeat: a world player flies home from the card', () => {
		jest.useFakeTimers();
		window.gameCore.isWorldEntered.mockReturnValue(true);
		emitServerEvent('battle_started', { battle: activeBattle() });
		emitServerEvent('battle_finished', {
			battle: activeBattle({ status: 'finished', winnerSeatId: 'battle-code99-s1' }),
			results: finishedResults('battle-code99-s1'),
		});

		expect(gameState.localPlayerId).toBe(mockPlayerId);
		expect(resultsCard().dataset.outcome).toBe('defeat');
		expect(resultsCard().textContent).toContain('You placed 2nd');
		window.gameCore.flyToPlayerKing.mockClear();

		cardButton('Back to my kingdom').click();
		jest.advanceTimersByTime(5000);
		expect(window.gameCore.flyToPlayerKing).toHaveBeenCalledWith(mockPlayerId);
		expect(window.gameCore.showWelcomeOverview).not.toHaveBeenCalled();
	});

	test('a background battle finishing only toasts', () => {
		emitServerEvent('battle_finished', {
			battle: activeBattle({ status: 'finished', winnerSeatId: 'battle-code99-s0' }),
			results: finishedResults('battle-code99-s0'),
		});
		expect(resultsCard()).toBeNull();
		expect(showToastMessage).toHaveBeenCalledWith(
			expect.stringContaining('Victory'), expect.anything()
		);
	});

	test('rematch against bots creates and starts a same-size battle', async () => {
		emitServerEvent('battle_started', { battle: activeBattle() });
		emitServerEvent('battle_finished', {
			battle: activeBattle({ status: 'finished', winnerSeatId: 'battle-code99-s0', botDifficulty: 'hard', mode: 'classic' }),
			results: finishedResults('battle-code99-s0'),
		});
		const rematchBattle = activeBattle({ id: 'NEXT01', code: 'NEXT01' });
		socketResponses.battle_create = { success: true, battle: lobbyBattle({ id: 'NEXT01', code: 'NEXT01' }) };
		socketResponses.battle_start = { success: true, battle: rematchBattle };

		cardButton('Rematch').click();
		await new Promise(resolve => setTimeout(resolve, 0));

		expect(mockSocket.emit).toHaveBeenCalledWith(
			// A rematch keeps the finished battle's edition (standard here);
			// an old classic battle comes back as Tide (Classic is gone).
			'battle_create', { seatCount: 2, botDifficulty: 'hard', mode: 'tide', edition: 'standard' }, expect.any(Function)
		);
		expect(mockSocket.emit).toHaveBeenCalledWith(
			'battle_start', { battleId: 'NEXT01' }, expect.any(Function)
		);
		expect(resultsCard()).toBeNull();
		expect(gameState.activeBattle?.id).toBe('NEXT01');
	});

	test('battle_seat_out shows the knocked-out card; Keep watching stays in the arena', () => {
		const three = activeBattle({
			seatCount: 3,
			seats: [
				...activeBattle().seats,
				{ seatId: 'battle-code99-s2', index: 2, isAi: true, name: 'Bot 3', controlledBy: null },
			],
		});
		emitServerEvent('battle_started', { battle: three });
		emitServerEvent('battle_seat_out', {
			battle: three,
			results: {
				durationMs: 90000,
				standings: [
					{ seatId: 'battle-code99-s1', name: 'Bot 2', isAi: true, alive: true, place: 1 },
					{ seatId: 'battle-code99-s2', name: 'Bot 3', isAi: true, alive: true, place: 2 },
					{ seatId: 'battle-code99-s0', name: 'Hosty', alive: false, knockedOutBy: 'Bot 3', place: 3 },
				],
			},
		});

		expect(resultsCard().dataset.outcome).toBe('out');
		expect(resultsCard().textContent).toContain('Your king fell by Bot 3');
		expect(resultsCard().textContent).toContain('You placed 3rd');

		cardButton('Keep watching').click();
		expect(resultsCard()).toBeNull();
		expect(gameState.activeBattle?.id).toBe('CODE99');
	});

	test('battle_cancelled while homeless returns to the welcome overview', () => {
		emitServerEvent('battle_cancelled', { battleId: 'CODE99', reason: 'timeout' });
		expect(window.gameCore.showWelcomeOverview).toHaveBeenCalled();
	});

	test('enterBattleFlow with an invite code claims the seat then opens the lobby', async () => {
		// Not in any battle until the join lands; afterwards battle_state
		// serves the joined lobby (drives the dialog render).
		let joined = false;
		socketResponses.battle_join = (data) => {
			joined = true;
			return {
				success: true,
				battle: lobbyBattle({ hostId: 'someone-else', code: String(data.code).toUpperCase() }),
				seatId: 'battle-code99-s1',
			};
		};
		socketResponses.battle_state = () => ({
			success: true,
			battle: joined ? lobbyBattle({ hostId: 'someone-else' }) : null,
		});

		const ok = await battleMode.enterBattleFlow('code99');
		expect(ok).toBe(true);
		expect(mockSocket.emit).toHaveBeenCalledWith(
			'battle_join', expect.objectContaining({ code: 'CODE99' }), expect.any(Function)
		);
		const dialog = document.getElementById('tetches-battle-dialog');
		expect(dialog).toBeTruthy();
		expect(dialog.textContent).toContain('Waiting for the host');
	});

	test('enterBattleFlow RESUMES an active battle the player is seated in', async () => {
		socketResponses.battle_state = { success: true, battle: activeBattle() };

		const ok = await battleMode.enterBattleFlow();
		expect(ok).toBe(true);
		// Seat adopted straight away — no join, no dialog.
		expect(gameState.localPlayerId).toBe('battle-code99-s0');
		expect(gameState.activeBattle?.id).toBe('CODE99');
		expect(document.getElementById('tetches-battle-dialog')).toBeNull();
		expect(mockSocket.emit).not.toHaveBeenCalledWith(
			'battle_join', expect.anything(), expect.any(Function)
		);
	});

	test('enterBattleFlow JOINS a different battle mid-fight (multi-battle)', async () => {
		// The old single-battle guard ("forfeit it first") is gone: a
		// player may hold seats in several battles and switch views.
		socketResponses.battle_state = { success: true, battles: [activeBattle()] };
		socketResponses.battle_join = () => ({
			success: true,
			battle: lobbyBattle({ id: 'OTHER1', code: 'OTHER1', hostId: 'someone-else' }),
			seatId: 'battle-other1-s1',
		});

		const ok = await battleMode.enterBattleFlow('OTHER1');
		expect(ok).toBe(true);
		expect(mockSocket.emit).toHaveBeenCalledWith(
			'battle_join', expect.objectContaining({ code: 'OTHER1' }), expect.any(Function)
		);
	});

	test('the hub lists every held battle with switch controls', async () => {
		// Two battles at once → the dialog opens on the hub, not a lobby.
		socketResponses.battle_state = {
			success: true,
			battle: activeBattle(),
			battles: [
				activeBattle(),
				lobbyBattle({ id: 'SECOND', code: 'SECOND', hostId: mockPlayerId }),
			],
		};
		await battleMode.showBattleDialog();
		const dialog = document.getElementById('tetches-battle-dialog');
		expect(dialog.textContent).toContain('YOUR BATTLES');
		expect(dialog.textContent).toContain('CODE99');
		expect(dialog.textContent).toContain('SECOND');
		expect(dialog.textContent).toContain('Shared world');
		// The active battle gets a Switch button; the lobby an Open one.
		const buttons = [...dialog.querySelectorAll('button')].map(b => b.textContent);
		expect(buttons).toContain('Switch');
		expect(buttons).toContain('Open lobby');
	});

	test('switching views tells the server via battle_focus', () => {
		emitServerEvent('battle_started', { battle: activeBattle() });
		expect(mockSocket.emit).toHaveBeenCalledWith(
			'battle_focus', { battleId: 'CODE99' });

		emitServerEvent('battle_finished', {
			battle: activeBattle({ status: 'finished', winnerSeatId: 'battle-code99-s0' }),
		});
		expect(mockSocket.emit).toHaveBeenCalledWith(
			'battle_focus', { battleId: null });
	});

	test('a create dialog offers bot difficulty and battle mode and sends them', async () => {
		socketResponses.battle_create = (data) => ({
			success: true,
			battle: lobbyBattle({ botDifficulty: data.botDifficulty }),
		});
		await battleMode.showBattleDialog();
		const dialog = document.getElementById('tetches-battle-dialog');
		const selects = [...dialog.querySelectorAll('select')];
		expect(selects).toHaveLength(3);
		const [, diffSelect, modeSelect] = selects;
		expect([...diffSelect.options].map(o => o.value))
			.toEqual(['auto', 'easy', 'medium', 'hard']);
		// Quick is the default; Tide is the ~20 min game. No Classic:
		// anything longer is the main game.
		expect([...modeSelect.options].map(o => o.value)).toEqual(['quick', 'tide']);
		expect([...modeSelect.options].map(o => o.textContent)).toEqual(['🌊 Quick · 6–8 min · 10 pieces', '⚓ Tide · ~20 min · 16 pieces']);
		expect(modeSelect.value).toBe('quick');
		expect(dialog.textContent).toContain('Longer? Play the main game.');

		diffSelect.value = 'hard';
		modeSelect.value = 'tide';
		const createBtn = [...dialog.querySelectorAll('button')]
			.find(b => b.textContent === 'Create battle');
		createBtn.click();
		await Promise.resolve();
		await Promise.resolve();

		expect(mockSocket.emit).toHaveBeenCalledWith(
			'battle_create',
			expect.objectContaining({ seatCount: 2, botDifficulty: 'hard', mode: 'tide' }),
			expect.any(Function)
		);
	});

	test('a saved classic choice becomes tide; anything else quick', () => {
		expect(battleMode.normaliseModeChoice('classic')).toBe('tide');
		expect(battleMode.normaliseModeChoice('tide')).toBe('tide');
		expect(battleMode.normaliseModeChoice(undefined)).toBe('quick');
		expect(battleMode.normaliseModeChoice('nonsense')).toBe('quick');
	});

	test('battle_sea adopts a newer sea and ignores a stale one', () => {
		const sea = (rev, holds) => ({ v: 2, kind: 'tide', rev, startsAt: 1000, endsAt: 2000, outerBand: 16, fronts: 0, stepMs: 100, warningMs: 10, holds, decided: holds.length - 1, shorers: [] });
		emitServerEvent('battle_started', { battle: activeBattle({ mode: 'tide', sea: sea(0, []) }) });
		const battle = gameState.activeBattle;
		expect(battle.sea.rev).toBe(0);
		emitServerEvent('battle_sea', { battleId: battle.id, sea: sea(2, [15000]) });
		expect(gameState.activeBattle.sea).toMatchObject({ rev: 2, holds: [15000] });
		emitServerEvent('battle_sea', { battleId: battle.id, sea: sea(1, []) });
		expect(gameState.activeBattle.sea).toMatchObject({ rev: 2, holds: [15000] });
		emitServerEvent('battle_sea', { battleId: 'someone-else', sea: sea(9, []) });
		expect(gameState.activeBattle.sea.rev).toBe(2);
		// Re-adoption (resume, a late battle_started) refreshes it too.
		emitServerEvent('battle_started', { battle: activeBattle({ mode: 'tide', sea: sea(3, [15000, 15000]) }) });
		expect(gameState.activeBattle.sea).toMatchObject({ rev: 3, holds: [15000, 15000] });
	});

	test('the URL carries the battle code during a battle and sheds it after', () => {
		emitServerEvent('battle_started', { battle: activeBattle() });
		expect(window.location.search).toContain('battle=CODE99');
		expect(window.location.search).not.toContain('gameId');

		emitServerEvent('battle_finished', {
			battle: activeBattle({ status: 'finished', winnerSeatId: 'battle-code99-s0' }),
		});
		expect(window.location.search).not.toContain('battle=CODE99');
	});

	test('joining an ACTIVE battle from the dialog adopts the bot seat directly', async () => {
		// Server answered the join with an active battle (bot takeover).
		socketResponses.battle_join = () => ({
			success: true,
			battle: activeBattle({
				seats: [
					{ seatId: 'battle-code99-s0', index: 0, isAi: false, name: 'Other', controlledBy: 'someone-else' },
					{ seatId: 'battle-code99-s1', index: 1, isAi: false, name: 'Me', controlledBy: mockPlayerId },
				],
			}),
			seatId: 'battle-code99-s1',
			tookOverBot: true,
		});

		await battleMode.showBattleDialog();
		const dialog = document.getElementById('tetches-battle-dialog');
		const codeInput = dialog.querySelector('input');
		codeInput.value = 'CODE99';
		const joinBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Join');
		joinBtn.click();
		await Promise.resolve();
		await Promise.resolve();

		expect(gameState.localPlayerId).toBe('battle-code99-s1');
		expect(gameState.activeBattle?.id).toBe('CODE99');
		expect(document.getElementById('tetches-battle-dialog')).toBeNull();
	});
});
