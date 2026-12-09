/*
 * GENERATED FILE: do not edit by hand.
 * Source: server/battle/seaPlan.js
 * Regenerate: npm run gen:sea-plan
 * (tests/ui/seaPlanParity.test.js fails when this file is stale.)
 */

/**
 * The battle sea's plan — pure maths, no world state, no environment.
 *
 * A battle that has a sea freezes a plan when it starts
 * (`battle.seaPlan`, see `buildPlan`): every constant it needs, already
 * multiplied by the time scale, plus the moment the sea sets off. Sink
 * times are then a pure function of (plan, holds), so the server, the
 * client's warnings and the bots all agree, and a server restart (or a
 * changed env) never moves the sea of a battle that is already running.
 *
 * Two kinds:
 *
 *   • 'fronts' (Quick). K sea fronts, one per seat position (K = 2 for
 *     two seats, 4 for three or four), set off together from the outer
 *     edge of the ring wall, each behind one army, and sweep clockwise
 *     round each band and then the next band in. Every cell is one of K
 *     rotated copies of a "canonical" cell; all K copies sink in the
 *     same millisecond, so kings that never moved drown together.
 *
 *   • 'tide' (Tide, ~20 min). The whole outermost band floods at once,
 *     one band per step, outer first. At each flood the sea wall (ring
 *     items) moves in by one band, two bands inside the water. A flood
 *     can be held back (`holds[k]`, decided by the server: rowers
 *     shoring the wall, see server/battle/tide.js); an undecided hold
 *     counts as 0, so a prediction is only ever early, never late.
 *
 * Offsets (dx, dz) are from the arena centre; callers add the centre.
 *
 * This file is the source of a GENERATED client mirror
 * (public/js/battle/seaPlanClient.js, `npm run gen:sea-plan`): it must
 * stay dependency-free (no imports) and end in one shorthand exports
 * object (see scripts/gen-sea-plan-client.js).
 */

/** Quick battles (kind 'fronts'). */
const QUICK = Object.freeze({
	/** Calm before the fronts set off. */
	CALM_MS: 40 * 1000,
	/** Each front's pace: one cell every CELL_MS (a step sinks K cells). */
	CELL_MS: 400,
	/** Cells due to sink within this window flash a warning (not scaled). */
	WARNING_MS: 5 * 1000,
});

/** Tide battles (kind 'tide'). Times are multiplied by the time scale. */
const TIDE = Object.freeze({
	/** Calm before the first flood. */
	CALM_MS: 180 * 1000,
	/** The centre floods this long after the start (with no holds). */
	TARGET_END_MS: 1200 * 1000,
	/** The band due to flood shimmers for this long… */
	WARNING_MS: 15 * 1000,
	/** …and flashes for the last part of it. */
	FLASH_MS: 5 * 1000,
	/** The sea wall never moves in past this band (bands 0-2 stay open). */
	WALL_MIN_BAND: 3,
	/** The wall stands this many bands inside the water. */
	WALL_GAP: 2,
	/** Placement never closes tighter than this radius (the last scramble). */
	MIN_PLAY_RADIUS: 2,
	/** Shoring: each seat with a ship against the wall holds a flood this long… */
	HOLD_PER_SEAT_MS: 15 * 1000,
	/** …at most this long per flood… */
	HOLD_PER_FLOOD_MAX_MS: 30 * 1000,
	/** …and at most this long over the whole battle. */
	HOLD_TOTAL_MAX_MS: 300 * 1000,
	/** A ship must have rested this long after its last sail to shore. */
	SHORE_SETTLE_MS: 10 * 1000,
});

const KINDS = Object.freeze({ FRONTS: 'fronts', TIDE: 'tide' });

function bandOf(dx, dz) {
	return Math.round(Math.sqrt(dx * dx + dz * dz));
}

/** Position round a band in [0, 1): north (−z) first, then clockwise. */
function turnOf(dx, dz) {
	if (dx === 0 && dz === 0) return 0;
	const turn = Math.atan2(dx, -dz) / (2 * Math.PI);
	return turn < 0 ? turn + 1 : turn;
}

/** Number of sea fronts for a battle of `seatCount` seats. */
function frontsFor(seatCount) {
	return Number(seatCount) >= 3 ? 4 : 2;
}

