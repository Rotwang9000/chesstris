/**
 * Thawing a frozen world: move every play clock on by the time it was
 * frozen, so the game resumes exactly where it stopped.
 *
 * A restart freezes the world first (world/freeze.js) and saves it with
 * `frozenAt`. Every deadline and "since" stamp in the world is a
 * wall-clock epoch ms, so time spent with the server down would
 * otherwise count against the players: a check's 20 s answered by
 * nobody, a raider's clock run out ashore, a new kingdom's shelter
 * gone, orbs expired, islands decayed, a quick-match bot seated. Adding
 * the gap to each of them makes the frozen seconds not have happened.
 *
 * What is moved (a positive, finite number only — 0 / null mean "never"):
 *
 *   players[*]
 *     lastTetrominoPlacementAt, lastChessMoveAt, lastActiveAt,
 *     lastMoveTime, lastActionAt, lastMoveAt   cooldowns, idle clocks
 *                                              (decay, gravity drift,
 *                                              dormancy, AI pacing)
 *     lastTetrominoPlacement (when a number)  legacy cooldown stamp
 *     lastDisconnectAt, joinedAt               ghost sweep, dormancy,
 *                                              return shelter
 *     eliminatedAt                             ghost-sweep reap grace
 *     shelteredUntil, foundedAt                captureShield shelter and
 *                                              young-king window
 *     answerDue[*]                             captureShield right of reply
 *     pauseState.pausedAt (active pause)       pause budget / auto-resume
 *     pauseState.lastResumeAt
 *   pendingChecks[*] (and a legacy pendingCheck)
 *     deadlineAt, startedAt                    the check's answer window;
 *                                              `clockShiftMs` notes the
 *                                              total moved (the client
 *                                              keys a check by startedAt)
 *   disconnectedSince[*] (number or .since)   island decay clocks
 *   powerUps[*].spawnedAt, .expiresAt          orb lifetime
 *   pendingKingCaptures[*].timestamp           simultaneous-capture window
 *   worldFleet.respawnAt[*]                    world longship rebuilds
 *   chessPieces[*]
 *     raid.startedAt, raid.deadline            a raider's clock ashore
 *     unsupportedSince                         no-cell grace (integrity)
 *     awaitingPromotionAt, lastRespawnAt, _suicidalDetonateAt
 *   board.cells[*][*].readyAt                  a longship still rowing
 *   battles[*]
 *     createdAt                                lobby timeout
 *     autoStartAt                              quick match: bots fill in
 *     finishedAt                               results linger
 *     seats[*].offlineSince                    bot takes an absent seat
 *     fleet.respawnAt[*]                       battle longship rebuilds
 *     fleet.voyages[*].prevAt                  bots' voyage memory
 *     paceSamples[*].t                         adaptive bot tempo window
 *
 * Deliberately NOT moved:
 *
 *   battles[*].startedAt, seaSunkUntil, seaSeenAt and every sea field — the rising
 *     sea is paused by the battle sea itself on restore (the battle sea
 *     redesign: sea.pauseSea(battle, gap) / battle.seaPlan.offsetMs);
 *     moving startedAt here as well would pause it twice. `lastThaw()`
 *     below gives that code the gap. A running sudden death's clock
 *     (battles[*].suddenDeath) waits with the sea, moved by the same
 *     pause (battle/suddenDeath.js shiftClock).
 *   History: activityLog, kingPrison, lastAction, seats[*].outAt,
 *     stowedKingdom / dormantSince, createdAt / updatedAt of the world.
 *   In-memory clocks (ghost sweep, lone-king, home-zone idle maps):
 *     they start afresh with the process.
 *
 * The hold (THAW_HOLD_MS): the server stays frozen for a few seconds
 * after it is back (serverFreeze.holdAfterThaw), so every page has
 * reconnected, reloaded into a new build if there is one, and re-synced
 * its board before anything moves, and the players see a countdown
 * rather than being dropped straight back in. The clocks move by the
 * downtime PLUS the hold, so at the resume everything stands exactly
 * where it stood at the freeze. A world down longer than the cap (or
 * whose thaw failed) simply resumes: no shift, no hold.
 */

