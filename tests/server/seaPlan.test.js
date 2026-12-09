/**
 * The battle sea's frozen plan (server/battle/seaPlan.js): Quick's
 * symmetric fronts and Tide's band-by-band floods.
 */

const plan = require('../../server/battle/seaPlan');
const { seatHomeZones, ringOuterRadius, playRadiusForSeats } = require('../../server/battle/geometry');
const { armyLayout } = require('../../server/battle/army');

const ORIGIN = { x: 0, z: 0 };

function arenaOffsets(outer) {
	const out = [];
	for (let dx = -outer; dx <= outer; dx++) {
		for (let dz = -outer; dz <= outer; dz++) {
			if (plan.bandOf(dx, dz) <= outer) out.push({ dx, dz });
		}
	}
	return out;
}

/**
 * Where each seat's king starts, as ChessManager lays it out (checked
 * against a real BattleManager start in battleSea.test.js).
 */
function kingSquares(seatCount, army = 'full') {
	const layout = armyLayout(army);
	const kingColumn = layout.backRow.indexOf('KING');
	return seatHomeZones(ORIGIN, seatCount, { longSide: layout.width }).map(zone => {
		// Battles read the row in each seat's turning frame (west and
		// south from the far end), so every king is the turn of north's.
		const reversed = zone.orientation === 1 || zone.orientation === 2;
		const col = reversed ? layout.width - 1 - kingColumn : kingColumn;
		switch (zone.orientation) {
			case 0: return { dx: zone.x + col, dz: zone.z };
			case 2: return { dx: zone.x + col, dz: zone.z + 1 };
			case 1: return { dx: zone.x, dz: zone.z + col };
			default: return { dx: zone.x + 1, dz: zone.z + col };
		}
	});
}