/**
 * The canonical copy of offset (dx, dz) under the K-fold symmetry, in
 * integer maths only. K = 4: rotate a quarter turn clockwise until the
 * cell is in the north-east quadrant (dx ≥ 0, dz < 0). K = 2: the half
 * turn, into the east half plus the north axis. The centre maps to itself.
 */
function canonical(dx, dz, K) {
	if (dx === 0 && dz === 0) return { dx: 0, dz: 0 };
	if (K === 4) {
		let x = dx;
		let z = dz;
		for (let i = 0; i < 4; i++) {
			if (x >= 0 && z < 0) return { dx: x, dz: z };
			const nx = -z;
			z = x;
			x = nx;
		}
		return { dx: x, dz: z };
	}
	if (dx > 0 || (dx === 0 && dz < 0)) return { dx, dz };
	return { dx: -dx || 0, dz: -dz || 0 };
}

const keyOf = (dx, dz) => `${dx},${dz}`;

/**
 * Every offset of an arena reaching out to band `outer`, grouped into
 * fronts' steps: `slots[s]` lists the K cells that sink at step s (the
 * centre alone, last). Cached per (outer, K).
 *
 * @returns {{slots: Array<Array<{dx:number, dz:number, band:number}>>, index: Map<string, number>, steps: number}}
 */
const slotCache = new Map();
function frontSlots(outer, K) {
	const cacheKey = `${outer}:${K}`;
	if (slotCache.has(cacheKey)) return slotCache.get(cacheKey);
	const groups = new Map();
	for (let dx = -outer; dx <= outer; dx++) {
		for (let dz = -outer; dz <= outer; dz++) {
			const band = bandOf(dx, dz);
			if (band > outer) continue;
			const c = canonical(dx, dz, K);
			const ck = keyOf(c.dx, c.dz);
			if (!groups.has(ck)) {
				groups.set(ck, {
					dx: c.dx, dz: c.dz, band, turn: turnOf(c.dx, c.dz),
					dist: Math.hypot(c.dx, c.dz), cells: [],
				});
			}
			groups.get(ck).cells.push({ dx, dz, band });
		}
	}
	const centre = groups.get(keyOf(0, 0));
	groups.delete(keyOf(0, 0));
	const ordered = [...groups.values()].sort((a, b) => (b.band - a.band) || (a.turn - b.turn)
		|| (b.dist - a.dist) || (a.dx - b.dx) || (a.dz - b.dz));
	// Inside one step, list the copies clockwise from the canonical one.
	for (const g of ordered) g.cells.sort((a, b) => turnOf(a.dx, a.dz) - turnOf(b.dx, b.dz));
	if (centre) ordered.push(centre);
	const slots = ordered.map(g => g.cells);
	const index = new Map();
	slots.forEach((cells, s) => { for (const c of cells) index.set(keyOf(c.dx, c.dz), s); });
	const out = { slots, index, steps: slots.length - 1 };
	slotCache.set(cacheKey, out);
	return out;
}

/** Offsets of each band 0…outer: `bands[b]` lists band b's cells. Cached. */
const bandCache = new Map();
function bandCells(outer) {
	if (bandCache.has(outer)) return bandCache.get(outer);
	const bands = Array.from({ length: outer + 1 }, () => []);
	for (let dx = -outer; dx <= outer; dx++) {
		for (let dz = -outer; dz <= outer; dz++) {
			const band = bandOf(dx, dz);
			if (band <= outer) bands[band].push({ dx, dz, band });
		}
	}
	for (const cells of bands) cells.sort((a, b) => (turnOf(a.dx, a.dz) - turnOf(b.dx, b.dz)) || (a.dx - b.dx) || (a.dz - b.dz));
	bandCache.set(outer, bands);
	return bands;
}

function validScale(timeScale) {
	const v = Number(timeScale);
	return Number.isFinite(v) && v > 0 && v <= 1 ? v : 1;
}

/**
 * The frozen plan for a battle starting now.
 *
 * @param {{mode:string, seatCount:number, outerBand:number, startedAt:number, timeScale?:number}} opts
 */