'use strict';

/** A frozen world thaws (clocks moved on) only if it was down less than this. */
const THAW_GAP_CAP_MS = 30 * 60 * 1000;
/**
 * After a thaw, the realm stays frozen this long before play resumes.
 * The owner asked for ~5 s that players can see; a page needs about
 * half a second after the server listens to be back and told (it retries
 * twice a second while frozen), so the hold is a little longer than the
 * count it should show ("Thawing in 5…" on a typical page).
 */
const THAW_HOLD_MS = 5500;

const PLAYER_FIELDS = Object.freeze([
	'lastTetrominoPlacementAt', 'lastChessMoveAt', 'lastActiveAt', 'lastMoveTime',
	'lastActionAt', 'lastMoveAt', 'lastTetrominoPlacement',
	'lastDisconnectAt', 'joinedAt', 'eliminatedAt',
	'shelteredUntil', 'foundedAt',
]);
const CHECK_FIELDS = Object.freeze(['deadlineAt', 'startedAt']);
const PIECE_FIELDS = Object.freeze(['unsupportedSince', 'awaitingPromotionAt', 'lastRespawnAt', '_suicidalDetonateAt']);
const BATTLE_FIELDS = Object.freeze(['createdAt', 'autoStartAt', 'finishedAt']);
/** Sea timing: the battle sea pauses itself (see header). */
const BATTLE_SEA_FIELDS_NOT_SHIFTED = Object.freeze(['startedAt', 'seaSunkUntil', 'seaSeenAt', 'seaPlan', 'suddenDeath']);

let _lastThaw = null;

/**
 * How long a saved world was frozen, as boot sees it.
 * @returns {{ gapMs: number, rawGapMs: number, overCap: boolean }}
 *   `gapMs` is what to shift by: 0 when the save was not a freeze, the
 *   clock went backwards, or it was down longer than the cap (a world
 *   left that long simply resumes, as after any restart).
 */
function thawGap(frozenAt, bootNow = Date.now(), capMs = THAW_GAP_CAP_MS) {
	const at = Number(frozenAt);
	if (!Number.isFinite(at) || at <= 0) return { gapMs: 0, rawGapMs: 0, overCap: false };
	const raw = Math.max(0, Number(bootNow) - at);
	if (raw > capMs) return { gapMs: 0, rawGapMs: raw, overCap: true };
	return { gapMs: raw, rawGapMs: raw, overCap: false };
}

/**
 * Move every play clock in `world` on by `gapMs` (see the header for the
 * list). Mutates in place.
 *
 * @param {Object} world
 * @param {number} gapMs
 * @returns {{ shifted: number, fields: Object<string, number> }} how many
 *   timestamps moved, in all and per field path
 */
