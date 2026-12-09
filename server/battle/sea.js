/**
 * The battle sea — what makes Quick and Tide battles end.
 *
 * New battles freeze a plan when they start (`battle.seaPlan`, v2; the
 * maths lives in seaPlan.js):
 *
 *   • Quick ('fronts'): one sea front per seat position sets off from
 *     the outer edge of the ring wall after a 40 s calm, each behind one
 *     army, and sweeps clockwise round each band and inward. The fronts
 *     are rotated copies of each other, so kings that never moved drown
 *     in the same millisecond: a draw.
 *   • Tide (~20 min, at most 25): after a 3 min calm the outermost band
 *     floods, then the next one in, at a steady pace. The sea wall moves
 *     in with it (server/battle/tide.js), and rowers shoring the wall can
 *     hold a flood back.
 *
 * Quick battles started before the plan existed (no `seaPlan`) keep the
 * original single spiral (v1, below): one sea block from north,
 * clockwise and inward, one cell every `CELL_MS`.
 *
 * Every cell's sink time is a pure function of the battle (plan, holds),
 * so the server, the client's warnings and the bots all agree.
 *
 * Classic battles have no sea (`sinkAtMs` returns Infinity).
 *
 * The client mirrors these formulas (public/js/battle/battleRules.js and
 * the generated public/js/battle/seaPlanClient.js) to draw the sea, flash
 * the cells about to go and refuse doomed placements.
 */

'use strict';

const { BATTLE, radialBand, ringOuterRadius, playRadiusForSeats } = require('./geometry');
const seaPlan = require('./seaPlan');
const { publicSuddenDeath, isActive: suddenDeathActive } = require('./suddenDeath');

const BATTLE_MODES = Object.freeze({ QUICK: 'quick', TIDE: 'tide', CLASSIC: 'classic' });

/**
 * Local playtests only: BATTLE_SEA_TIME_SCALE=0.2 runs the sea 5× faster.
 * Read when a battle starts and frozen into its plan.
 */
function currentTimeScale() {
	const v = Number(typeof process !== 'undefined' && process.env ? process.env.BATTLE_SEA_TIME_SCALE : NaN);
	return Number.isFinite(v) && v > 0 && v <= 1 ? v : 1;
}
// v1 (legacy spiral) battles: read once at load, as they always were.
const TIME_SCALE = currentTimeScale();

/** Downtime pauses the sea by at most this much per restart. */
// Same cap as the world thaw (server/world/worldClock.js THAW_GAP_CAP_MS).
const PAUSE_MAX_MS = 30 * 60 * 1000;

const SEA = Object.freeze({
	/** Calm before the sea starts moving. */
	CALM_MS: Math.round(40 * 1000 * TIME_SCALE),
	/** The sea block's pace: one cell every CELL_MS. */
	CELL_MS: Math.round(400 * TIME_SCALE),
	/** Cells due to sink within this window flash a warning. */
	WARNING_MS: 5 * 1000,
	/** How often the server sinks the cells that are due (under CELL_MS,
	 * so cells go one at a time). */
	TICK_MS: 200,
});

/**
 * Coerce an untrusted client value to a battle mode for a NEW battle
 * (default quick). Tide replaced Classic in every picker, so 'classic'
 * (old clients, saved preferences, MCP, a rematch of an old classic
 * battle) becomes 'tide'. Saved battles keep the mode they were stored
 * with: this only runs at creation.
 */
function normaliseBattleMode(value) {
	const v = String(value || '').trim().toLowerCase();
	if (v === BATTLE_MODES.TIDE || v === BATTLE_MODES.CLASSIC) return BATTLE_MODES.TIDE;
	return BATTLE_MODES.QUICK;
}

/** The battle's frozen v2 plan, or null (v1 spiral, or no sea). */
function planOf(battle) {
	const plan = battle && battle.seaPlan;
	return plan && plan.v === 2 ? plan : null;
}