function buildPlan({ mode, seatCount, outerBand, startedAt, timeScale = 1 }) {
	const scale = validScale(timeScale);
	const outer = Math.max(1, Math.round(Number(outerBand)));
	if (mode === KINDS.TIDE) {
		const calmMs = Math.round(TIDE.CALM_MS * scale);
		return {
			v: 2,
			kind: KINDS.TIDE,
			outerBand: outer,
			fronts: 0,
			calmMs,
			stepMs: Math.round((TIDE.TARGET_END_MS - TIDE.CALM_MS) * scale / outer),
			warningMs: Math.round(TIDE.WARNING_MS * scale),
			flashMs: Math.round(TIDE.FLASH_MS * scale),
			wallMinBand: TIDE.WALL_MIN_BAND,
			holdPerSeatMs: Math.round(TIDE.HOLD_PER_SEAT_MS * scale),
			holdPerFloodMaxMs: Math.round(TIDE.HOLD_PER_FLOOD_MAX_MS * scale),
			holdTotalMaxMs: Math.round(TIDE.HOLD_TOTAL_MAX_MS * scale),
			settleMs: Math.round(TIDE.SHORE_SETTLE_MS * scale),
			startsAt: startedAt + calmMs,
			offsetMs: 0,
			timeScale: scale,
		};
	}
	const K = frontsFor(seatCount);
	const calmMs = Math.round(QUICK.CALM_MS * scale);
	return {
		v: 2,
		kind: KINDS.FRONTS,
		outerBand: outer,
		fronts: K,
		calmMs,
		stepMs: Math.max(1, Math.round(QUICK.CELL_MS * scale)) * K,
		warningMs: QUICK.WARNING_MS,
		startsAt: startedAt + calmMs,
		offsetMs: 0,
		timeScale: scale,
	};
}

/** When the sea sets off (epoch ms), downtime included. */
function planStart(plan) {
	return plan.startsAt + (Number(plan.offsetMs) || 0);
}

// ── Fronts (Quick) ─────────────────────────────────────────────────────────

function frontsSinkAt(plan, dx, dz) {
	const s = frontSlots(plan.outerBand, plan.fronts).index.get(keyOf(dx, dz));
	return planStart(plan) + (s === undefined ? 0 : s * plan.stepMs);
}

/** When the last cell (the centre) has gone. */
function frontsEnd(plan) {
	return planStart(plan) + frontSlots(plan.outerBand, plan.fronts).slots.length * plan.stepMs;
}

/** Cells sinking in (since, until], step by step: [{dx, dz, t, slot}]. */
function frontsBetween(plan, since, until) {
	const out = [];
	if (!(until > since)) return out;
	const { slots } = frontSlots(plan.outerBand, plan.fronts);
	const start = planStart(plan);
	const first = Math.max(0, Math.floor((since - start) / plan.stepMs) + 1);
	const last = Math.min(slots.length - 1, Math.floor((until - start) / plan.stepMs));
	for (let s = first; s <= last; s++) {
		const t = start + s * plan.stepMs;
		if (t <= since || t > until) continue;
		for (const c of slots[s]) out.push({ dx: c.dx, dz: c.dz, t, slot: s });
	}
	return out;
}

/** Every cell already gone by `until`, in sink order. */
function frontsSunkBy(plan, until) {
	return frontsBetween(plan, -Infinity, until);
}

/** The last step reached at `now` (-1 before the fronts set off). */
function frontsStepAt(plan, now) {
	const { slots } = frontSlots(plan.outerBand, plan.fronts);
	const s = Math.floor((now - planStart(plan)) / plan.stepMs);
	return Math.min(slots.length - 1, Math.max(-1, s));
}

// ── Tide ───────────────────────────────────────────────────────────────────

