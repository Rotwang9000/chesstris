/**
 * Tide (Viking): rowers shore up the sea wall. A longship moored against
 * the wall when a flood is due holds it back (hidden mechanic).
 */

const World = require('../../server/world/World');
const Sessions = require('../../server/world/Sessions');
const fixtures = require('./shipFixtures');
const sea = require('../../server/battle/sea');
const seaPlan = require('../../server/battle/seaPlan');
const ships = require('../../server/battle/ships');
const { createBattleManager } = require('../../server/battle/BattleManager');

let emitted;

function manager() {
	return createBattleManager({
		gameManager: fixtures.managers(),
		aiRunner: { startAiPlayer: () => {}, stopAiPlayer: () => {} },
		broadcaster: { broadcastGameUpdate: () => {} },
		persistence: { markDirty: () => {} },
		lifecycleService: { removePlayerCompletely: id => World.removePlayer(id) },
		io: { to: () => ({ emit: () => {} }) },
	});
}

/** A Viking tide battle (two seats, kings deep inside) with its wall ring at band 15. */
function tideBattle({ edition = 'viking' } = {}) {
	fixtures.vikingWorld({ mode: 'tide', edition });
	const battle = fixtures.battle();
	battle.seaPlan = sea.planForBattle(battle, { timeScale: 1 });
	battle.tide = sea.newTideState();
	battle.seaRev = 0;
	battle.seaSunkUntil = battle.startedAt;
	fixtures.piece('k0', 'KING', 0, -2, { player: 's0' });
	fixtures.piece('k1', 'KING', 0, 2, { player: 's1' });
	for (const { dx, dz } of seaPlan.bandCells(16)[15]) {
		const { x, z } = fixtures.at(dx, dz);
		World.getWorld().board.cells[`${x},${z}`] = [{ type: 'tetromino', player: null, battleRing: battle.id, color: '#8a8a99' }];
	}
	return battle;
}

const flood = (battle, k) => seaPlan.floodAt(battle.seaPlan, battle.tide.holds, k);
const settled = battle => flood(battle, 0) - 20000;

