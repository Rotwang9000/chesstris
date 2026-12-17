/**
 * @jest-environment jsdom
 *
 * Sudden death on the page (public/js/battle/suddenDeathView.js): the
 * red HUD countdown while it runs, one flash when it starts, a toast
 * when it ends level, and the results card's line for how it was won.
 */

import {
	suddenDeathHudText, suddenDeathRunning, noteSuddenDeathChange, flashSuddenDeath,
	suddenDeathOutcomeLine, resetSuddenDeathView, SUDDEN_DEATH_LEVEL_TEXT, seaDrawTime,
} from '../../public/js/battle/suddenDeathView.js';
import { seaTimeAt, isCellInsideOwnArena, resetServerClock } from '../../public/js/battle/battleRules.js';
import {
	seaHudText, sinkReachedCells, onServerUpdate, stopSeaOverlay, HELD_TILE_OPACITY,
} from '../../public/js/battle/seaOverlay.js';
import gameState from '../../public/js/utils/gameState.js';
import { describeOutcome } from '../../public/js/battle/battleResults.js';

const serverSea = require('../../server/battle/sea');
const suddenDeath = require('../../server/battle/suddenDeath');

const START = 1_800_000_000_000;

function battleInSuddenDeath() {
	const battle = {
		id: 'bS', mode: 'quick', status: 'active', centre: { x: 2128, z: 2064 },
		playRadius: 14, seatCount: 2, startedAt: START,
	};
	battle.seaPlan = serverSea.planForBattle(battle, { timeScale: 1 });
	const at = START + 300000;
	suddenDeath.begin(battle, ['s0', 's1'], at);
	serverSea.pauseSea(battle, battle.suddenDeath.endsAt - at);
	return { battle, at };
}

beforeEach(() => {
	resetSuddenDeathView();
	resetServerClock();
	document.body.innerHTML = '';
});

test('narrow screens (landscape phones too): the short line keeps the rule and the clock', () => {
	const { battle, at } = battleInSuddenDeath();
	const sea = serverSea.publicSea(battle, at);
	expect(suddenDeathHudText(sea, at + 18000, { compact: true })).toBe('⚔ First capture wins · 0:42');
	const was = [window.innerWidth, window.innerHeight];
	try {
		window.innerWidth = 740; window.innerHeight = 360;
		expect(seaHudText(sea, at + 18000)).toBe('⚔ First capture wins · 0:42');
	} finally {
		[window.innerWidth, window.innerHeight] = was;
	}
});

test('the page reads the sea where it halted, as the server does', () => {
	const { battle, at } = battleInSuddenDeath();
	const sea = serverSea.publicSea(battle, at);
	for (const t of [at, at + 30000, at + 60000, at + 61000]) {
		expect(seaTimeAt(sea, t)).toBe(serverSea.seaClock(battle, t));
	}
	// A square that went under 20 s before the halt is still water on the page.
	const gone = serverSea.cellsSunkBy({ ...battle, seaPlan: { ...battle.seaPlan, offsetMs: 0 }, suddenDeath: null }, at)
		.find(c => c.t > at - 25000 && c.t < at - 15000);
	const gameState = { activeBattle: { ...battle, id: battle.id, sea: { ...sea, clockOffset: 0 } } };
	const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(at + 30000);
	try {
		expect(isCellInsideOwnArena(gameState, gone.x, gone.z)).toBe(false);
	} finally {
		nowSpy.mockRestore();
	}
});

test('the HUD counts sudden death down instead of the sea, until it ends', () => {
	const { battle, at } = battleInSuddenDeath();
	const sea = serverSea.publicSea(battle, at);
	expect(sea.suddenDeath).toMatchObject({ startedAt: at, endsAt: at + 60000, outcome: null });
	expect(suddenDeathRunning(sea, at + 1000)).toBe(true);
	expect(seaHudText(sea, at + 18000)).toBe('⚔ Sudden death — first capture wins · 0:42');
	expect(suddenDeathHudText(sea, at + 60000)).toBe('');
	expect(seaHudText(sea, at + 60000)).toMatch(/^🌊 The sea is rising/);
	const level = { ...sea, suddenDeath: { ...sea.suddenDeath, outcome: 'level' } };
	expect(suddenDeathRunning(level, at + 1000)).toBe(false);
});

