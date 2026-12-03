/**
 * Tests for the home-zone placement algorithm.
 *
 * The user-visible promise is "new players spawn near the cluster of
 * existing players". These tests guard against regressions where new
 * home zones drift away from the existing centroid.
 */

const BoardGenerator = require('../../server/boardGenerator');
const { BOARD_SETTINGS } = require('../../server/game/Constants');

const HZ_W = BOARD_SETTINGS.HOME_ZONE_WIDTH;
const HZ_H = BOARD_SETTINGS.HOME_ZONE_HEIGHT;

function makeZone(x, z, orientation = 0) {
	const isVertical = orientation === 1 || orientation === 3;
	return {
		x, z,
		width: isVertical ? HZ_H : HZ_W,
		height: isVertical ? HZ_W : HZ_H,
		orientation,
	};
}

function zoneCentre(zone) {
	return {
		x: zone.x + zone.width / 2,
		z: zone.z + zone.height / 2,
	};
}

describe('calculateHomePosition', () => {
	test('first player lands at the origin (offset for pawn space)', () => {
		const pos = BoardGenerator.calculateHomePosition(0, {}, HZ_W, HZ_H);
		expect(typeof pos.orientation).toBe('number');
		// The first player must always be within 8 units of origin so the
		// rest of the cluster forms around them.
		expect(Math.abs(pos.x)).toBeLessThanOrEqual(8);
		expect(Math.abs(pos.z)).toBeLessThanOrEqual(8);
	});

	test('second player is placed close to the existing zone, not flung far away', () => {
		const gameState = {
			homeZones: {
				p0: makeZone(0, 8, 0),
			},
		};
		const pos = BoardGenerator.calculateHomePosition(1, gameState, HZ_W, HZ_H);
		const newZone = makeZone(pos.x, pos.z, pos.orientation);
		const a = zoneCentre(gameState.homeZones.p0);
		const b = zoneCentre(newZone);
		const distance = Math.hypot(a.x - b.x, a.z - b.z);
		// Should be a real game-board distance, not 100+ units away.
		expect(distance).toBeLessThanOrEqual(60);
	});

	test('20th player is placed near the cluster centroid, not far from it', () => {
		// Seed a tightly-clustered ring of zones around the origin.
		const gameState = { homeZones: {} };
		const seedZones = [
			[0, 8, 0],
			[20, 0, 3],
			[-20, 0, 1],
			[0, -20, 2],
			[14, 14, 0],
			[-14, 14, 0],
			[14, -14, 2],
			[-14, -14, 2],
		];
		seedZones.forEach(([x, z, o], i) => {
			gameState.homeZones[`p${i}`] = makeZone(x, z, o);
		});

		const pos = BoardGenerator.calculateHomePosition(seedZones.length, gameState, HZ_W, HZ_H);
		const newZone = makeZone(pos.x, pos.z, pos.orientation);
		const newCentre = zoneCentre(newZone);

		// Centroid of seed zones.
		let sumX = 0, sumZ = 0;
		Object.values(gameState.homeZones).forEach(zone => {
			const c = zoneCentre(zone);
			sumX += c.x;
			sumZ += c.z;
		});
		const centroid = {
			x: sumX / Object.keys(gameState.homeZones).length,
			z: sumZ / Object.keys(gameState.homeZones).length,
		};
		const distance = Math.hypot(centroid.x - newCentre.x, centroid.z - newCentre.z);
		// Should land within 60 units of the cluster, not 100+ like the
		// old "always spawn relative to origin" behaviour did.
		expect(distance).toBeLessThanOrEqual(60);
	});

	test('placement returns a valid orientation in [0,3]', () => {
		const gameState = { homeZones: { p0: makeZone(0, 8, 0) } };
		const pos = BoardGenerator.calculateHomePosition(1, gameState, HZ_W, HZ_H);
		expect([0, 1, 2, 3]).toContain(pos.orientation);
	});

	test('new placement never overlaps an existing zone', () => {
		const gameState = { homeZones: { p0: makeZone(0, 8, 0) } };
		const pos = BoardGenerator.calculateHomePosition(1, gameState, HZ_W, HZ_H);
		const existing = gameState.homeZones.p0;
		const newW = (pos.orientation === 1 || pos.orientation === 3) ? HZ_H : HZ_W;
		const newH = (pos.orientation === 1 || pos.orientation === 3) ? HZ_W : HZ_H;

		const overlapsX = !(pos.x + newW <= existing.x || pos.x >= existing.x + existing.width);
		const overlapsZ = !(pos.z + newH <= existing.z || pos.z >= existing.z + existing.height);
		expect(overlapsX && overlapsZ).toBe(false);
	});

	test('a cluster far from the origin is still the placement anchor', () => {
		const gameState = {
			homeZones: { p0: makeZone(7218, 1893, 0) },
			players: { p0: { id: 'p0' } },
		};
		const pos = BoardGenerator.calculateHomePosition(1, gameState, HZ_W, HZ_H);
		const distance = Math.hypot(pos.x - 7218, pos.z - 1893);
		expect(distance).toBeLessThanOrEqual(80);
	});

	test('stale battle-arena home zones do not drag organic placement', () => {
		const gameState = {
			homeZones: {
				p0: makeZone(0, 8, 0),
				battleGhost: makeZone(2000, 2000, 0),
			},
			players: { p0: { id: 'p0' } },
		};
		const pos = BoardGenerator.calculateHomePosition(1, gameState, HZ_W, HZ_H);
		expect(Math.hypot(pos.x, pos.z)).toBeLessThanOrEqual(80);
	});
});

