/**
 * Sudden death — the decider for kings the sea would take together.
 *
 * The fair sea (Quick's rotated fronts, Tide's whole-band floods) reaches
 * kings that never moved in the same millisecond, which used to end the
 * battle as a draw ("Swept away"). The owner wanted a winner instead
 * (2026-12-09): "Maybe we need some kind of sudden death mode to decide
 * the winner".
 *
 * So when the sea is about to take EVERY king still standing at one
 * scheduled moment (the exact case that was a `drowned_together` draw),
 * the sea halts and sudden death begins:
 *
 *   • the first capture of an enemy piece by any of those seats wins the
 *     battle outright ('first_capture');
 *   • no capture before the clock runs out: the biggest army wins
 *     (P1 N3 B3 R5 Q9, king 0) ('material'); armies level, the most
 *     captures made in the battle ('captures'); then the most moves
 *     ('moves');
 *   • level on all three: the sea resumes from where it halted, and kings
 *     it takes together still draw.
 *
 * Only captures between seats still in the sudden death count (a stray
 * piece of a seat already out is no rival).
 *
 * Once per battle. The halt is `sea.pauseSea(battle, duration)` taken up
 * front: every later sink time moves by the duration, so the sea picks up
 * exactly where it stopped if nobody wins. A restart pauses the sea and
 * the sudden-death clock together (BattleManager.init), never one alone.
 *
 * State (persisted on the battle record):
 *   battle.suddenDeath = {
 *     startedAt, endsAt,        epoch ms (server clock)
 *     seats: [seatId],          the seats in it (every king standing)
 *     winnerSeatId,             the first capture's seat, once there is one
 *     outcome                   null while running; 'first_capture' |
 *                               'material' | 'captures' | 'moves' |
 *                               'level' once settled (or the reason the
 *                               battle ended some other way meanwhile)
 *     scores                    on time: { material, captures, moves },
 *                               each { seatId: n }
 *   }
 */

'use strict';

const SUDDEN_DEATH = Object.freeze({
	/** Start this long before the kings' shared sink time (their cells flash). */
	LEAD_MS: 3000,
	/** How long it lasts (scaled by a playtest's sea time scale). */
	DURATION_MS: 60 * 1000,
	/** Never shorter than this, however fast a playtest sea runs. */
	MIN_DURATION_MS: 10 * 1000,
});

/** Material for the "biggest army" decider. Kings count nothing. */
const PIECE_VALUES = Object.freeze({ PAWN: 1, KNIGHT: 3, BISHOP: 3, ROOK: 5, QUEEN: 9, KING: 0 });

const OUTCOMES = Object.freeze({
	FIRST_CAPTURE: 'first_capture', MATERIAL: 'material', CAPTURES: 'captures', MOVES: 'moves', LEVEL: 'level',
});

/** On time, these decide in turn: the first with one seat on top wins. */
const ON_TIME_ORDER = Object.freeze([OUTCOMES.MATERIAL, OUTCOMES.CAPTURES, OUTCOMES.MOVES]);

/** Sudden death's length for this battle (a playtest sea runs it faster). */
function durationFor(battle) {
	const scale = Number(battle?.seaPlan?.timeScale);
	const s = Number.isFinite(scale) && scale > 0 && scale <= 1 ? scale : 1;
	return Math.max(SUDDEN_DEATH.MIN_DURATION_MS, Math.round(SUDDEN_DEATH.DURATION_MS * s));
}

/** Is sudden death running (started, not yet settled)? */
function isActive(battle) {
	const sd = battle && battle.suddenDeath;
	return !!(sd && !sd.outcome);
}

/**
 * Should sudden death start now? Only when it never has in this battle,
 * at least two seats stand, and every standing king sinks at one and the
 * same scheduled moment, no more than LEAD_MS away.
 *
 * @param {Object} battle
 * @param {Array<{seatId:string, king:{position:{x:number,z:number}}|null}>} standing
 * @param {Function} sinkAt (x, z) => epoch ms
 * @param {number} now
 * @returns {number|null} the shared sink time, or null
 */
function dueToStart(battle, standing, sinkAt, now) {
	if (!battle || battle.suddenDeath) return null;
	if (!Array.isArray(standing) || standing.length < 2) return null;
	let shared = null;
	for (const { king } of standing) {
		if (!king || !king.position) return null;
		const t = sinkAt(king.position.x, king.position.z);
		if (!Number.isFinite(t) || t <= now) return null;
		if (shared === null) shared = t;
		else if (t !== shared) return null;
	}
	return shared !== null && shared - now <= SUDDEN_DEATH.LEAD_MS ? shared : null;
}

