/**
 * Tide battles — the floods and the moving sea wall.
 *
 * The plan (seaPlan.js) says when each flood comes: flood k drowns band
 * `outer − k`, the whole band in one millisecond. At the same moment the
 * sea wall moves in: band `outer − k − 2` turns into ring items (the
 * same neutral `battleRing` terrain as the arena's starting wall), so
 * the wall always stands about two bands thick, inside the water. Pieces
 * stand on it, it never clears and gravity never moves it, and the
 * battle's seats count it as their own ground. Bands 0-2 never become
 * wall: the last scramble keeps somewhere to build.
 *
 * Hidden mechanic (Viking edition): when a flood is due, the server
 * checks ONCE for longships moored against the wall (`shoringSeats`, see
 * ships.js). Each seat with such a ship holds the flood back 15 s (at
 * most 30 s per flood, 300 s per battle). The hold is stored in
 * `battle.tide.holds[k]` and pushes every later flood back by as much.
 *
 *   battle.tide = {
 *     holds: [ms],        // decided holds, by flood
 *     decided,            // last flood whose hold is decided (−1: none)
 *     flooded,            // last flood applied (−1: none)
 *     shoredMs: {seatId: ms},   // results card: "Held back the sea"
 *     shorers: [{x, z, band, seatId}],  // braced wall cells (visuals)
 *     revealed: {seatId: true}, // got the "your rowers…" toast
 *   }
 *
 * Everything is persisted on the battle record, and applying floods is
 * idempotent: a catch-up after a long gap applies each flood once, in
 * order.
 */

'use strict';

const seaPlan = require('./seaPlan');
const { planOf, newTideState } = require('./sea');
const { isShipItem } = require('./shipRules');

/** The ring wall's colour (BattleManager builds the starting ring with it). */
const WALL_COLOR = '#8a8a99';

/** Items that survive a cell turning into wall (pieces stay where they stand). */
function keepsOnWall(item) {
	return !!item && (item.type === 'home'
		|| item.type === 'specialMarker'
		|| item.type === 'boardCentre'
		|| item.type === 'chess'
		|| item.fromHomeZone === true);
}

/** The battle's Tide bookkeeping, made whole (old or partial records). */
function ensureTide(battle) {
	if (!battle.tide || typeof battle.tide !== 'object') battle.tide = newTideState();
	const tide = battle.tide;
	const fresh = newTideState();
	for (const [field, value] of Object.entries(fresh)) {
		if (Array.isArray(value)) {
			if (!Array.isArray(tide[field])) tide[field] = [];
		} else if (typeof value === 'object') {
			if (!tide[field] || typeof tide[field] !== 'object' || Array.isArray(tide[field])) tide[field] = {};
		} else if (!Number.isInteger(tide[field])) {
			tide[field] = value;
		}
	}
	return tide;
}

function isWallItemOf(item, battle) {
	return !!item && item.battleRing != null && String(item.battleRing) === String(battle.id);
}

/**
 * Turn band `band` into sea wall. Empty cells get a ring item; player
 * terrain is replaced by one; home, centre and special markers, chess
 * markers and home-zone items are kept, so pieces stay where they stand
 * (now on the wall). A ship's square is skipped and stays a water gap.
 *
 * @returns {number} cells changed
 */
function raiseWall(world, battle, band) {
	const plan = planOf(battle);
	if (!plan || !battle.centre || !world || !world.board) return 0;
	const bands = seaPlan.bandCells(plan.outerBand);
	if (!Number.isInteger(band) || band < 0 || band >= bands.length) return 0;
	const cells = world.board.cells || (world.board.cells = {});
	let raised = 0;
	for (const { dx, dz } of bands[band]) {
		const key = `${battle.centre.x + dx},${battle.centre.z + dz}`;
		const current = Array.isArray(cells[key]) ? cells[key] : [];
		if (current.some(isShipItem)) continue;
		if (current.some(item => isWallItemOf(item, battle))
			&& current.every(item => keepsOnWall(item) || isWallItemOf(item, battle))) continue;
		const kept = current.filter(keepsOnWall);
		const chess = kept.filter(item => item.type === 'chess');
		const under = kept.filter(item => item.type !== 'chess');
		cells[key] = [
			...under,
			{ type: 'tetromino', player: null, battleRing: battle.id, color: WALL_COLOR, seaWall: true },
			...chess,
		];
		raised++;
	}
	return raised;
}

