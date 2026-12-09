/**
 * Battle-arena geometry — pure functions, no world state.
 *
 * A battle arena is a circular region of the ordinary world board, placed
 * far from the organic play cluster. It consists of:
 *
 *   • A neutral **ring** — a 2-cell-thick rasterised annulus of ownerless
 *     terrain (`battleRing` items). The ring is shared ground: any seated
 *     player may traverse it or anchor tetrominoes against it, but ring
 *     cells never clear, never move, and never change owner. Because the
 *     ring is a closed circle it also acts as the arena wall.
 *
 *   • 2–4 **seats** — ordinary home zones placed at fixed positions facing
 *     the arena centre. Two-seat battles face each other with pawn rows
 *     exactly `BATTLE.FRONT_ROW_GAP` (8) cells apart; three/four-seat
 *     battles fan out at 90° with every zone pushed to
 *     `BATTLE.FAN_FRONT_OFFSET`, keeping adjacent spawns ≥5 cells apart
 *     (and the arena itself grows to `PLAY_RADIUS_LARGE`).
 *
 * Arenas are allocated on a fixed grid starting at `BATTLE.ARENA_BASE`,
 * far enough from the organic world that they can never interact, but
 * close enough to the origin that client float precision is unaffected.
 */

'use strict';

const BATTLE = Object.freeze({
	/** Play radius of a 2-seat arena (the classic face-off). */
	PLAY_RADIUS: 14,
	/** Play radius of a 3-4 seat arena — more armies need more floor. */
	PLAY_RADIUS_LARGE: 16,
	/** Ring thickness in cells (annulus spans [play+1, play+RING_THICKNESS]). */
	RING_THICKNESS: 2,
	/** Cells past the ring that non-battle players must also keep out of. */
	KEEP_OUT_MARGIN: 2,
	/** Distance between opposing pawn rows for a 2-seat battle. */
	FRONT_ROW_GAP: 8,
	/**
	 * Pawn-row distance from centre for 3-4 seats (fan formation).
	 * At 8, the closest cells of any two adjacent zones are √32 ≈ 5.7
	 * apart (the 8-wide zones sit off-centre on the integer grid, so
	 * the tightest diagonal pair governs) — no piece can reach a
	 * neighbour's spawn in one opening move, and the fan converges
	 * with a wide-open middle.
	 */
	FAN_FRONT_OFFSET: 8,
	/**
	 * Sideways (tangential) shift of each 3-4 seat zone, forming a
	 * pinwheel: every army is offset to the right of its advance
	 * direction, so no two zones face each other head-on and the
	 * closest cells of adjacent zones move from ~5.7 to ≥8 apart.
	 * Armies must wheel toward an opponent instead of marching
	 * straight into a mirror-image charge.
	 */
	FAN_TANGENT_SHIFT: 4,
	/** Arena grid anchor — far beyond the organic cluster (~±200 cells). */
	ARENA_BASE: Object.freeze({ x: 2000, z: 2000 }),
	/** Centre-to-centre spacing of arena slots on the grid. */
	ARENA_PITCH: 64,
	/** Arena slots per grid row. */
	ARENA_GRID_COLUMNS: 8,
	/** Highest number of concurrent arenas we allocate slots for. */
	MAX_ARENAS: 64,
	MIN_SEATS: 2,
	MAX_SEATS: 4,
});

/** Play radius for a battle of `seatCount` seats. */
function playRadiusForSeats(seatCount) {
	return seatCount >= 3 ? BATTLE.PLAY_RADIUS_LARGE : BATTLE.PLAY_RADIUS;
}

/** Outermost ring band for a given play radius. */
function ringOuterRadius(playRadius = BATTLE.PLAY_RADIUS) {
	return playRadius + 1 + (BATTLE.RING_THICKNESS - 1);
}

/** Home zone footprint (mirrors HOME_ZONE_WIDTH/HEIGHT in Constants.js). */
const ZONE_LONG_SIDE = 8;
const ZONE_SHORT_SIDE = 2;

/**
 * Centre of the arena occupying grid `slot` (0-based).
 * @param {number} slot
 * @returns {{x: number, z: number}}
 */
function arenaCentreForSlot(slot) {
	if (!Number.isInteger(slot) || slot < 0 || slot >= BATTLE.MAX_ARENAS) {
		throw new Error(`arenaCentreForSlot: slot out of range: ${slot}`);
	}
	return {
		x: BATTLE.ARENA_BASE.x + (slot % BATTLE.ARENA_GRID_COLUMNS) * BATTLE.ARENA_PITCH,
		z: BATTLE.ARENA_BASE.z + Math.floor(slot / BATTLE.ARENA_GRID_COLUMNS) * BATTLE.ARENA_PITCH,
	};
}