/** A fresh record for a sudden death starting at `now`. */
function begin(battle, seatIds, now) {
	battle.suddenDeath = {
		startedAt: now,
		endsAt: now + durationFor(battle),
		seats: seatIds.map(String),
		winnerSeatId: null,
		outcome: null,
	};
	return battle.suddenDeath;
}

/**
 * A capture was just recorded. The first one by a sudden-death seat, of
 * another seat's piece, while it runs, decides the battle (settled by the
 * next sea tick). Later ones change nothing.
 * @returns {boolean} true when this capture is the decider
 */
function noteCapture(battle, captorId, victimOwner, now) {
	if (!isActive(battle)) return false;
	const sd = battle.suddenDeath;
	if (sd.winnerSeatId) return false;
	const captor = String(captorId);
	const victim = String(victimOwner);
	// (between the seats still in it: a stray piece of a seat already out
	// is no rival)
	if (!sd.seats.includes(captor) || !sd.seats.includes(victim) || victim === captor) return false;
	if (!(now <= sd.endsAt)) return false;
	sd.winnerSeatId = captor;
	sd.decidedAt = now;
	return true;
}

/** Each seat's material (pieces on the board, kings 0). */
function materialBySeat(chessPieces, seatIds) {
	const out = {};
	for (const id of seatIds) out[String(id)] = 0;
	for (const p of chessPieces || []) {
		if (!p) continue;
		const owner = String(p.player);
		if (!(owner in out)) continue;
		out[owner] += PIECE_VALUES[String(p.type || '').toUpperCase()] || 0;
	}
	return out;
}

/** The one seat with the highest score, or null when the top is shared. */
function soleTop(scores) {
	let best = null;
	let bestValue = -Infinity;
	let shared = false;
	for (const [seatId, value] of Object.entries(scores || {})) {
		if (value > bestValue) { best = seatId; bestValue = value; shared = false; } else if (value === bestValue) shared = true;
	}
	return shared ? null : best;
}

/** The one seat with the most material, or null when the top is shared. */
const materialWinner = soleTop;

/**
 * The clock ran out: material, then captures, then moves.
 * @param {{material:Object, captures:Object, moves:Object}} scores
 * @returns {{by:string, winnerSeatId:string}|null} null: level on all three
 */
function decideOnTime(scores) {
	for (const by of ON_TIME_ORDER) {
		const winnerSeatId = soleTop(scores && scores[by]);
		if (winnerSeatId) return { by, winnerSeatId };
	}
	return null;
}

/** Order two seats by the on-time scores (best first), for the standings. */
function compareOnTime(scores, a, b) {
	for (const by of ON_TIME_ORDER) {
		const s = (scores && scores[by]) || {};
		const diff = (Number(s[String(b)]) || 0) - (Number(s[String(a)]) || 0);
		if (diff) return diff;
	}
	return 0;
}

/** What clients are told (inside the battle's public sea). */
function publicSuddenDeath(battle) {
	const sd = battle && battle.suddenDeath;
	if (!sd) return null;
	return {
		startedAt: sd.startedAt,
		endsAt: sd.endsAt,
		seats: Array.isArray(sd.seats) ? sd.seats.slice() : [],
		outcome: sd.outcome || null,
	};
}

/** A restart paused the sea by `gapMs`: the sudden-death clock waits too. */
function shiftClock(battle, gapMs) {
	const sd = battle && battle.suddenDeath;
	const gap = Number(gapMs);
	if (!sd || sd.outcome || !(gap > 0)) return 0;
	if (Number.isFinite(sd.startedAt)) sd.startedAt += gap;
	if (Number.isFinite(sd.endsAt)) sd.endsAt += gap;
	return gap;
}

module.exports = {
	SUDDEN_DEATH,
	PIECE_VALUES,
	OUTCOMES,
	ON_TIME_ORDER,
	durationFor,
	isActive,
	dueToStart,
	begin,
	noteCapture,
	materialBySeat,
	materialWinner,
	decideOnTime,
	compareOnTime,
	publicSuddenDeath,
	shiftClock,
};
