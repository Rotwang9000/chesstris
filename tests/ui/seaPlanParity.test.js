/**
 * @jest-environment jsdom
 *
 * The client's sea plan is GENERATED from the server's
 * (scripts/gen-sea-plan-client.js): it must be current, and the client's
 * sea answers (sink times, warnings, play radius) must equal the server's
 * for Quick fronts and Tide floods, holds and downtime included.
 */

import fs from 'fs';
import * as client from '../../public/js/battle/seaPlanClient.js';
import {
	seaSinkAt, cellsSinkingBetween, playRadiusAt, seaBlocksAt, seaKindOf, tideNextFlood,
} from '../../public/js/battle/battleRules.js';
import { seaHudText, sinkReachedCells, activeShorers } from '../../public/js/battle/seaOverlay.js';
import { placeLabel, shoredLines, describeOutcome } from '../../public/js/battle/battleResults.js';

const server = require('../../server/battle/seaPlan');
const serverSea = require('../../server/battle/sea');
const gen = require('../../scripts/gen-sea-plan-client');

const START = 1_800_000_000_000;

function serverBattle({ mode = 'quick', seatCount = 2, timeScale = 1 } = {}) {
	const battle = {
		id: 'bP', mode, status: 'active', centre: { x: 2128, z: 2064 },
		playRadius: seatCount >= 3 ? 16 : 14, seatCount, startedAt: START,
	};
	battle.seaPlan = serverSea.planForBattle(battle, { timeScale });
	if (mode === 'tide') battle.tide = serverSea.newTideState();
	return battle;
}

function clientBattle(battle) {
	return { id: battle.id, centre: battle.centre, playRadius: battle.playRadius, sea: serverSea.publicSea(battle, START) };
}

describe('generated mirror', () => {
	test('is up to date with server/battle/seaPlan.js (npm run gen:sea-plan)', () => {
		expect(fs.readFileSync(gen.TARGET, 'utf8')).toBe(gen.generate());
	});

	test('exports exactly what the server module exports', () => {
		expect(Object.keys(client).sort()).toEqual(Object.keys(server).sort());
	});

	test('the same answers on the same plans', () => {
		for (const mode of ['fronts', 'tide']) {
			for (const seats of [2, 3, 4]) {
				const outer = seats >= 3 ? 18 : 16;
				const a = server.buildPlan({ mode, seatCount: seats, outerBand: outer, startedAt: START, timeScale: 0.2 });
				const b = client.buildPlan({ mode, seatCount: seats, outerBand: outer, startedAt: START, timeScale: 0.2 });
				expect(b).toEqual(a);
				const holds = [0, 3000, 0, 6000];
				for (let dx = -outer; dx <= outer; dx += 3) {
					for (let dz = -outer; dz <= outer; dz += 2) {
						expect(client.planSinkAt(b, holds, dx, dz)).toBe(server.planSinkAt(a, holds, dx, dz));
					}
				}
				expect(client.planEnd(b, holds)).toBe(server.planEnd(a, holds));
			}
		}
	});
});

describe('client sea on a v2 battle', () => {
	test.each([
		['quick', 2], ['quick', 4], ['tide', 2], ['tide', 3],
	])('%s, %i seats: sink times and the warning list match the server', (mode, seatCount) => {
		const battle = serverBattle({ mode, seatCount });
		if (mode === 'tide') {
			battle.tide.holds = [0, 15000];
			battle.tide.decided = 1;
			battle.seaPlan.offsetMs = 60000; // a restart's pause
		}
		const c = clientBattle(battle);
		expect(c.sea.cellMs).toBeUndefined();
		const r = serverSea.outerBand(battle) + 1;
		for (let x = battle.centre.x - r; x <= battle.centre.x + r; x++) {
			for (let z = battle.centre.z - r; z <= battle.centre.z + r; z++) {
				expect(seaSinkAt(c, x, z)).toBe(serverSea.sinkAtMs(battle, x, z));
			}
		}
		const from = serverSea.seaStartMs(battle) + 30000;
		const until = from + 120000;
		expect(cellsSinkingBetween(c, from, until).map(({ x, z, t }) => ({ x, z, t })))
			.toEqual(serverSea.cellsSinkingBetween(battle, from, until).map(({ x, z, t }) => ({ x, z, t })));
		for (const t of [START, from, until, START + 900000]) {
			expect(playRadiusAt(c, t)).toBe(serverSea.playRadiusAt(battle, t));
		}
	});

	test('quick: one block per front, all on the same step', () => {
		const c = clientBattle(serverBattle({ seatCount: 4 }));
		const t = c.sea.startsAt + 10.5 * c.sea.stepMs;
		const blocks = seaBlocksAt(c, t);
		expect(blocks).toHaveLength(4);
		expect(new Set(blocks.map(b => b.index))).toEqual(new Set([10]));
		for (const b of blocks) expect(seaSinkAt(c, b.x, b.z)).toBe(c.sea.startsAt + 10 * c.sea.stepMs);
		expect(seaBlocksAt(c, c.sea.startsAt - 1)).toEqual([]);
	});

	test('quick: every block glides to the cell beside it, never across the arena', () => {
		for (const seatCount of [2, 4]) {
			const c = clientBattle(serverBattle({ seatCount }));
			let prev = null;
			let worst = 0;
			for (let t = c.sea.startsAt + 1; t < c.sea.endsAt; t += c.sea.stepMs) {
				const blocks = seaBlocksAt(c, t);
				for (const b of blocks) worst = Math.max(worst, Math.hypot(b.nextX - b.x, b.nextZ - b.z));
				// Each block arrives where it was gliding to.
				if (prev && prev.length === blocks.length) {
					prev.forEach((p, m) => expect([blocks[m].x, blocks[m].z]).toEqual([p.nextX, p.nextZ]));
				}
				prev = blocks;
			}
			expect(worst).toBeLessThanOrEqual(1.5);
		}
	});

	test('tide: no block, and the next flood is the outer band', () => {
		const c = clientBattle(serverBattle({ mode: 'tide' }));
		expect(seaKindOf(c.sea)).toBe('tide');
		expect(seaBlocksAt(c, c.sea.startsAt + 1)).toEqual([]);
		expect(tideNextFlood(c, START)).toEqual({ k: 0, band: 16, t: START + 180000 });
	});
});