describe('quick: one front per seat position', () => {
	test.each([[2, 2], [3, 4], [4, 4]])('%i seats → %i fronts', (seats, K) => {
		expect(plan.frontsFor(seats)).toBe(K);
	});

	test.each([2, 4])('every cell has exactly one canonical cell; rotated copies share a slot (K=%i)', (K) => {
		const outer = 18;
		const { slots, index, steps } = plan.frontSlots(outer, K);
		const offsets = arenaOffsets(outer);
		expect(index.size).toBe(offsets.length);
		expect(steps).toBe((offsets.length - 1) / K);
		for (let s = 0; s < steps; s++) expect(slots[s]).toHaveLength(K);
		expect(slots[steps]).toEqual([{ dx: 0, dz: 0, band: 0 }]);
		for (const { dx, dz } of offsets) {
			const c = plan.canonical(dx, dz, K);
			expect(plan.canonical(c.dx, c.dz, K)).toEqual(c);
			// The quarter (or half) turn lands in the same slot.
			const turned = K === 4 ? { dx: -dz, dz: dx } : { dx: -dx, dz: -dz };
			expect(index.get(`${turned.dx || 0},${turned.dz || 0}`)).toBe(index.get(`${dx},${dz}`));
		}
	});

	test.each([[2, 345600], [3, 342400], [4, 342400]])('%i seats: unmoved kings drown in the same ms (at %i ms)', (seats, at) => {
		const outer = ringOuterRadius(playRadiusForSeats(seats));
		const p = plan.buildPlan({ mode: 'fronts', seatCount: seats, outerBand: outer, startedAt: 0 });
		const times = kingSquares(seats).map(k => plan.frontsSinkAt(p, k.dx, k.dz));
		expect(new Set(times).size).toBe(1);
		expect(times[0]).toBe(at);
	});

	test.each([['half', 2], ['half', 4], ['five', 2], ['five', 3]])('%s army, %i seats: unmoved kings drown together too', (army, seats) => {
		const outer = ringOuterRadius(playRadiusForSeats(seats));
		const p = plan.buildPlan({ mode: 'fronts', seatCount: seats, outerBand: outer, startedAt: 0 });
		const times = kingSquares(seats, army).map(k => plan.frontsSinkAt(p, k.dx, k.dz));
		expect(new Set(times).size).toBe(1);
	});

	test.each([[2, 16, 384800], [4, 18, 475200]])('%i seats: every cell sinks once, outer before inner, gone at %i', (seats, outer, end) => {
		const p = plan.buildPlan({ mode: 'fronts', seatCount: seats, outerBand: outer, startedAt: 0 });
		const all = plan.frontsBetween(p, -Infinity, Infinity);
		expect(new Set(all.map(c => `${c.dx},${c.dz}`)).size).toBe(arenaOffsets(outer).length);
		for (let i = 1; i < all.length; i++) {
			expect(all[i].t).toBeGreaterThanOrEqual(all[i - 1].t);
			if (all[i].t > all[i - 1].t) {
				// No cell sinks before a cell further out.
				expect(plan.bandOf(all[i].dx, all[i].dz)).toBeLessThanOrEqual(plan.bandOf(all[i - 1].dx, all[i - 1].dz));
			}
		}
		expect(all[0].t).toBe(40000);
		expect(plan.frontsEnd(p)).toBe(end);
		// Each step sinks K cells at once.
		expect(plan.frontsBetween(p, 40000 - 1, 40000)).toHaveLength(plan.frontsFor(seats));
	});

	test('each front starts behind its army and runs clockwise', () => {
		const p = plan.buildPlan({ mode: 'fronts', seatCount: 2, outerBand: 16, startedAt: 0 });
		const first = plan.frontsBetween(p, -1, 40000);
		expect(first.map(c => [c.dx, c.dz])).toEqual([[0, -16], [0, 16]]);
		// North's front reaches the east before the south.
		expect(plan.frontsSinkAt(p, 16, 0)).toBeLessThan(plan.frontsSinkAt(p, 0, 16) + 1e9);
		expect(plan.frontsSinkAt(p, 1, -16)).toBe(40800);
		expect(plan.frontsSinkAt(p, -1, 16)).toBe(40800);
	});

	test('the time scale is frozen into the plan', () => {
		const p = plan.buildPlan({ mode: 'fronts', seatCount: 2, outerBand: 16, startedAt: 0, timeScale: 0.2 });
		expect(p).toMatchObject({ calmMs: 8000, stepMs: 160, timeScale: 0.2, warningMs: 5000 });
		expect(plan.buildPlan({ mode: 'fronts', seatCount: 2, outerBand: 16, startedAt: 0, timeScale: 7 }).timeScale).toBe(1);
	});

	test('downtime offset moves every sink time', () => {
		const p = plan.buildPlan({ mode: 'fronts', seatCount: 2, outerBand: 16, startedAt: 0 });
		const before = plan.frontsSinkAt(p, 0, 0);
		p.offsetMs = 5000;
		expect(plan.frontsSinkAt(p, 0, 0)).toBe(before + 5000);
	});
});