/**
 * Padding around the arena-grid AABB so ring + keep-out stay classified
 * as battle region. Distance-from-origin is the WRONG test: the organic
 * world can (and on tetches.com did) drift thousands of cells from
 * (0,0), at which point every client hid it as "a remote arena".
 */
const BATTLE_REGION_MARGIN =
	BATTLE.PLAY_RADIUS_LARGE + BATTLE.RING_THICKNESS + BATTLE.KEEP_OUT_MARGIN;

function battleRegionBounds() {
	const last = arenaCentreForSlot(BATTLE.MAX_ARENAS - 1);
	return Object.freeze({
		minX: BATTLE.ARENA_BASE.x - BATTLE_REGION_MARGIN,
		maxX: last.x + BATTLE_REGION_MARGIN,
		minZ: BATTLE.ARENA_BASE.z - BATTLE_REGION_MARGIN,
		maxZ: last.z + BATTLE_REGION_MARGIN,
	});
}

const BATTLE_REGION_BOUNDS = battleRegionBounds();

/** True when (x, z) sits inside the battle-arena grid, not merely far from origin. */
function isBattleRegionCell(x, z) {
	return x >= BATTLE_REGION_BOUNDS.minX
		&& x <= BATTLE_REGION_BOUNDS.maxX
		&& z >= BATTLE_REGION_BOUNDS.minZ
		&& z <= BATTLE_REGION_BOUNDS.maxZ;
}

function cellDistance(centre, x, z) {
	const dx = x - centre.x;
	const dz = z - centre.z;
	return Math.sqrt(dx * dx + dz * dz);
}

/**
 * Rounded radial band of a cell. All arena classification uses the same
 * rounding so play area (≤14), ring (15–16), and outside (≥17) tile the
 * plane with no dead cells between the bands.
 */
function radialBand(centre, x, z) {
	return Math.round(cellDistance(centre, x, z));
}

/**
 * Is (x, z) inside the buildable play area of an arena (strictly inside
 * the ring)?
 */
function isInsidePlayArea(centre, x, z, playRadius = BATTLE.PLAY_RADIUS) {
	return radialBand(centre, x, z) <= playRadius;
}

/**
 * Is (x, z) inside the keep-out zone that non-battle players must not
 * build in (ring + a safety margin)?
 */
function isInsideKeepOut(centre, x, z, playRadius = BATTLE.PLAY_RADIUS) {
	return radialBand(centre, x, z) <= ringOuterRadius(playRadius) + BATTLE.KEEP_OUT_MARGIN;
}

/**
 * All cells of the 2-thick ring annulus around `centre`.
 * The 2-cell thickness guarantees the ring is **orthogonally** connected
 * (a 1-thick midpoint circle steps diagonally, which would break the
 * BFS path rules that only walk N/S/E/W).
 *
 * @param {{x:number, z:number}} centre
 * @param {number} [playRadius] Play radius the ring encloses.
 * @returns {Array<{x:number, z:number}>}
 */
function ringCells(centre, playRadius = BATTLE.PLAY_RADIUS) {
	const out = [];
	const rInner = playRadius + 1;
	const rOuter = ringOuterRadius(playRadius);
	for (let dz = -rOuter; dz <= rOuter; dz++) {
		for (let dx = -rOuter; dx <= rOuter; dx++) {
			const band = radialBand({ x: 0, z: 0 }, dx, dz);
			if (band >= rInner && band <= rOuter) {
				out.push({ x: centre.x + dx, z: centre.z + dz });
			}
		}
	}
	return out;
}

/** (dx, dz) turned `turns` quarter turns: each one (dx, dz) → (dz, −dx). */
function quarterTurns(dx, dz, turns) {
	let x = dx;
	let z = dz;
	for (let i = 0; i < ((turns % 4) + 4) % 4; i++) {
		const nx = z;
		z = -x;
		x = nx;
	}
	return { dx: x + 0, dz: z + 0 };
}

/**
 * Home zones for `seatCount` seats around `centre`, in seat order.
 * Returned zones are ready for `game.homeZones[seatId]` and
 * `ChessManager.initializeChessPieces`.
 *
 * Orientation reminder (authoritative — see moveValidation.js):
 *   0: pawns advance +z (horizontal zone, pieces at z, pawns at z+1)
 *   1: pawns advance +x (vertical zone, pieces at x, pawns at x+1)
 *   2: pawns advance −z (horizontal zone, pieces at z+1, pawns at z)
 *   3: pawns advance −x (vertical zone, pieces at x+1, pawns at x)
 *
 * @param {{x:number, z:number}} centre
 * @param {number} seatCount 2–4
 * @param {Object} [options]
 * @param {number} [options.longSide] the zone's long side (the army
 *   layout's width, server/battle/army.js); the full 8 by default. A
 *   narrower zone stays centred on its seat's axis, at the same depth.
 * @returns {Array<{x:number, z:number, width:number, height:number, orientation:number}>}
 */