function shiftWorldClocks(world, gapMs) {
	const gap = Number(gapMs);
	const out = { shifted: 0, fields: {} };
	if (!world || typeof world !== 'object' || !Number.isFinite(gap) || gap <= 0) return out;

	const bump = (obj, key, label) => {
		if (!obj || typeof obj !== 'object') return false;
		const v = obj[key];
		if (typeof v !== 'number' && typeof v !== 'string') return false;
		const n = Number(v);
		if (v === '' || !Number.isFinite(n) || n <= 0) return false;
		obj[key] = n + gap;
		out.shifted += 1;
		out.fields[label] = (out.fields[label] || 0) + 1;
		return true;
	};
	const bumpValues = (map, label) => {
		if (!map || typeof map !== 'object') return;
		for (const key of Object.keys(map)) bump(map, key, label);
	};
	const each = (coll, fn) => {
		if (!coll || typeof coll !== 'object') return;
		for (const item of Array.isArray(coll) ? coll : Object.values(coll)) {
			if (item && typeof item === 'object') fn(item);
		}
	};

	// ── Players ──────────────────────────────────────────────────────
	each(world.players, (p) => {
		for (const f of PLAYER_FIELDS) bump(p, f, `players.${f}`);
		bumpValues(p.answerDue, 'players.answerDue');
		const ps = p.pauseState;
		if (ps && typeof ps === 'object') {
			if (ps.active) bump(ps, 'pausedAt', 'players.pauseState.pausedAt');
			bump(ps, 'lastResumeAt', 'players.pauseState.lastResumeAt');
		}
	});

	// ── Checks ───────────────────────────────────────────────────────
	const shiftCheck = (check) => {
		let moved = false;
		for (const f of CHECK_FIELDS) moved = bump(check, f, `pendingChecks.${f}`) || moved;
		if (moved) check.clockShiftMs = (Number(check.clockShiftMs) || 0) + gap;
	};
	each(world.pendingChecks, shiftCheck);
	if (world.pendingCheck && typeof world.pendingCheck === 'object') shiftCheck(world.pendingCheck);

	// ── Island decay ─────────────────────────────────────────────────
	if (world.disconnectedSince && typeof world.disconnectedSince === 'object') {
		for (const key of Object.keys(world.disconnectedSince)) {
			const entry = world.disconnectedSince[key];
			if (entry && typeof entry === 'object') bump(entry, 'since', 'disconnectedSince');
			else bump(world.disconnectedSince, key, 'disconnectedSince');
		}
	}

	// ── Orbs, simultaneous king captures, world longships ────────────
	each(world.powerUps, (orb) => {
		bump(orb, 'spawnedAt', 'powerUps.spawnedAt');
		bump(orb, 'expiresAt', 'powerUps.expiresAt');
	});
	each(world.pendingKingCaptures, (c) => bump(c, 'timestamp', 'pendingKingCaptures.timestamp'));
	if (world.worldFleet && typeof world.worldFleet === 'object') {
		bumpValues(world.worldFleet.respawnAt, 'worldFleet.respawnAt');
	}

	// ── Chess pieces ─────────────────────────────────────────────────
	each(world.chessPieces, (piece) => {
		for (const f of PIECE_FIELDS) bump(piece, f, `chessPieces.${f}`);
		if (piece.raid && typeof piece.raid === 'object') {
			bump(piece.raid, 'startedAt', 'chessPieces.raid.startedAt');
			bump(piece.raid, 'deadline', 'chessPieces.raid.deadline');
		}
	});

	// ── Board cells: longships still rowing ──────────────────────────
	const cells = world.board && world.board.cells;
	if (cells && typeof cells === 'object') {
		for (const key of Object.keys(cells)) {
			const contents = cells[key];
			if (!Array.isArray(contents)) continue;
			for (const item of contents) bump(item, 'readyAt', 'board.cells.readyAt');
		}
	}

	// ── Battles (never the sea: see header) ──────────────────────────
	each(world.battles, (battle) => {
		for (const f of BATTLE_FIELDS) bump(battle, f, `battles.${f}`);
		each(battle.seats, (seat) => bump(seat, 'offlineSince', 'battles.seats.offlineSince'));
		if (battle.fleet && typeof battle.fleet === 'object') {
			bumpValues(battle.fleet.respawnAt, 'battles.fleet.respawnAt');
			each(battle.fleet.voyages, (memo) => bump(memo, 'prevAt', 'battles.fleet.voyages.prevAt'));
		}
		each(battle.paceSamples, (s) => bump(s, 't', 'battles.paceSamples.t'));
	});

	return out;
}