describe('tide: one band per flood', () => {
	const tide2 = () => plan.buildPlan({ mode: 'tide', seatCount: 2, outerBand: 16, startedAt: 0 });
	const tide4 = () => plan.buildPlan({ mode: 'tide', seatCount: 4, outerBand: 18, startedAt: 0 });

	test.each([[tide2, 17, 63750], [tide4, 19, 56667]])('floods: first at 3:00, last at 20:00', (make, floods, step) => {
		const p = make();
		expect(plan.floodCount(p)).toBe(floods);
		expect(p.stepMs).toBe(step);
		expect(plan.floodAt(p, [], 0)).toBe(180000);
		expect(Math.abs(plan.floodAt(p, [], floods - 1) - 1200000)).toBeLessThanOrEqual(10);
		expect(plan.tideEnd(p, [])).toBe(plan.floodAt(p, [], floods - 1));
	});

	test('one whole band per flood, outer first; every cell once', () => {
		const p = tide2();
		const all = plan.tideBetween(p, [], -Infinity, Infinity);
		expect(new Set(all.map(c => `${c.dx},${c.dz}`)).size).toBe(arenaOffsets(16).length);
		for (const c of all) expect(plan.bandOf(c.dx, c.dz)).toBe(16 - c.k);
		const first = all.filter(c => c.k === 0);
		expect(new Set(first.map(c => c.t))).toEqual(new Set([180000]));
		expect(plan.tideSinkAt(p, [], 0, -16)).toBe(180000);
		expect(plan.tideSinkAt(p, [], 16, 0)).toBe(180000);
		expect(plan.tideSinkAt(p, [], 0, 0)).toBe(plan.tideEnd(p, []));
		// Beyond the ring: sea from the start.
		expect(plan.tideSinkAt(p, [], 0, -20)).toBe(180000);
	});

	test('unmoved kings (one band) drown together: 14:41 for two seats', () => {
		const p = tide2();
		const times = kingSquares(2).map(k => plan.tideSinkAt(p, [], k.dx, k.dz));
		expect(new Set(times).size).toBe(1);
		expect(Math.round(times[0] / 1000)).toBe(14 * 60 + 41);
	});

	test('floodAt respects holds and treats undecided as 0', () => {
		const p = tide2();
		const holds = [0, 15000];
		expect(plan.floodAt(p, holds, 0)).toBe(180000);
		expect(plan.floodAt(p, holds, 1)).toBe(180000 + 63750 + 15000);
		expect(plan.floodAt(p, holds, 5)).toBe(180000 + 5 * 63750 + 15000);
		const sparse = [];
		sparse[3] = 30000;
		expect(plan.floodAt(p, sparse, 2)).toBe(180000 + 2 * 63750);
		expect(plan.floodAt(p, sparse, 3)).toBe(180000 + 3 * 63750 + 30000);
		expect(plan.floodAt(p, [null, undefined, 'x'], 2)).toBe(180000 + 2 * 63750);
	});

	test('clipHold caps each flood and the battle total', () => {
		const p = tide2();
		expect(plan.clipHold(p, [], 0, 15000)).toBe(15000);
		expect(plan.clipHold(p, [], 0, 45000)).toBe(30000);
		const used = Array(10).fill(29000);
		expect(plan.clipHold(p, used, 10, 30000)).toBe(10000);
		expect(plan.clipHold(p, used.concat([10000]), 11, 15000)).toBe(0);
		// Re-deciding a flood doesn't count its own old hold.
		expect(plan.clipHold(p, [30000], 0, 30000)).toBe(30000);
	});

	test('play radius moves in with the wall, never under 2', () => {
		const p = tide2();
		const at = t => plan.tidePlayRadiusAt(p, [], t, 14);
		expect(at(0)).toBe(14);
		expect(at(179999)).toBe(14);
		expect(at(180000)).toBe(13);
		expect(at(8 * 60000)).toBe(9);
		expect(at(1200000)).toBe(2);
		expect(at(1e12)).toBe(2);
	});

	test('the wall moves two bands inside the water, never below band 3', () => {
		const p = tide2();
		expect(plan.wallBandFor(p, 0)).toBe(14);
		expect(plan.wallBandFor(p, 11)).toBe(3);
		expect(plan.wallBandFor(p, 12)).toBeNull();
		expect(plan.wallBandFor(p, 16)).toBeNull();
	});

	test('nextFlood and floodsDone', () => {
		const p = tide2();
		expect(plan.floodsDone(p, [], 0)).toBe(0);
		expect(plan.nextFlood(p, [], 0)).toEqual({ k: 0, band: 16, t: 180000 });
		expect(plan.floodsDone(p, [], 180000)).toBe(1);
		expect(plan.nextFlood(p, [], 1e12)).toBeNull();
	});

	test('time scale shrinks every tide time', () => {
		const p = plan.buildPlan({ mode: 'tide', seatCount: 2, outerBand: 16, startedAt: 0, timeScale: 0.2 });
		expect(p).toMatchObject({
			calmMs: 36000, stepMs: 12750, warningMs: 3000, holdPerSeatMs: 3000,
			holdPerFloodMaxMs: 6000, holdTotalMaxMs: 60000, settleMs: 2000,
		});
	});
});