function holdOf(holds, k) {
	const v = holds ? Number(holds[k]) : 0;
	return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Number of floods: one per band, outer first, the centre last. */
function floodCount(plan) {
	return plan.outerBand + 1;
}

/** The band flood k drowns. */
function floodBand(plan, k) {
	return plan.outerBand - k;
}

/** When flood k comes (epoch ms); undecided holds count as 0. */
function floodAt(plan, holds, k) {
	let t = planStart(plan) + k * plan.stepMs;
	for (let j = 0; j <= k; j++) t += holdOf(holds, j);
	return t;
}

/** When the tide reaches the cell at offset (dx, dz). */
function tideSinkAt(plan, holds, dx, dz) {
	const band = bandOf(dx, dz);
	if (band > plan.outerBand) return planStart(plan);
	return floodAt(plan, holds, plan.outerBand - band);
}

/** When the centre goes under. */
function tideEnd(plan, holds) {
	return floodAt(plan, holds, plan.outerBand);
}

/** How many floods have come by `now`. */
function floodsDone(plan, holds, now) {
	const n = floodCount(plan);
	let k = 0;
	while (k < n && floodAt(plan, holds, k) <= now) k++;
	return k;
}

/** The next flood after `now`: {k, band, t}, or null when all have come. */
function nextFlood(plan, holds, now) {
	const k = floodsDone(plan, holds, now);
	if (k >= floodCount(plan)) return null;
	return { k, band: floodBand(plan, k), t: floodAt(plan, holds, k) };
}

/** The band flood k turns into sea wall, or null (too near the centre). */
function wallBandFor(plan, k) {
	const w = plan.outerBand - k - TIDE.WALL_GAP;
	const min = Number.isFinite(plan.wallMinBand) ? plan.wallMinBand : TIDE.WALL_MIN_BAND;
	return w >= min ? w : null;
}

/** Placement radius at `now`: inside the wall, never under 2. */
function tidePlayRadiusAt(plan, holds, now, fullRadius) {
	const done = floodsDone(plan, holds, now);
	return Math.min(fullRadius, Math.max(TIDE.MIN_PLAY_RADIUS, plan.outerBand - done - TIDE.WALL_GAP));
}

/** The hold flood k may have, wanting `wanted` ms: per-flood and total caps. */
function clipHold(plan, holds, k, wanted) {
	let used = 0;
	const n = floodCount(plan);
	for (let j = 0; j < n; j++) if (j !== k) used += holdOf(holds, j);
	const room = Math.max(0, plan.holdTotalMaxMs - used);
	return Math.max(0, Math.min(Number(wanted) || 0, plan.holdPerFloodMaxMs, room));
}

/** Cells flooding in (since, until], flood by flood: [{dx, dz, t, k}]. */
function tideBetween(plan, holds, since, until) {
	const out = [];
	if (!(until > since)) return out;
	const bands = bandCells(plan.outerBand);
	const n = floodCount(plan);
	for (let k = 0; k < n; k++) {
		const t = floodAt(plan, holds, k);
		if (t > until) break;
		if (t <= since) continue;
		for (const c of bands[floodBand(plan, k)]) out.push({ dx: c.dx, dz: c.dz, t, k });
	}
	return out;
}

// ── Either kind ────────────────────────────────────────────────────────────

/** When the cell at offset (dx, dz) sinks. */
function planSinkAt(plan, holds, dx, dz) {
	return plan.kind === KINDS.TIDE ? tideSinkAt(plan, holds, dx, dz) : frontsSinkAt(plan, dx, dz);
}

/** When the arena is gone. */
function planEnd(plan, holds) {
	return plan.kind === KINDS.TIDE ? tideEnd(plan, holds) : frontsEnd(plan);
}

/** Cells sinking in (since, until]. */
function planBetween(plan, holds, since, until) {
	return plan.kind === KINDS.TIDE ? tideBetween(plan, holds, since, until) : frontsBetween(plan, since, until);
}

/** Cells gone by `until`. */
function planSunkBy(plan, holds, until) {
	return planBetween(plan, holds, -Infinity, until);
}

export {
	QUICK,
	TIDE,
	KINDS,
	bandOf,
	turnOf,
	frontsFor,
	canonical,
	frontSlots,
	bandCells,
	buildPlan,
	planStart,
	frontsSinkAt,
	frontsEnd,
	frontsBetween,
	frontsSunkBy,
	frontsStepAt,
	holdOf,
	floodCount,
	floodBand,
	floodAt,
	tideSinkAt,
	tideEnd,
	floodsDone,
	nextFlood,
	wallBandFor,
	tidePlayRadiusAt,
	clipHold,
	tideBetween,
	planSinkAt,
	planEnd,
	planBetween,
	planSunkBy,
};