test('while it runs the sea is drawn where it halted, not replaying its last minute', () => {
	const { battle, at } = battleInSuddenDeath();
	const sea = serverSea.publicSea(battle, at);
	// Every moment of sudden death draws the sea at its end: the halt point.
	expect(seaDrawTime(sea, at)).toBe(at + 60000);
	expect(seaDrawTime(sea, at + 41000)).toBe(at + 60000);
	expect(seaDrawTime(sea, at + 60000)).toBe(at + 60000);
	expect(seaDrawTime(sea, at + 61000)).toBe(at + 61000);
	// Halted sea at the end == the sea as it stood at the start (unpaused).
	const unpaused = { ...battle, seaPlan: { ...battle.seaPlan, offsetMs: 0 } };
	expect(serverSea.cellsSunkBy(battle, at + 60000).length).toBe(serverSea.cellsSunkBy(unpaused, at).length);
	const level = { ...sea, suddenDeath: { ...sea.suddenDeath, outcome: 'level' } };
	expect(seaDrawTime(level, at + 1000)).toBe(at + 1000);
});

test('a server update during sudden death: ground put back on a square that just went is taken off again', () => {
	const { battle, at } = battleInSuddenDeath();
	const client = { id: battle.id, centre: battle.centre, playRadius: battle.playRadius, sea: serverSea.publicSea(battle, at) };
	// Every square the sea took up to the halt (on the paused plan: up to its end).
	const sunk = serverSea.cellsSunkBy(battle, battle.suddenDeath.endsAt);
	const boardWith = () => ({ cells: Object.fromEntries(sunk.map(c => [`${c.x},${c.z}`, [{ type: 'tetromino' }]])) });
	const recent = sunk.filter(c => c.t > battle.suddenDeath.endsAt - 3000).pop();
	expect(recent).toBeDefined();
	const key = `${recent.x},${recent.z}`;
	const realNow = Date.now;
	gameState.activeBattle = client;
	try {
		Date.now = () => at + 10000;
		// The page has sunk everything up to the halt…
		sinkReachedCells(boardWith(), client, seaDrawTime(client.sea, at + 10000));
		// …then an update arrives with that square up again.
		const update = boardWith();
		onServerUpdate({ detail: { board: update, fullUpdate: true } });
		expect(update.cells[key]).toBeUndefined();
	} finally {
		Date.now = realNow;
		gameState.activeBattle = null;
		stopSeaOverlay();
	}
});

test('while it runs the ground the sea takes next is marked steadily, under the warning floor', () => {
	expect(HELD_TILE_OPACITY).toBeGreaterThan(0);
	expect(HELD_TILE_OPACITY).toBeLessThan(0.2);
});

test('the start is flashed once; a level end says the sea rises again', () => {
	const { battle, at } = battleInSuddenDeath();
	const before = { rev: 0 };
	const running = serverSea.publicSea(battle, at);
	const flash = jest.fn();
	const toast = jest.fn();
	expect(noteSuddenDeathChange('bS', before, running, { flash, toast })).toBe('started');
	expect(noteSuddenDeathChange('bS', running, running, { flash, toast })).toBeNull();
	expect(flash).toHaveBeenCalledTimes(1);
	const level = { ...running, suddenDeath: { ...running.suddenDeath, outcome: 'level' } };
	expect(noteSuddenDeathChange('bS', running, level, { flash, toast })).toBe('level');
	expect(toast).toHaveBeenCalledWith(SUDDEN_DEATH_LEVEL_TEXT, expect.any(Object));
	expect(noteSuddenDeathChange('bS', level, level, { flash, toast })).toBeNull();
	expect(toast).toHaveBeenCalledTimes(1);
});

test('flashed once per battle: not again when a restart moves its clock, nor after a reload', () => {
	const { battle, at } = battleInSuddenDeath();
	const running = serverSea.publicSea(battle, at);
	const flash = jest.fn();
	expect(noteSuddenDeathChange('bS', null, running, { flash })).toBe('started');
	const shifted = { ...running, suddenDeath: { ...running.suddenDeath, startedAt: at + 20000, endsAt: at + 80000 } };
	expect(noteSuddenDeathChange('bS', running, shifted, { flash })).toBeNull();
	// A reload (a new build after a restart): the module starts afresh,
	// the tab's sessionStorage remembers.
	jest.isolateModules(() => {
		const fresh = require('../../public/js/battle/suddenDeathView.js');
		expect(fresh.noteSuddenDeathChange('bS', null, shifted, { flash })).toBeNull();
		expect(fresh.noteSuddenDeathChange('another', null, shifted, { flash })).toBe('started');
	});
	expect(flash).toHaveBeenCalledTimes(2);
});

test('the flash is a big centred alert that goes by itself', () => {
	jest.useFakeTimers();
	const el = flashSuddenDeath();
	expect(el.getAttribute('role')).toBe('alert');
	expect(el.textContent).toMatch(/^⚔ Sudden death — first capture wins/);
	// Over a painting card (11000) and the activity log (11500), under the
	// check banner (11900): a "Longship lost" painting once hid it.
	expect(Number(el.style.zIndex)).toBeGreaterThan(11500);
	expect(Number(el.style.zIndex)).toBeLessThan(11900);
	jest.advanceTimersByTime(3000);
	expect(document.getElementById(el.id)).not.toBeNull();
	jest.advanceTimersByTime(500);
	expect(document.getElementById(el.id)).toBeNull();
	jest.useRealTimers();
});

