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
import { seaHudText } from '../../public/js/battle/seaOverlay.js';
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
	document.body.innerHTML = '';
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

test('the flash is a big centred alert that goes by itself', () => {
	jest.useFakeTimers();
	const el = flashSuddenDeath();
	expect(el.getAttribute('role')).toBe('alert');
	expect(el.textContent).toMatch(/^⚔ Sudden death — first capture wins/);
	jest.advanceTimersByTime(3000);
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
			outcome: 'defeat', subtitle: 'Ann took the first piece in sudden death. You placed 2nd.',
		});
	});

	test('material', () => {
		const results = { reason: 'sudden_death', tiebreak: 'material', standings };
		expect(describeOutcome({ battle, results, mySeatId: 'a' }).subtitle).toBe('You won on material after sudden death.');
		expect(describeOutcome({ battle, results, mySeatId: 'b' }).subtitle).toMatch(/^Ann won on material after sudden death\./);
	});

	test('level, then drowned together: the draw says sudden death was level', () => {
		const results = { reason: 'elimination', tiebreak: 'drowned_together', material: { a: 30, b: 30 }, standings };
		expect(describeOutcome({ battle: { mode: 'quick', winnerSeatId: null }, results, mySeatId: 'a' })).toMatchObject({
			outcome: 'draw', title: 'Swept away', subtitle: 'Sudden death ended level, then the last kings went under together. It’s a draw.',
		});
	});

	test('anything else keeps its own line', () => {
		expect(suddenDeathOutcomeLine({ reason: 'sea' }, 'Ann', true)).toBeNull();
		expect(describeOutcome({ battle, results: { reason: 'elimination', standings }, mySeatId: 'a' }).subtitle)
			.toBe('Last king above water.');
	});
});
