/**
 * A fair chance to answer, in the shared world.
 *
 * Seen on 2026-11-26: a player founded a kingdom 30 squares from a bot
 * that was already raiding; its knight took eleven pieces and the king
 * in 100 seconds, one every 5 to 20 seconds, while the player was still
 * finding their feet. A human skipping their drops could do the same.
 * Two rules stop that:
 *
 *   • Shelter. A kingdom just founded can't be captured from for
 *     NEW_KINGDOM_MS, one whose ruler has just come back online for
 *     RETURN_MS (offline kingdoms are already safe from raiders). The
 *     shelter ends early the moment its owner captures something: a
 *     ruler who strikes is fair game.
 *     Line clears don't cost a sheltered kingdom pieces either: one
 *     that would drown or be knocked off steps to the nearest free
 *     square of its own ground instead (game/BoardManager.js).
 *   • A young king. For YOUNG_KINGDOM_MS after founding, a king caught
 *     by a check (warned, not answered) flees home instead of the whole
 *     realm falling to the captor, YOUNG_KING_ESCAPES times (2026-12-03:
 *     the owner asked for new kingdoms to get extra protection). Its
 *     attackers always give the check warning, however many they have
 *     given before.
 *   • Right of reply. After A takes one of B's pieces, A may not take
 *     another of B's until B has answered (made a chess move, or
 *     skipped one) or REPLY_MS has passed. Duels go back and forth as
 *     in chess; an idle victim still loses, but slowly enough that
 *     anyone at the screen can fight back.
 *
 * World only: battles are short games everyone sat down to play.
 * Bots both obey and are covered (a bot's kingdom gets the reply rule;
 * bots are never sheltered).
 *
 * State lives on the player records, so it is saved with the world:
 *   record.shelteredUntil  ms
 *   record.answerDue       { [attackerId]: ms of the capture }
 *   record.foundedAt       ms the kingdom was set down (first entry / fresh restore)
 *   record.kingEscapes     young-king escapes used
 *   record.lastChessMoveAt ms (already kept by every move path)
 */

'use strict';

const SHIELD = Object.freeze({
	NEW_KINGDOM_MS: 90 * 1000,
	RETURN_MS: 45 * 1000,
	/** Away at least this long to earn the return shelter (a reload doesn't). */
	RETURN_AWAY_MIN_MS: 2 * 60 * 1000,
	REPLY_MS: 25 * 1000,
	/** A kingdom this young has a king that slips away from a lost check... */
	YOUNG_KINGDOM_MS: 10 * 60 * 1000,
	/** ...this many times, before the usual rules (the realm falls) apply. */
	YOUNG_KING_ESCAPES: 2,
});

const SHIELD_TEXT = Object.freeze({
	sheltered: 'That kingdom has only just arrived: it is sheltered for a few moments.',
	reply_turn: 'Give them a chance to answer: you can take another of their pieces once they have moved.',
});

function recordOf(world, playerId) {
	if (!world || !world.players || playerId == null) return null;
	return world.players[String(playerId)] || null;
}

function isBot(record) {
	return !!(record && (record.isComputer || record.isAi || record.isAI));
}

/** Is this a shared-world kingdom (not a battle seat)? */
function inWorld(record) {
	return !!record && !record.battleId;
}

/**
 * The veto for `attackerId` taking a piece owned by `ownerId`, or null.
 * `{ reason, message, waitMs }`.
 */
function shieldVeto(world, attackerId, ownerId, now = Date.now()) {
	if (attackerId == null || ownerId == null || String(attackerId) === String(ownerId)) return null;
	const owner = recordOf(world, ownerId);
	const attacker = recordOf(world, attackerId);
	if (!inWorld(owner) || !inWorld(attacker)) return null;

	const until = Number(owner.shelteredUntil) || 0;
	if (until > now) {
		return { reason: 'sheltered', message: SHIELD_TEXT.sheltered, waitMs: until - now };
	}

	const raw = owner.answerDue ? owner.answerDue[String(attackerId)] : undefined;
	const due = Number(raw);
	if (raw != null && Number.isFinite(due)) {
		const answered = (Number(owner.lastChessMoveAt) || 0) > due;
		const waited = now - due >= SHIELD.REPLY_MS;
		if (!answered && !waited) {
			return { reason: 'reply_turn', message: SHIELD_TEXT.reply_turn, waitMs: SHIELD.REPLY_MS - (now - due) };
		}
	}
	return null;
}