/**
 * Does this battle have a sea? Classic battles (and battles from before
 * modes existed) don't; a Tide battle needs its plan.
 */
function hasSea(battle) {
	if (!battle || !Number.isFinite(battle.startedAt)) return false;
	if (battle.mode === BATTLE_MODES.QUICK) return true;
	return battle.mode === BATTLE_MODES.TIDE && !!planOf(battle);
}

/** 'spiral' (v1 quick), 'fronts' (quick), 'tide', or null (no sea). */
function seaKind(battle) {
	if (!hasSea(battle)) return null;
	const plan = planOf(battle);
	return plan ? plan.kind : 'spiral';
}

function isTide(battle) {
	return seaKind(battle) === seaPlan.KINDS.TIDE;
}

/** A Tide battle's server-decided holds (undecided ones count as 0). */
function holdsOf(battle) {
	return (battle && battle.tide && Array.isArray(battle.tide.holds)) ? battle.tide.holds : [];
}

/** Freeze the plan for a battle that is starting (quick or tide). */
function planForBattle(battle, { timeScale = currentTimeScale() } = {}) {
	return seaPlan.buildPlan({
		mode: battle.mode === BATTLE_MODES.TIDE ? seaPlan.KINDS.TIDE : seaPlan.KINDS.FRONTS,
		seatCount: (battle.seats && battle.seats.length) || battle.seatCount || BATTLE.MIN_SEATS,
		outerBand: outerBand(battle),
		startedAt: battle.startedAt,
		timeScale,
	});
}

/** Fresh Tide bookkeeping (persisted on the battle record). */
function newTideState() {
	return { holds: [], decided: -1, flooded: -1, shoredMs: {}, shorers: [], revealed: {} };
}

/** The arena's full (unshrunk) play radius. */
function fullRadius(battle) {
	return Number(battle?.playRadius) || playRadiusForSeats(battle?.seatCount || BATTLE.MIN_SEATS);
}

/** The outermost band the sea starts on (the ring wall's outer edge). */
function outerBand(battle) {
	return ringOuterRadius(fullRadius(battle));
}

function seaStartMs(battle) {
	const plan = planOf(battle);
	return plan ? seaPlan.planStart(plan) : battle.startedAt + SEA.CALM_MS;
}

/**
 * Position of a cell round its band, in [0, 1): north (−z) first, then
 * clockwise as seen from above.
 */
function sweepFraction(centre, x, z) {
	const dx = x - centre.x;
	const dz = z - centre.z;
	if (dx === 0 && dz === 0) return 0;
	const turn = Math.atan2(dx, -dz) / (2 * Math.PI);
	return turn < 0 ? turn + 1 : turn;
}

/**
 * The sea block's path for an arena reaching out to `outerBand`: every
 * offset from the centre, outermost band first, each band clockwise
 * from north. Same for every arena of that size, so it's cached.
 */
const spirals = new Map();
function spiralFor(outer) {
	if (spirals.has(outer)) return spirals.get(outer);
	const origin = { x: 0, z: 0 };
	const cells = [];
	for (let dx = -outer; dx <= outer; dx++) {
		for (let dz = -outer; dz <= outer; dz++) {
			const band = radialBand(origin, dx, dz);
			if (band > outer) continue;
			cells.push({ dx, dz, band, turn: sweepFraction(origin, dx, dz), dist: Math.hypot(dx, dz) });
		}
	}
	cells.sort((a, b) => (b.band - a.band) || (a.turn - b.turn) || (b.dist - a.dist) || (a.dx - b.dx) || (a.dz - b.dz));
	const index = new Map(cells.map((c, i) => [`${c.dx},${c.dz}`, i]));
	const spiral = { cells, index };
	spirals.set(outer, spiral);
	return spiral;
}