describe('results card', () => {
	const standings = [
		{ seatId: 'a', name: 'Ann', alive: true, place: 1 },
		{ seatId: 'b', name: 'Bob', alive: true, place: 2 },
	];
	const battle = { mode: 'quick', winnerSeatId: 'a' };

	test('first capture', () => {
		const results = { reason: 'sudden_death', tiebreak: 'first_capture', standings };
		expect(describeOutcome({ battle, results, mySeatId: 'a' })).toMatchObject({
			outcome: 'victory', subtitle: 'You took the first piece in sudden death.',
		});
		expect(describeOutcome({ battle, results, mySeatId: 'b' })).toMatchObject({
			outcome: 'defeat', title: 'Defeated', subtitle: 'Ann took the first piece in sudden death. You placed 2nd.',
		});
	});

	test('lost on the count with your king still up: "Outscored", not "Defeated"', () => {
		for (const tiebreak of ['material', 'captures', 'moves']) {
			const results = { reason: 'sudden_death', tiebreak, standings };
			expect(describeOutcome({ battle, results, mySeatId: 'b' })).toMatchObject({ outcome: 'defeat', title: 'Outscored' });
		}
		// (a king the sea or a rival had already taken is still defeated)
		const gone = standings.map(r => (r.seatId === 'b' ? { ...r, alive: false } : r));
		expect(describeOutcome({ battle, results: { reason: 'sudden_death', tiebreak: 'material', standings: gone }, mySeatId: 'b' }).title)
			.toBe('Defeated');
	});

	test('material', () => {
		const results = { reason: 'sudden_death', tiebreak: 'material', standings };
		expect(describeOutcome({ battle, results, mySeatId: 'a' }).subtitle).toBe('You won on material after sudden death.');
		expect(describeOutcome({ battle, results, mySeatId: 'b' }).subtitle).toMatch(/^Ann won on material after sudden death\./);
	});

	test('level, then drowned together: the draw says sudden death was level', () => {
		const results = {
			reason: 'elimination', tiebreak: 'drowned_together', standings,
			suddenDeath: { outcome: 'level', scores: { material: { a: 30, b: 30 } } },
		};
		expect(describeOutcome({ battle: { mode: 'quick', winnerSeatId: null }, results, mySeatId: 'a' })).toMatchObject({
			outcome: 'draw', title: 'Swept away', subtitle: 'Sudden death ended level — the sea took both kings together. It’s a draw.',
		});
		const three = { ...results, standings: [...standings, { seatId: 'c', name: 'Cy' }] };
		expect(describeOutcome({ battle: { mode: 'quick' }, results: three, mySeatId: 'a' }).subtitle)
			.toMatch(/^Sudden death ended level — the sea took the last kings together\./);
		// A plain shared drowning (no sudden death) keeps its own words.
		expect(describeOutcome({ battle: { mode: 'quick' }, results: { tiebreak: 'drowned_together', standings }, mySeatId: 'a' }).subtitle)
			.toBe('The last kings went under together. It’s a draw.');
	});

	test('on time: the deciding scores, best first, and which score decided it', () => {
		const scores = {
			material: { a: 14, b: 11 }, captures: { a: 3, b: 5 }, moves: { a: 40, b: 38 },
		};
		const line = tiebreak => describeOutcome({
			battle, results: { reason: 'sudden_death', tiebreak, standings, suddenDeath: { outcome: tiebreak, scores } }, mySeatId: 'a',
		}).subtitle;
		expect(line('material')).toBe('You won on material after sudden death (14–11).');
		expect(line('captures')).toBe('You won sudden death on captures (5–3) — the armies were level.');
		expect(line('moves')).toBe('You won sudden death on moves (40–38) — armies and captures were level.');
		expect(describeOutcome({
			battle, results: { reason: 'sudden_death', tiebreak: 'material', standings, suddenDeath: { outcome: 'material', scores } }, mySeatId: 'b',
		}).subtitle).toBe('Ann won on material after sudden death (14–11). You placed 2nd.');
	});

	test('anything else keeps its own line', () => {
		expect(suddenDeathOutcomeLine({ reason: 'sea' }, 'Ann', true)).toBeNull();
		expect(describeOutcome({ battle, results: { reason: 'elimination', standings }, mySeatId: 'a' }).subtitle)
			.toBe('Last king above water.');
	});
});