describe('client sinking', () => {
	function boardOf(battle, offsets) {
		const cells = {};
		for (const [dx, dz] of offsets) cells[`${battle.centre.x + dx},${battle.centre.z + dz}`] = [{ type: 'tetromino' }];
		return { cells };
	}

	test('quick: each step sinks one cell per front', () => {
		const c = clientBattle(serverBattle({ seatCount: 2 }));
		c.id = 'sink-fronts';
		const board = boardOf(c, [[0, -16], [0, 16], [1, -16], [-1, 16], [16, 0]]);
		expect(sinkReachedCells(board, c, c.sea.startsAt).sort()).toEqual([`${c.centre.x},${c.centre.z - 16}`, `${c.centre.x},${c.centre.z + 16}`].sort());
		expect(sinkReachedCells(board, c, c.sea.startsAt + c.sea.stepMs)).toHaveLength(2);
		expect(board.cells[`${c.centre.x + 16},${c.centre.z}`]).toBeDefined();
	});

	test('tide: never sinks cells locally (a held flood must not sink and pop back)', () => {
		const c = clientBattle(serverBattle({ mode: 'tide' }));
		c.id = 'sink-tide';
		const board = boardOf(c, [[0, -16], [16, 0]]);
		expect(sinkReachedCells(board, c, START + 10 * 60 * 1000)).toEqual([]);
		expect(Object.keys(board.cells)).toHaveLength(2);
	});

	test('a v2 sea of a shape this client does not know sinks nothing', () => {
		const c = clientBattle(serverBattle());
		c.id = 'sink-unknown';
		c.sea = { ...c.sea, kind: 'whirlpool' };
		const board = boardOf(c, [[0, -16]]);
		expect(seaSinkAt(c, c.centre.x, c.centre.z - 16)).toBe(Infinity);
		expect(sinkReachedCells(board, c, START + 10 * 60 * 1000)).toEqual([]);
		// …as an old bundle (which needs cellMs) does with any v2 sea.
		expect(c.sea.cellMs).toBeUndefined();
	});
});

describe('HUD and results', () => {
	test('tide countdown strings', () => {
		const c = clientBattle(serverBattle({ mode: 'tide' }));
		expect(seaHudText(c.sea, START + 19000)).toBe('🌊 The tide turns in 2:41');
		const first = START + 180000;
		expect(seaHudText(c.sea, first + 63750 - 48000)).toBe('🌊 Next tide in 0:48 · arena gone in ~16:45');
		expect(seaHudText(c.sea, START + 1200001)).toBe('');
	});

	test('quick countdown strings', () => {
		const c = clientBattle(serverBattle());
		expect(seaHudText(c.sea, START + 17000)).toBe('🌊 The sea starts rising in 23s');
		expect(seaHudText(c.sea, START + 84800)).toBe('🌊 The sea is rising — arena gone in 5:00');
	});

	test('braces stay until their band floods', () => {
		const c = clientBattle(serverBattle({ mode: 'tide' }));
		c.sea.shorers = [{ x: 1, z: 2, band: 15 }, { x: 3, z: 4, band: 14 }];
		expect(activeShorers(c, START).map(s => s.band)).toEqual([15, 14]);
		expect(activeShorers(c, START + 180000 + 63750).map(s => s.band)).toEqual([14]);
	});

	test('kings drowned together share 1st; the shored line', () => {
		const results = {
			reason: 'elimination', tiebreak: 'drowned_together',
			standings: [
				{ seatId: 'a', name: 'Ann', place: 1, tied: true, alive: false, knockedOutBy: 'the sea', shoredMs: 45000 },
				{ seatId: 'b', name: 'Bob', place: 1, tied: true, alive: false, knockedOutBy: 'the sea', shoredMs: 0 },
			],
		};
		const battle = { mode: 'tide', winnerSeatId: null };
		expect(results.standings.map(r => placeLabel(r, results, battle))).toEqual(['=1st', '=1st']);
		expect(shoredLines(results)).toEqual(['⚓ Ann held back the sea +0:45']);
		expect(describeOutcome({ battle, results, mySeatId: 'a' })).toMatchObject({ outcome: 'draw', title: 'Swept away' });
		expect(placeLabel({ place: 3, tied: true }, results, battle)).toBe('=3rd');
		expect(placeLabel({ place: 2 }, results, { winnerSeatId: 'x' })).toBe('2nd');
	});
});