/**
 * Boot: thaw the restored world if its save was a freeze.
 *
 * The clocks move by the downtime plus `holdMs` (the realm stays frozen
 * that long after boot; see the header), so `gapMs` is the whole shift
 * and `resumeAt` the moment play resumes. Over the cap: no shift and no
 * hold (`holdMs` 0, `resumeAt` = now).
 *
 * @returns {{ thawed: boolean, gapMs: number, rawGapMs: number, overCap: boolean,
 *   holdMs: number, resumeAt: number, shifted: number, fields: Object }}
 */
function thawWorld(world, frozenAt, { now = Date.now(), capMs = THAW_GAP_CAP_MS, holdMs = THAW_HOLD_MS, log = null } = {}) {
	const gap = thawGap(frozenAt, now, capMs);
	const result = { thawed: false, ...gap, holdMs: 0, resumeAt: now, shifted: 0, fields: {} };
	if (!(Number(frozenAt) > 0)) return result;
	const hold = gap.overCap ? 0 : Math.max(0, Math.round(Number(holdMs) || 0));
	const shiftBy = gap.overCap ? 0 : gap.gapMs + hold;
	result.gapMs = shiftBy;
	result.holdMs = hold;
	result.resumeAt = now + hold;
	if (shiftBy > 0) {
		const shift = shiftWorldClocks(world, shiftBy);
		result.thawed = true;
		result.shifted = shift.shifted;
		result.fields = shift.fields;
	}
	_lastThaw = {
		frozenAt: Number(frozenAt), thawedAt: now, resumeAt: now + hold, holdMs: hold,
		gapMs: shiftBy, rawGapMs: gap.rawGapMs, overCap: gap.overCap,
	};
	if (typeof log === 'function') {
		const secs = (gap.rawGapMs / 1000).toFixed(1);
		log(gap.overCap
			? `[Freeze] frozen ${secs}s ago (over the ${Math.round(capMs / 60000)} min cap); the world simply resumes`
			: `[Freeze] thawed after ${secs}s; shifted ${result.shifted} timers; resuming in ${(hold / 1000).toFixed(1)}s`);
	}
	return result;
}

/**
 * The last thaw this process did, or null: `{ frozenAt, thawedAt, gapMs,
 * rawGapMs, overCap }`. For the battle sea, which pauses itself.
 */
function lastThaw() {
	return _lastThaw ? { ..._lastThaw } : null;
}

/** How long after a thaw reconnecting pages are told how far it moved the clocks. */
const THAW_NOTICE_MS = 5 * 60 * 1000;

/**
 * What a page reconnecting after a restart is told (`server_thaw`): how
 * far the play clocks moved, so its held countdowns (the shelter) move
 * by the server's gap rather than by however long the page itself
 * happened to stay frozen; and, during the hold, how long until play
 * resumes (`resumeInMs`, relative: the page's own clock may be off).
 * Null when there was no recent thaw.
 * @returns {{ frozenAt: number, thawedAt: number, gapMs: number, resumeAt: number, resumeInMs: number } | null}
 */
function thawNotice(now = Date.now(), windowMs = THAW_NOTICE_MS) {
	if (!_lastThaw) return null;
	if (!(now - _lastThaw.thawedAt <= windowMs)) return null;
	const resumeAt = Number.isFinite(_lastThaw.resumeAt) ? _lastThaw.resumeAt : _lastThaw.thawedAt;
	return {
		frozenAt: _lastThaw.frozenAt,
		thawedAt: _lastThaw.thawedAt,
		gapMs: _lastThaw.gapMs,
		resumeAt,
		resumeInMs: Math.max(0, resumeAt - now),
	};
}

module.exports = {
	THAW_GAP_CAP_MS,
	THAW_HOLD_MS,
	THAW_NOTICE_MS,
	thawNotice,
	PLAYER_FIELDS,
	CHECK_FIELDS,
	PIECE_FIELDS,
	BATTLE_FIELDS,
	BATTLE_SEA_FIELDS_NOT_SHIFTED,
	thawGap,
	shiftWorldClocks,
	thawWorld,
	lastThaw,
};