function seatHomeZones(centre, seatCount, { longSide = ZONE_LONG_SIDE } = {}) {
	if (!Number.isInteger(seatCount) || seatCount < BATTLE.MIN_SEATS || seatCount > BATTLE.MAX_SEATS) {
		throw new Error(`seatHomeZones: seatCount must be ${BATTLE.MIN_SEATS}-${BATTLE.MAX_SEATS}, got ${seatCount}`);
	}

	// Pawn-row distance from centre. 2 seats: a pure face-off with pawn
	// rows exactly FRONT_ROW_GAP apart (±4). 3–4 seats: a PINWHEEL FAN —
	// every zone pushed out to FAN_FRONT_OFFSET (±8) *and* shifted
	// FAN_TANGENT_SHIFT cells to its own left, so no army faces another
	// head-on: straight pawn advances sweep past the centre beside the
	// opposing zone, and armies must wheel to engage. Closest cells of
	// any two zones are ≥8 apart (was ~5.7 in the symmetric cross,
	// and the old ±5 layout even allowed move-one captures).
	const isFan = seatCount >= 3;
	const frontOffset = isFan ? BATTLE.FAN_FRONT_OFFSET : BATTLE.FRONT_ROW_GAP / 2;
	const tangent = isFan ? BATTLE.FAN_TANGENT_SHIFT : 0;
	const long = Number.isInteger(longSide) && longSide > 0 ? longSide : ZONE_LONG_SIDE;
	const half = Math.floor(long / 2);

	// The north zone, as offsets from the centre: cells
	// [−half, long − half) across (odd widths sit exactly on the axis;
	// the even 8 puts its king, column 4, on the centre file), shifted
	// `tangent` to its own left (+x), two rows deep. In the fan an even
	// zone moves one more cell: turned half way round it would otherwise
	// share the centre column with the seat opposite, head-on.
	const evenFanNudge = isFan && long % 2 === 0 ? 1 : 0;
	const dx0 = -half + tangent + evenFanNudge;
	const north = {
		dx0, dx1: dx0 + long - 1,
		dz0: -frontOffset - (ZONE_SHORT_SIDE - 1), dz1: -frontOffset,
	};
	// Every other seat is the north zone turned about the centre cell, so
	// the arena is fair: a quarter turn (dx, dz) → (dz, −dx) takes north
	// (advancing +z) to west (advancing +x), then south, then east, and
	// (with army.js's rotational column order) every army is the exact
	// turn of the first — the same pieces meet the same sea front at the
	// same moment. Seat order: north, south, west, east (north/south first
	// so a 2-seat battle is a face-off); `turns` is each seat's quarter
	// turns from north, which is also its pawn orientation.
	const SEAT_TURNS = [0, 2, 1, 3];
	const zones = SEAT_TURNS.map((turns) => {
		const corners = [[north.dx0, north.dz0], [north.dx1, north.dz1]]
			.map(([dx, dz]) => quarterTurns(dx, dz, turns));
		const xs = corners.map(c => c.dx);
		const zs = corners.map(c => c.dz);
		const x0 = Math.min(...xs);
		const z0 = Math.min(...zs);
		return {
			x: centre.x + x0,
			z: centre.z + z0,
			width: Math.max(...xs) - x0 + 1,
			height: Math.max(...zs) - z0 + 1,
			orientation: turns,
		};
	});

	return zones.slice(0, seatCount);
}

/**
 * Every cell covered by a zone returned from `seatHomeZones` (used by
 * tests and cleanup sweeps).
 */
function zoneCells(zone) {
	const out = [];
	for (let dz = 0; dz < zone.height; dz++) {
		for (let dx = 0; dx < zone.width; dx++) {
			out.push({ x: zone.x + dx, z: zone.z + dz });
		}
	}
	return out;
}

module.exports = {
	BATTLE,
	BATTLE_REGION_BOUNDS,
	arenaCentreForSlot,
	cellDistance,
	radialBand,
	playRadiusForSeats,
	ringOuterRadius,
	isInsidePlayArea,
	isInsideKeepOut,
	isBattleRegionCell,
	ringCells,
	seatHomeZones,
	quarterTurns,
	zoneCells,
};