describe('new kingdoms keep clear of raids under way', () => {
	const { RAIDER_CLEARANCE, activeRaidThreats, raiderDistance } = BoardGenerator;
	const { makeShipItem } = require('../../server/battle/shipRules');
	const { findHomeZonePosition } = require('../../server/game/GameUtilities');

	function world({ raiders = [], passengers = [] } = {}) {
		const state = {
			homeZones: { p0: makeZone(0, 8, 0), bot: makeZone(60, 8, 0) },
			players: { p0: { id: 'p0' }, bot: { id: 'bot', isComputer: true } },
			board: { cells: {} },
			chessPieces: [],
		};
		raiders.forEach(([x, z, more = {}], i) => {
			state.chessPieces.push({
				id: `r${i}`, type: 'KNIGHT', player: 'bot', position: { x, z },
				raid: { startedAt: 0, deadline: Date.now() + 60_000, captures: 0 }, ...more,
			});
		});
		passengers.forEach(([x, z, type = 'KNIGHT'], i) => {
			state.board.cells[`${x},${z}`] = [makeShipItem({ shipId: `s${i}`, player: 'bot', battleId: null, homeSeatId: 'bot', readyAt: 0 })];
			state.chessPieces.push({ id: `s${i}p`, type, player: 'bot', position: { x, z } });
		});
		return state;
	}

	const nearestZoneDistance = (state, pos) => {
		const c = zoneCentre(makeZone(pos.x, pos.z, pos.orientation));
		return Math.min(...Object.values(state.homeZones).map(zone => {
			const zc = zoneCentre(zone);
			return Math.hypot(zc.x - c.x, zc.z - c.z);
		}));
	};

	test('the clearance is past the 2026-11-26 raider (~30 squares) and a knight\'s walk in the 90 s shelter', () => {
		expect(RAIDER_CLEARANCE).toBeGreaterThanOrEqual(36);
		expect(RAIDER_CLEARANCE).toBeLessThanOrEqual(48);
	});

	test('threats: pieces on a live raid and passengers aboard world ships, nothing else', () => {
		const state = world({
			raiders: [[10, 10], [11, 11, { raid: { deadline: Date.now() - 1 } }]],
			passengers: [[20, 20]],
		});
		state.chessPieces.push({ id: 'home', type: 'ROOK', player: 'bot', position: { x: 30, z: 30 } });
		// A raider of a fallen kingdom no longer counts.
		state.players.gone = { id: 'gone', eliminated: true };
		state.chessPieces.push({ id: 'g', type: 'KNIGHT', player: 'gone', position: { x: 40, z: 40 }, raid: { deadline: Date.now() + 1000 } });
		expect(activeRaidThreats(state)).toEqual([{ x: 10, z: 10 }, { x: 20, z: 20 }]);
	});

	test('distance is measured from the home rectangle, vertical zones included', () => {
		expect(raiderDistance([{ x: 3, z: 1 }], 0, 0, 0, HZ_W, HZ_H)).toBe(0);
		expect(raiderDistance([{ x: 20, z: 0 }], 0, 0, 0, HZ_W, HZ_H)).toBe(13);
		// Vertical: 2 wide, 8 deep.
		expect(raiderDistance([{ x: 5, z: 7 }], 0, 0, 1, HZ_W, HZ_H)).toBe(4);
		expect(raiderDistance([], 0, 0, 0, HZ_W, HZ_H)).toBe(Infinity);
	});

	test('a new kingdom is placed at least RAIDER_CLEARANCE from a raider, still near the others', () => {
		for (let i = 0; i < 40; i++) {
			// A knight raiding just north of p0, a laden ship east of it.
			const state = world({ raiders: [[4, 40]], passengers: [[30, 9]] });
			const pos = BoardGenerator.calculateHomePosition(2, state, HZ_W, HZ_H);
			expect(raiderDistance(activeRaidThreats(state), pos.x, pos.z, pos.orientation, HZ_W, HZ_H))
				.toBeGreaterThanOrEqual(RAIDER_CLEARANCE);
			expect(nearestZoneDistance(state, pos)).toBeLessThanOrEqual(60);
		}
	});

	test('raids everywhere: still placed near the cluster, as far from them as it could find', () => {
		const raiders = [];
		for (let x = -120; x <= 180; x += 24) {
			for (let z = -120; z <= 140; z += 24) raiders.push([x, z]);
		}
		for (let i = 0; i < 10; i++) {
			const state = world({ raiders });
			const pos = BoardGenerator.calculateHomePosition(2, state, HZ_W, HZ_H);
			expect([0, 1, 2, 3]).toContain(pos.orientation);
			expect(nearestZoneDistance(state, pos)).toBeLessThanOrEqual(60);
			// Not on top of a raider when there was room to keep away.
			expect(raiderDistance(activeRaidThreats(state), pos.x, pos.z, pos.orientation, HZ_W, HZ_H))
				.toBeGreaterThanOrEqual(5);
		}
	});

	test('findHomeZonePosition (how joiners are placed) keeps the clearance too', () => {
		for (let i = 0; i < 20; i++) {
			const state = world({ passengers: [[4, -30]], raiders: [[4, 45]] });
			const zone = findHomeZonePosition(state);
			expect(raiderDistance(activeRaidThreats(state), zone.x, zone.z, zone.orientation, HZ_W, HZ_H))
				.toBeGreaterThanOrEqual(RAIDER_CLEARANCE);
			expect(nearestZoneDistance(state, zone)).toBeLessThanOrEqual(60);
		}
	});
});