/**
 * Apply every flood that is due by `now`, in order, deciding each one's
 * hold first (once). Idempotent.
 *
 * @param {Object} world
 * @param {Object} battle
 * @param {number} now
 * @param {{
 *   sinkCell: (x:number, z:number, t:number) => boolean,
 *   shoringSeats?: (floodingBand:number) => Object<string, Array<{x:number, z:number}>>,
 * }} hooks
 * @returns {{changed: boolean, seaChanged: boolean, shored: Array<{k:number, hold:number, seats:string[]}>, flooded: number[]}}
 */
function applyDueFloods(world, battle, now, { sinkCell, shoringSeats = null } = {}) {
	const result = { changed: false, seaChanged: false, shored: [], flooded: [] };
	const plan = planOf(battle);
	if (!plan || plan.kind !== seaPlan.KINDS.TIDE || !battle.centre) return result;
	const tide = ensureTide(battle);
	const n = seaPlan.floodCount(plan);
	const bands = seaPlan.bandCells(plan.outerBand);
	for (let guard = 0; guard < 2 * n + 2; guard++) {
		const k = tide.flooded + 1;
		if (k >= n) break;
		const t = seaPlan.floodAt(plan, tide.holds, k);
		if (now < t) break;
		const band = seaPlan.floodBand(plan, k);

		if (k > tide.decided) {
			// Decide this flood's hold, once.
			const found = typeof shoringSeats === 'function' ? (shoringSeats(band) || {}) : {};
			const seats = Object.keys(found).filter(id => Array.isArray(found[id]) && found[id].length > 0).sort();
			const hold = seats.length > 0
				? seaPlan.clipHold(plan, tide.holds, k, seats.length * plan.holdPerSeatMs)
				: 0;
			for (let j = 0; j < k; j++) if (!Number.isFinite(tide.holds[j])) tide.holds[j] = 0;
			tide.holds[k] = hold;
			tide.decided = k;
			result.seaChanged = true;
			if (hold > 0) {
				const share = Math.round(hold / seats.length);
				const braced = new Set(tide.shorers.map(c => `${c.x},${c.z}`));
				for (const seatId of seats) {
					tide.shoredMs[seatId] = (Number(tide.shoredMs[seatId]) || 0) + share;
					for (const c of found[seatId]) {
						const key = `${c.x},${c.z}`;
						if (braced.has(key)) continue;
						braced.add(key);
						tide.shorers.push({
							x: c.x, z: c.z, seatId,
							band: seaPlan.bandOf(c.x - battle.centre.x, c.z - battle.centre.z),
						});
					}
				}
				result.shored.push({ k, hold, seats });
			}
			continue; // re-read the (possibly later) flood time
		}

		for (const { dx, dz } of bands[band]) {
			if (sinkCell(battle.centre.x + dx, battle.centre.z + dz, t)) result.changed = true;
		}
		const wall = seaPlan.wallBandFor(plan, k);
		if (wall !== null && raiseWall(world, battle, wall) > 0) result.changed = true;
		tide.flooded = k;
		result.flooded.push(k);
		const before = tide.shorers.length;
		tide.shorers = tide.shorers.filter(c => c.band < band);
		if (tide.shorers.length !== before) result.seaChanged = true;
	}
	return result;
}

/** Every arena coordinate on a band that has already flooded. */
function floodedCells(battle) {
	const plan = planOf(battle);
	const out = [];
	if (!plan || plan.kind !== seaPlan.KINDS.TIDE || !battle.centre || !battle.tide) return out;
	const bands = seaPlan.bandCells(plan.outerBand);
	const last = Number.isInteger(battle.tide.flooded) ? battle.tide.flooded : -1;
	for (let k = 0; k <= last; k++) {
		const t = seaPlan.floodAt(plan, battle.tide.holds, k);
		for (const { dx, dz } of bands[seaPlan.floodBand(plan, k)]) {
			out.push({ x: battle.centre.x + dx, z: battle.centre.z + dz, t });
		}
	}
	return out;
}

module.exports = {
	WALL_COLOR,
	ensureTide,
	raiseWall,
	applyDueFloods,
	floodedCells,
};