/**
 * A capture happened: the victim now has a reply owed by the attacker,
 * and an attacker who was sheltered gives the shelter up.
 */
function noteCapture(world, attackerId, victimId, now = Date.now()) {
	if (attackerId == null || victimId == null || String(attackerId) === String(victimId)) return;
	struck(world, attackerId, now);
	const victim = recordOf(world, victimId);
	const attacker = recordOf(world, attackerId);
	if (!inWorld(victim) || !inWorld(attacker)) return;
	if (!victim.answerDue || typeof victim.answerDue !== 'object') victim.answerDue = {};
	victim.answerDue[String(attackerId)] = now;
	// (old entries: anything past the reply window is spent)
	for (const [id, at] of Object.entries(victim.answerDue)) {
		if (now - Number(at) >= SHIELD.REPLY_MS && id !== String(attackerId)) delete victim.answerDue[id];
	}
}

/**
 * `playerId` struck at someone (a capture, or a check on a king): a
 * ruler who strikes is fair game, so any shelter they had is over.
 */
function struck(world, playerId, now = Date.now()) {
	const record = recordOf(world, playerId);
	if (record && Number(record.shelteredUntil) > now) record.shelteredUntil = 0;
}

/**
 * Shelter a human's kingdom for `ms` (never shortens one already
 * running). Bots and battle seats are never sheltered.
 * @returns {number} the shelter's end, or 0 when none applies
 */
function shelter(world, playerId, ms, now = Date.now()) {
	const record = recordOf(world, playerId);
	if (!inWorld(record) || isBot(record)) return 0;
	const until = now + ms;
	if (!(Number(record.shelteredUntil) >= until)) record.shelteredUntil = until;
	return record.shelteredUntil;
}

/**
 * Was this ruler away long enough to earn the return shelter? From the
 * record's saved `lastDisconnectAt` (stamped when the last socket
 * closes); never seen to leave: no.
 */
function awayLongEnough(record, now = Date.now()) {
	const left = Number(record && record.lastDisconnectAt) || 0;
	return left > 0 && now - left >= SHIELD.RETURN_AWAY_MIN_MS;
}

/** A kingdom was set down for `playerId` (first entry, or restored afresh). */
function founded(world, playerId, now = Date.now()) {
	const record = recordOf(world, playerId);
	if (!inWorld(record) || isBot(record)) return;
	record.foundedAt = now;
	record.kingEscapes = 0;
}

/** May `playerId`'s king flee a lost check (a young human world kingdom with escapes left)? */
function youngKingMayFlee(world, playerId, now = Date.now()) {
	const record = recordOf(world, playerId);
	if (!inWorld(record) || isBot(record)) return false;
	const at = Number(record.foundedAt) || 0;
	if (!(at > 0) || now - at >= SHIELD.YOUNG_KINGDOM_MS) return false;
	return (Number(record.kingEscapes) || 0) < SHIELD.YOUNG_KING_ESCAPES;
}

/** Count one young-king escape; returns how many are left. */
function noteKingFled(world, playerId) {
	const record = recordOf(world, playerId);
	if (!record) return 0;
	record.kingEscapes = (Number(record.kingEscapes) || 0) + 1;
	return Math.max(0, SHIELD.YOUNG_KING_ESCAPES - record.kingEscapes);
}

/** Is `playerId`'s kingdom sheltered right now? */
function isSheltered(world, playerId, now = Date.now()) {
	const record = recordOf(world, playerId);
	return !!record && inWorld(record) && Number(record.shelteredUntil) > now;
}

/** Seconds of shelter left for a player (0 when none), for the client. */
function shelterLeftMs(world, playerId, now = Date.now()) {
	const record = recordOf(world, playerId);
	const until = record ? Number(record.shelteredUntil) || 0 : 0;
	return Math.max(0, until - now);
}

module.exports = {
	SHIELD,
	SHIELD_TEXT,
	shieldVeto,
	noteCapture,
	struck,
	shelter,
	awayLongEnough,
	shelterLeftMs,
	isSheltered,
	founded,
	youngKingMayFlee,
	noteKingFled,
};