/** When the sea has taken the last cell (the centre). */
function seaEndMs(battle) {
	const plan = planOf(battle);
	if (plan) return seaPlan.planEnd(plan, holdsOf(battle));
	return seaStartMs(battle) + spiralFor(outerBand(battle)).cells.length * SEA.CELL_MS;
}

/**
 * The moment (epoch ms) the cell at (x, z) sinks, or Infinity if it
 * never will (Classic, or not yet started). Cells beyond the ring wall
 * count as sea from the start.
 */
function sinkAtMs(battle, x, z) {
	if (!hasSea(battle) || !battle.centre) return Infinity;
	const plan = planOf(battle);
	if (plan) return seaPlan.planSinkAt(plan, holdsOf(battle), x - battle.centre.x, z - battle.centre.z);
	const i = spiralFor(outerBand(battle)).index.get(`${x - battle.centre.x},${z - battle.centre.z}`);
	return seaStartMs(battle) + (i === undefined ? 0 : i * SEA.CELL_MS);
}

/**
 * The sea's own clock at wall time `now`. Sudden death halts the sea by
 * moving every sink time on by its length up front (pauseSea), cells
 * already gone included: read at `now`, the last minute's drowned ground
 * would count as land again. While it runs, the sea stands where it
 * halted — which, on the shifted schedule, is its end (`endsAt`).
 */
function seaClock(battle, now = Date.now()) {
	const sd = battle && battle.suddenDeath;
	return suddenDeathActive(battle) && Number.isFinite(sd.endsAt) && now < sd.endsAt ? sd.endsAt : now;
}

/** Has the cell at (x, z) already gone under? */
function isSunk(battle, x, z, now = Date.now()) {
	return sinkAtMs(battle, x, z) <= seaClock(battle, now);
}

/** Every arena coordinate whose sink time is in (since, until], in order. */
function cellsSinkingBetween(battle, since, until) {
	const out = [];
	if (!hasSea(battle) || !battle.centre || !(until > since)) return out;
	const plan = planOf(battle);
	if (plan) return absolute(battle, seaPlan.planBetween(plan, holdsOf(battle), since, until));
	const { cells } = spiralFor(outerBand(battle));
	const start = seaStartMs(battle);
	const first = Math.max(0, Math.floor((since - start) / SEA.CELL_MS) + 1);
	const last = Math.min(cells.length - 1, Math.floor((until - start) / SEA.CELL_MS));
	for (let i = first; i <= last; i++) {
		const t = start + i * SEA.CELL_MS;
		if (t <= since || t > until) continue;
		out.push({ x: battle.centre.x + cells[i].dx, z: battle.centre.z + cells[i].dz, t });
	}
	return out;
}

/**
 * Every arena coordinate the sea has already taken by `until`, in sink
 * order. Used to re-sweep ground that came back after its cell sank
 * (line-clear gravity can drop a block onto drowned ground).
 */
function cellsSunkBy(battle, until) {
	const out = [];
	if (!hasSea(battle) || !battle.centre) return out;
	const plan = planOf(battle);
	if (plan) return absolute(battle, seaPlan.planSunkBy(plan, holdsOf(battle), until));
	const { cells } = spiralFor(outerBand(battle));
	const start = seaStartMs(battle);
	if (until < start) return out;
	const last = Math.min(cells.length - 1, Math.floor((until - start) / SEA.CELL_MS));
	for (let i = 0; i <= last; i++) {
		out.push({ x: battle.centre.x + cells[i].dx, z: battle.centre.z + cells[i].dz, t: start + i * SEA.CELL_MS });
	}
	return out;
}

/** Plan offsets → arena coordinates. */
function absolute(battle, offsets) {
	return offsets.map(c => ({ ...c, x: battle.centre.x + c.dx, z: battle.centre.z + c.dz }));
}

/** Cells due to sink within this window flash a warning. */
function seaWarningMs(battle) {
	const plan = planOf(battle);
	return plan ? plan.warningMs : SEA.WARNING_MS;
}