beforeEach(() => {
	emitted = [];
	jest.spyOn(Sessions, 'emitToPlayerSockets').mockImplementation((playerId, event, payload) => {
		emitted.push({ playerId, event, payload });
		return 1;
	});
	jest.spyOn(Sessions, 'isOnline').mockReturnValue(true);
	jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('who is shoring', () => {
	test('a sailed, settled ship next to the wall shores for its holder', () => {
		const battle = tideBattle();
		fixtures.ship(0, -14, { player: 's0', readyAt: settled(battle) });
		const found = ships.shoringSeats(World.getWorld(), battle, flood(battle, 0), { floodingBand: 16 });
		expect(Object.keys(found)).toEqual(['s0']);
		expect(found.s0).toEqual([fixtures.at(0, -15)]);
	});

	test.each([
		['never sailed', () => 0],
		['still rowing', b => flood(b, 0) + 1000],
		['settled under 10 s', b => flood(b, 0) - 9000],
	])('refused when %s', (_label, readyAt) => {
		const battle = tideBattle();
		fixtures.ship(0, -14, { player: 's0', readyAt: readyAt(battle) });
		expect(ships.shoringSeats(World.getWorld(), battle, flood(battle, 0), { floodingBand: 16 })).toEqual({});
	});

	test('refused when not next to the wall, in the flooding band, or the holder is out', () => {
		const battle = tideBattle();
		const now = flood(battle, 0);
		fixtures.ship(0, -12, { player: 's0', readyAt: settled(battle) });
		expect(ships.shoringSeats(World.getWorld(), battle, now, { floodingBand: 16 })).toEqual({});
		// Band 15 ship, flooding band 15.
		World.getWorld().board.cells[`${fixtures.at(0, -12).x},${fixtures.at(0, -12).z}`] = undefined;
		fixtures.ship(3, -14, { player: 's0', readyAt: settled(battle), shipId: 'b' });
		const band = seaPlan.bandOf(3, -14);
		expect(ships.shoringSeats(World.getWorld(), battle, now, { floodingBand: band })).toEqual({});
		expect(Object.keys(ships.shoringSeats(World.getWorld(), battle, now, { floodingBand: 16 }))).toEqual(['s0']);
		expect(ships.shoringSeats(World.getWorld(), battle, now, { floodingBand: 16, isAlive: s => s.seatId !== 's0' })).toEqual({});
	});

	test('a seized ship shores for whoever holds it; standard tide never shores', () => {
		const battle = tideBattle();
		fixtures.ship(0, -14, { player: 's1', homeSeatId: 's0', readyAt: settled(battle) });
		expect(Object.keys(ships.shoringSeats(World.getWorld(), battle, flood(battle, 0), { floodingBand: 16 }))).toEqual(['s1']);
		const standard = tideBattle({ edition: 'standard' });
		fixtures.ship(0, -14, { player: 's0', readyAt: settled(standard) });
		expect(ships.shoringSeats(World.getWorld(), standard, flood(standard, 0), { floodingBand: 16 })).toEqual({});
	});
});

describe('holding the flood', () => {
	test('one seat holds 15 s: the flood waits, every later flood moves, battle_sea goes out, toast once', () => {
		const battle = tideBattle();
		const m = manager();
		fixtures.ship(0, -14, { player: 's0', readyAt: settled(battle) });
		fixtures.ship(1, -14, { player: 's0', readyAt: settled(battle), shipId: 'second' });
		const due = flood(battle, 0);
		const second = flood(battle, 1);
		const outer = fixtures.at(0, -16);
		World.getWorld().board.cells[`${outer.x},${outer.z}`] = [{ type: 'tetromino', player: null, battleRing: battle.id }];

		m.seaTick({ now: due });
		expect(battle.tide.holds).toEqual([15000]);   // two ships, one seat: 15 s
		expect(battle.tide.decided).toBe(0);
		expect(battle.tide.flooded).toBe(-1);
		expect(World.getWorld().board.cells[`${outer.x},${outer.z}`]).toBeDefined();
		expect(flood(battle, 1)).toBe(second + 15000);
		expect(battle.tide.shoredMs).toEqual({ s0: 15000 });
		expect(battle.tide.shorers.map(c => [c.x - fixtures.CENTRE.x, c.z - fixtures.CENTRE.z])).toEqual([[0, -15], [1, -15]]);
		const seaEvents = emitted.filter(e => e.event === 'battle_sea');
		expect(seaEvents.map(e => e.playerId).sort()).toEqual(['h0', 'h1']);
		expect(seaEvents[0].payload.sea).toMatchObject({ rev: 1, holds: [15000], decided: 0 });
		const toasts = emitted.filter(e => e.event === 'server_toast');
		expect(toasts).toHaveLength(1);
		expect(toasts[0].playerId).toBe('h0');
		expect(toasts[0].payload.message).toMatch(/rowers shore up the sea wall/);

		// Held once: at the new time it floods even with the ship still there.
		m.seaTick({ now: due + 14999 });
		expect(battle.tide.flooded).toBe(-1);
		m.seaTick({ now: due + 15000 });
		expect(battle.tide.flooded).toBe(0);
		expect(battle.tide.holds).toEqual([15000]);
		expect(World.getWorld().board.cells[`${outer.x},${outer.z}`]).toBeUndefined();
	});

	test('two seats hold 30 s; the toast goes once per seat per battle', () => {
		const battle = tideBattle();
		const m = manager();
		fixtures.ship(0, -14, { player: 's0', readyAt: settled(battle) });
		fixtures.ship(0, 14, { player: 's1', readyAt: settled(battle), shipId: 'other' });
		m.seaTick({ now: flood(battle, 0) });
		expect(battle.tide.holds).toEqual([30000]);
		expect(battle.tide.shoredMs).toEqual({ s0: 15000, s1: 15000 });
		expect(emitted.filter(e => e.event === 'server_toast').map(e => e.playerId).sort()).toEqual(['h0', 'h1']);

		// Next flood: band 15 (the ring) goes. Ships are next to band 14
		// wall now (raised at flood 0)? They sit IN band 14 (a gap), next to
		// band 15 ring cells which are flooding — still against the wall.
		emitted.length = 0;
		m.seaTick({ now: flood(battle, 0) });
		m.seaTick({ now: flood(battle, 1) });
		expect(battle.tide.decided).toBe(1);
		expect(emitted.filter(e => e.event === 'server_toast')).toHaveLength(0);
	});

	test('the total is capped at 300 s; with every flood held the battle still ends by 25:30', () => {
		const battle = tideBattle();
		battle.tide.holds = Array(10).fill(29000);
		battle.tide.decided = 9;
		battle.tide.flooded = 9;
		expect(seaPlan.clipHold(battle.seaPlan, battle.tide.holds, 10, 30000)).toBe(10000);
		battle.tide.holds = Array(17).fill(30000);
		const clipped = [];
		let used = 0;
		for (let k = 0; k < 17; k++) {
			const h = seaPlan.clipHold(battle.seaPlan, clipped, k, 30000);
			clipped[k] = h;
			used += h;
		}
		expect(used).toBe(300000);
		battle.tide.holds = clipped;
		const end = sea.seaEndMs(battle) - battle.startedAt;
		expect(end).toBe(1500000);
		expect(end + 30000).toBeLessThanOrEqual(25.5 * 60 * 1000);
	});

	test('holds survive a save and reload with identical sink times', () => {
		const battle = tideBattle();
		const m = manager();
		fixtures.ship(0, -14, { player: 's0', readyAt: settled(battle) });
		m.seaTick({ now: flood(battle, 0) });
		const copy = JSON.parse(JSON.stringify(battle));
		for (const [dx, dz] of [[0, 0], [0, -10], [5, 5], [0, -16]]) {
			const { x, z } = fixtures.at(dx, dz);
			expect(sea.sinkAtMs(copy, x, z)).toBe(sea.sinkAtMs(battle, x, z));
		}
		expect(sea.publicSea(copy, 1)).toEqual(sea.publicSea(battle, 1));
	});

	test('the results card learns how long each seat held the sea', () => {
		const battle = tideBattle();
		const m = manager();
		fixtures.ship(0, -14, { player: 's0', readyAt: settled(battle) });
		m.seaTick({ now: flood(battle, 0) });
		World.getWorld().chessPieces = World.getWorld().chessPieces.filter(p => p.id !== 'k1');
		m.tick({ now: flood(battle, 0) + 1 });
		const finished = emitted.find(e => e.event === 'battle_finished');
		const rows = Object.fromEntries(finished.payload.results.standings.map(r => [r.seatId, r.shoredMs]));
		expect(rows).toEqual({ s0: 15000, s1: 0 });
	});

	test('a ship the wall closes round is not trapped by it in Tide', () => {
		const battle = tideBattle();
		const spot = fixtures.ship(0, -14, { player: 's0', readyAt: settled(battle) });
		for (const [dx, dz] of [[1, -14], [-1, -14]]) {
			const { x, z } = fixtures.at(dx, dz);
			World.getWorld().board.cells[`${x},${z}`] = [{ type: 'tetromino', player: null, battleRing: battle.id }];
		}
		fixtures.land(0, -13);
		expect(ships.isTrapped(World.getWorld(), spot.x, spot.z)).toBe(true);
		expect(ships.isTrapped(World.getWorld(), spot.x, spot.z, battle)).toBe(false);
	});
});