/**
 * The radius players may still place inside at `now`: in Tide, inside
 * the sea wall (never under 2); otherwise the full arena.
 */
function playRadiusAt(battle, now = Date.now()) {
	const full = fullRadius(battle);
	if (!isTide(battle)) return full;
	return seaPlan.tidePlayRadiusAt(planOf(battle), holdsOf(battle), seaClock(battle, now), full);
}

/**
 * Hold the sea still for `gapMs` (a server restart): later sink times
 * move by the gap, capped at 30 min (or `maxMs`: after a thaw, the
 * world clocks' own shift), so the sea does not catch up all at
 * once when the battle resumes. v2 plans only; a v1 spiral battle is
 * left alone. Holds (and their 300 s cap) are untouched. Bumps `seaRev`.
 *
 * @returns {number} The pause applied (ms).
 */
function pauseSea(battle, gapMs, { maxMs = PAUSE_MAX_MS } = {}) {
	const plan = planOf(battle);
	if (!plan) return 0;
	const cap = Number(maxMs) > 0 ? Number(maxMs) : PAUSE_MAX_MS;
	const gap = Math.min(cap, Math.max(0, Math.round(Number(gapMs) || 0)));
	if (!(gap > 0)) return 0;
	plan.offsetMs = (Number(plan.offsetMs) || 0) + gap;
	battle.seaRev = (Number(battle.seaRev) || 0) + 1;
	// Applied sink times move too: nothing sinks twice.
	if (Number.isFinite(battle.seaSunkUntil)) battle.seaSunkUntil += gap;
	return gap;
}

/**
 * Sea timing for clients (they compute the rest themselves). v2 leaves
 * out `cellMs`, so an old cached bundle switches its predictor off
 * instead of sinking the wrong cells.
 */
function publicSea(battle, now = Date.now()) {
	if (!hasSea(battle)) return null;
	const plan = planOf(battle);
	if (plan) {
		const out = {
			v: 2,
			kind: plan.kind,
			rev: Number(battle.seaRev) || 0,
			startsAt: seaPlan.planStart(plan),
			endsAt: seaEndMs(battle),
			outerBand: plan.outerBand,
			fronts: plan.fronts,
			stepMs: plan.stepMs,
			warningMs: plan.warningMs,
			serverNow: now,
		};
		// Sudden death (suddenDeath.js): the sea halted for it.
		const sd = publicSuddenDeath(battle);
		if (sd) out.suddenDeath = sd;
		if (plan.kind === seaPlan.KINDS.TIDE) {
			const tide = battle.tide || newTideState();
			out.flashMs = plan.flashMs;
			out.wallMinBand = plan.wallMinBand;
			out.holds = holdsOf(battle).map(h => Number(h) || 0);
			out.decided = Number.isInteger(tide.decided) ? tide.decided : -1;
			out.shorers = (Array.isArray(tide.shorers) ? tide.shorers : [])
				.map(c => ({ x: c.x, z: c.z, band: c.band }));
		}
		return out;
	}
	return {
		startsAt: seaStartMs(battle),
		endsAt: seaEndMs(battle),
		cellMs: SEA.CELL_MS,
		warningMs: SEA.WARNING_MS,
		outerBand: outerBand(battle),
		serverNow: now,
	};
}

module.exports = {
	BATTLE_MODES,
	SEA,
	PAUSE_MAX_MS,
	currentTimeScale,
	normaliseBattleMode,
	seaClock,
	planOf,
	planForBattle,
	newTideState,
	holdsOf,
	seaKind,
	isTide,
	seaWarningMs,
	playRadiusAt,
	pauseSea,
	hasSea,
	outerBand,
	seaStartMs,
	seaEndMs,
	sweepFraction,
	sinkAtMs,
	isSunk,
	cellsSinkingBetween,
	cellsSunkBy,
	publicSea,
};
