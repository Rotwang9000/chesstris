'use strict';

/**
 * Check service — gives a player whose king is about to be captured
 * a window of grace to either move the king to safety or capture the
 * attacker. Per player spec (May 2026):
 *
 *   "If a king is attempted to be captured (so one step later than
 *    normal check), they get 1 move with a time limit so they have
 *    a chance to escape. They get a big message on screen, the
 *    camera auto-zooms to their king, and a countdown timer runs.
 *    If they don't move out of the way in time then they are
 *    automatically captured. This takes place BEFORE the attacking
 *    piece has moved, so the king can always just take the piece if
 *    it is next to it… but the king cannot move onto a piece where
 *    it is threatened by another piece, just like with real check."
 *
 * Lifecycle:
 *   1. `startCheck(...)` is called from the chess move handler when
 *      a chess move WOULD capture another player's king. The
 *      attacker's move is deferred: the attacker piece stays put,
 *      the king stays put, and the defender has `CHECK_DEADLINE_MS`
 *      to act.
 *   2. While a check is pending against a defender:
 *        • the defender's tetris auto-fall is paused (client reads
 *          the flag from `game_update` payloads);
 *        • the defender's NEXT chess move must be a legal escape
 *          (king-out-of-danger or capture-the-attacker) — the chess
 *          handler delegates to `validateEscape` which rejects
 *          anything else;
 *        • the attacker piece is frozen so they can't sneak it
 *          elsewhere during the window.
 *   3. If the defender escapes, `cancelCheck(...)` clears the
 *      pending capture and the attacker has to re-issue any move on
 *      their own time.
 *   4. If the deadline expires, `expireCheck(...)` executes the
 *      original capture via the existing king-capture service. The
 *      original attacking piece is teleported to the king's square
 *      so the visual capture lines up with what the defender saw.
 *
 * The service is stateless beyond `world.pendingChecks` (one per
 * defender — see ./pendingChecks.js) and in-memory deadline timers
 * keyed by defender id, so persistence
 * snapshots survive process restarts (the deadline is rescheduled
 * from `deadlineAt` on next boot — see `rehydrate`).
 */

const World = require('../world/World');
const pieces = require('../game/pieces');
const captureShield = require('../world/captureShield');
const { respawnKing } = require('./kingLives');
const {
	checksOf,
	allChecks,
	checkForDefender,
	checkForAttackerPiece,
} = require('./pendingChecks');

// Time the defender has to escape before the king is auto-captured.
// Originally 30s but the user found that long enough for a single
// attacker piece to repeatedly shuffle into checking range and stall
// the game indefinitely. 20s still leaves ample time for the camera
// fly-over + a thoughtful move, but punishes lazy defenders.
const CHECK_DEADLINE_MS = 20000;

// How many times the SAME attacker piece may grant the SAME defender a
// grace move before subsequent attacks bypass the defer and capture
// the king directly. The first two attacks from a given attacker on a
// given king give that defender a 20s escape window; the third (or
// later) simply takes the king. Counted per (attacker piece, defender)
// pair: a piece that has used its warnings on one king still warns the
// next (seen 2026-11-26, a raider spent both on a bot and then took a
// new player's king unwarned). Resets implicitly when the attacker
// piece is captured / removed (the counts live on the piece itself, so
// they die with it).
const MAX_CHECK_DEFERS_PER_PIECE = 2;

/** Warnings `piece` has already given `defenderId`'s king. */
function attemptsOn(piece, defenderId) {
	const counts = piece && piece.checkAttempts;
	if (!counts || typeof counts !== 'object') return 0;
	return Number(counts[String(defenderId)]) || 0;
}

/** Count one more warning from `piece` to `defenderId`; returns the new count. */
function bumpAttempts(piece, defenderId) {
	// (an old save kept one number for every king: start afresh)
	if (!piece.checkAttempts || typeof piece.checkAttempts !== 'object') piece.checkAttempts = {};
	const n = attemptsOn(piece, defenderId) + 1;
	piece.checkAttempts[String(defenderId)] = n;
	return n;
}

function createCheckService({
	io,
	gameManager,
	broadcaster,
	kingCaptureService,
	activityLog = null,
} = {}) {
	if (!io) throw new Error('createCheckService: io required');
	if (!gameManager) throw new Error('createCheckService: gameManager required');
	if (!broadcaster) throw new Error('createCheckService: broadcaster required');
	if (!kingCaptureService) throw new Error('createCheckService: kingCaptureService required');

	// defenderId -> deadline timer
	const timers = new Map();

	function startCheck({ world, attackerPiece, kingPiece, queuedMove }) {
		if (!world || !attackerPiece || !kingPiece) return null;
		// One outstanding check per DEFENDER. If somebody already has
		// one against this king, leave it alone (the first attacker is
		// the one who gets the prize). Checks on other kings are
		// independent.
		const existing = checkForDefender(world, kingPiece.player);
		if (existing) return existing;

		const defenderId = kingPiece.player;

		// Anti-spam: a piece that has already burned through its
		// grace attempts on THIS defender's king doesn't get to defer
		// again. The caller should capture the king directly when
		// `startCheck` returns null with this reason.
		const priorAttempts = attemptsOn(attackerPiece, defenderId);
		// (a young kingdom's king is always warned: see captureShield)
		if (priorAttempts >= MAX_CHECK_DEFERS_PER_PIECE && !captureShield.youngKingMayFlee(world, defenderId)) {
			console.log(
				`[Check] ${attackerPiece.player} (${attackerPiece.type} ${attackerPiece.id}) `
				+ `exhausted check grace on ${defenderId} (${priorAttempts}/${MAX_CHECK_DEFERS_PER_PIECE}) — direct capture.`
			);
			return null;
		}

		const attackerId = attackerPiece.player;
		const deadlineAt = Date.now() + CHECK_DEADLINE_MS;

		// Bump the attempt count on the piece itself so it survives
		// persistence snapshots without needing a parallel structure
		// on the world. The count dies with the piece (capture /
		// removal) — exactly the lifecycle we want.
		// (not counted against a young king that may still flee: once its
		// escapes are spent, its attackers still owe the usual warnings —
		// "next time the check is lost, so is the kingdom" must be true)
		const attempt = captureShield.youngKingMayFlee(world, defenderId)
			? priorAttempts + 1
			: bumpAttempts(attackerPiece, defenderId);

		const check = {
			defenderId,
			attackerId,
			attackerPieceId: attackerPiece.id,
			attackerFrom: { x: attackerPiece.position.x, z: attackerPiece.position.z },
			attackerTo: { x: queuedMove.toX, z: queuedMove.toZ },
			kingPieceId: kingPiece.id,
			kingPos: { x: kingPiece.position.x, z: kingPiece.position.z },
			deadlineAt,
			startedAt: Date.now(),
			attempt,
			maxAttempts: MAX_CHECK_DEFERS_PER_PIECE,
			// (youth is judged now: a check begun on a young king that
			// runs out just after its tenth minute still lets it flee,
			// and it was never counted against the attacker's warnings)
			young: captureShield.youngKingMayFlee(world, defenderId),
		};
		checksOf(world)[String(defenderId)] = check;
		// A check is a strike: a sheltered attacker gives the shelter up
		// (the defender must be free to take the checking piece).
		captureShield.struck(world, attackerId);

		const timer = setTimeout(() => expireCheckOf(world.id, check), CHECK_DEADLINE_MS);
		timers.set(String(defenderId), timer);
		ensureSweep();

		try {
			io.to(world.id).emit('chess_check', { ...check });
		} catch (emitErr) {
			console.warn('[Check] emit chess_check failed:', emitErr.message);
		}

		if (activityLog && typeof activityLog.recordCheckStarted === 'function') {
			try {
				activityLog.recordCheckStarted({
					attackerId,
					defenderId,
					attackerPieceType: String(attackerPiece.type || '').toLowerCase(),
					deadlineMs: CHECK_DEADLINE_MS,
				});
			} catch (logErr) {
				console.warn('[Check] activity log failed:', logErr.message);
			}
		}

		try { broadcaster.broadcastGameUpdate(); }
		catch (broadcastErr) { console.warn('[Check] broadcast failed:', broadcastErr.message); }

		console.log(`[Check] ${attackerId} threatens ${defenderId}'s king — ${CHECK_DEADLINE_MS}ms to escape.`);
		return check;
	}

	/**
	 * The deadline of `check`, under whatever defender id it is filed
	 * now: signing in re-keys a guest's records (World.reassignPlayerId)
	 * while a check may be running.
	 */
	function expireCheckOf(worldId, check) {
		const world = World.getWorld();
		if (!world || world.id !== worldId) return;
		const entry = Object.entries(checksOf(world)).find(([, c]) => c === check);
		if (!entry) return; // (answered or cancelled already; a later check has its own timer)
		const defenderId = entry[0];
		if (String(check.defenderId) !== String(defenderId)) check.defenderId = defenderId;
		timers.delete(String(defenderId));
		expireCheck(worldId, defenderId);
	}

	/**
	 * Why an open check no longer stands, or null when it does: the
	 * checking piece is gone or has changed hands, its owner has fallen,
	 * or the king is gone. Nothing else cancels a check when that
	 * happens, and a check left open blocks the defender's drops and
	 * leaves the CHECK! banner up for the rest of its 20 s.
	 */
	function staleReason(world, check) {
		const list = world.chessPieces || [];
		const attacker = list.find(p => p && String(p.id) === String(check.attackerPieceId));
		if (!attacker || !attacker.position || String(attacker.player) !== String(check.attackerId)) return 'attacker_gone';
		const attackerRecord = world.players ? world.players[String(check.attackerId)] : null;
		if (!attackerRecord || attackerRecord.eliminated) return 'attacker_gone';
		const king = list.find(p => p && String(p.id) === String(check.kingPieceId));
		if (!king || !king.position || String(king.player) !== String(check.defenderId)) return 'threat_gone';
		return null;
	}

	/** Cancel every open check that no longer stands. @returns {number} how many */
	function sweepStaleChecks(world = World.getWorld()) {
		if (!world) return 0;
		let n = 0;
		for (const [defenderId, check] of Object.entries(checksOf(world))) {
			if (!check) continue;
			if (String(check.defenderId) !== String(defenderId)) check.defenderId = defenderId;
			const reason = staleReason(world, check);
			if (reason && cancelCheck(world, reason, defenderId)) n++;
		}
		return n;
	}

	let sweepTimer = null;
	function ensureSweep() {
		if (sweepTimer) return;
		sweepTimer = setInterval(() => {
			try { sweepStaleChecks(); } catch (err) { console.warn('[Check] sweep failed:', err.message); }
			const world = World.getWorld();
			if (!world || allChecks(world).length === 0) {
				clearInterval(sweepTimer);
				sweepTimer = null;
			}
		}, 1000);
		if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
	}

	function clearTimer(defenderId) {
		const timer = timers.get(String(defenderId));
		if (timer) clearTimeout(timer);
		timers.delete(String(defenderId));
	}

	/**
	 * @param {string} defenderId - whose check to cancel
	 */
	function cancelCheck(worldOrId, reason = 'escaped', defenderId) {
		const world = typeof worldOrId === 'string'
			? World.getWorld()
			: worldOrId;
		const snapshot = checkForDefender(world, defenderId);
		if (!world || !snapshot) return false;
		delete checksOf(world)[String(defenderId)];
		clearTimer(defenderId);
		try {
			io.to(world.id).emit('chess_check_cleared', {
				defenderId: snapshot.defenderId,
				attackerId: snapshot.attackerId,
				reason,
			});
		} catch (emitErr) {
			console.warn('[Check] emit chess_check_cleared failed:', emitErr.message);
		}
		try { broadcaster.broadcastGameUpdate(); }
		catch (broadcastErr) { console.warn('[Check] broadcast failed:', broadcastErr.message); }
		console.log(`[Check] cleared (${reason}) — ${snapshot.attackerId} → ${snapshot.defenderId}.`);
		return true;
	}

	function expireCheck(worldId, defenderId) {
		const world = World.getWorld();
		if (!world || world.id !== worldId) return;
		const snapshot = checkForDefender(world, defenderId);
		if (!snapshot) return;

		// Re-validate the threat before auto-capturing. External events
		// during the window — the attacker being captured / decayed /
		// line-cleared, or the king being removed and respawned
		// elsewhere by the king-life service — can dissolve the threat.
		// Auto-capturing on a stale snapshot would unfairly eliminate a
		// defender whose attacker is already gone. (Chess-H2)
		const attacker = (world.chessPieces || []).find(
			p => p && String(p.id) === String(snapshot.attackerPieceId)
		);
		const king = (world.chessPieces || []).find(
			p => p && String(p.id) === String(snapshot.kingPieceId)
		);
		let stillThreatens = false;
		if (!staleReason(world, snapshot)) {
			try {
				// (an attack, whatever the capture rules of the moment:
				// a pending reply or shelter doesn't lift a check)
				stillThreatens = gameManager.chessManager.isValidChessMove(
					world, attacker, king.position.x, king.position.z, { threatOnly: true }
				);
			} catch (_e) { stillThreatens = false; }
		}

		delete checksOf(world)[String(defenderId)];
		timers.delete(String(defenderId));

		if (!stillThreatens) {
			try {
				io.to(world.id).emit('chess_check_cleared', {
					defenderId: snapshot.defenderId,
					attackerId: snapshot.attackerId,
					reason: 'threat_gone',
				});
			} catch (emitErr) {
				console.warn('[Check] emit chess_check_cleared failed:', emitErr.message);
			}
			try { broadcaster.broadcastGameUpdate(); }
			catch (broadcastErr) { console.warn('[Check] broadcast failed:', broadcastErr.message); }
			console.log(`[Check] expired but threat dissolved (attacker/king changed) — no capture for ${snapshot.defenderId}.`);
			return;
		}

		// A young kingdom (captureShield.youngKingMayFlee): the king
		// slips away home and the realm stands.
		const youngAt = snapshot.young && Number.isFinite(Number(snapshot.startedAt)) ? Number(snapshot.startedAt) : Date.now();
		if (king && captureShield.youngKingMayFlee(world, snapshot.defenderId, youngAt)
			&& fleeHome(world, snapshot, king)) {
			return;
		}

		try {
			io.to(world.id).emit('chess_check_expired', {
				defenderId: snapshot.defenderId,
				attackerId: snapshot.attackerId,
			});
		} catch (emitErr) {
			console.warn('[Check] emit chess_check_expired failed:', emitErr.message);
		}

		// Remove the defending king from the board + piece list BEFORE
		// the capture service inherits the rest of the loser's forces.
		// The direct-capture path (chess.js) does this via
		// `pieces.removePiece` and only THEN runs executeKingCapture;
		// the deferred path used to skip it, so executeKingCapture's
		// "transfer every piece of the defeated player" loop handed the
		// LIVE king to the captor — captors ended up with two kings and
		// the king never reached the prison. (Chess-C1)
		try {
			const kingPiece = (world.chessPieces || []).find(
				p => p && String(p.id) === String(snapshot.kingPieceId)
			);
			if (kingPiece) {
				pieces.removePiece(world, kingPiece, {
					reason: pieces.REMOVAL_REASONS.CAPTURED,
					silent: true,
					// The attacker took it: counted as their capture (battle
					// sudden death: a check run out is a first capture).
					capturedBy: { playerId: snapshot.attackerId, pieceId: snapshot.attackerPieceId || null },
				});
			}
		} catch (removeErr) {
			console.warn('[Check] expire: king removal failed:', removeErr.message);
		}

		try {
			kingCaptureService.executeKingCapture(snapshot.attackerId, snapshot.defenderId);
		} catch (captureErr) {
			console.error('[Check] expire capture failed:', captureErr);
		}
		console.log(`[Check] expired — auto-capturing ${snapshot.defenderId} for ${snapshot.attackerId}.`);
	}

	/** A young king caught by a lost check goes home instead of being taken. */
	function fleeHome(world, snapshot, king) {
		const defenderId = String(snapshot.defenderId);
		const player = world.players ? world.players[defenderId] : null;
		let moved = null;
		try {
			moved = moveToSafety(world, defenderId, king) || respawnKing({ world, player, playerId: defenderId, piece: king });
		} catch (err) {
			console.warn('[Check] young king flight failed:', err.message);
		}
		// (nowhere to go: the check takes its course)
		if (!moved || !moved.to) return false;
		const escapesLeft = captureShield.noteKingFled(world, defenderId);
		const payload = {
			defenderId,
			attackerId: snapshot.attackerId,
			kingPieceId: king.id,
			from: moved ? moved.from : null,
			to: moved ? moved.to : null,
			escapesLeft,
		};
		try {
			io.to(world.id).emit('chess_check_cleared', {
				defenderId, attackerId: snapshot.attackerId, reason: 'king_fled',
			});
			io.to(world.id).emit('king_fled', payload);
		} catch (emitErr) {
			console.warn('[Check] emit king_fled failed:', emitErr.message);
		}
		if (activityLog && typeof activityLog.record === 'function') {
			try { activityLog.record('king_fled', payload); } catch (_e) { /* best-effort */ }
		}
		World.markDirty();
		try { broadcaster.broadcastGameUpdate(); }
		catch (broadcastErr) { console.warn('[Check] broadcast failed:', broadcastErr.message); }
		console.log(`[Check] expired — ${defenderId}'s young king fled home (${escapesLeft} escapes left).`);
		return true;
	}

	/**
	 * Where a fleeing young king goes: the free square of its own ground
	 * nearest its home that no enemy piece attacks (moving one square
	 * and staying in reach was no escape: 2026-12-03 review). Moves the
	 * king there and returns `{from, to}`, or null (the caller falls back
	 * to the plain trip home).
	 */
	function moveToSafety(world, defenderId, king) {
		const cells = world.board && world.board.cells;
		if (!cells || !king.position) return null;
		const zone = world.homeZones ? world.homeZones[defenderId] : null;
		const home = zone
			? { x: Math.round((zone.x || 0) + (zone.width || 8) / 2), z: Math.round((zone.z || 0) + (zone.height || 2) / 2) }
			: king.position;
		const from = { x: king.position.x, z: king.position.z };
		const squares = [];
		for (const [key, items] of Object.entries(cells)) {
			if (!Array.isArray(items) || items.length === 0) continue;
			if (!items.some(i => i && (i.type === 'tetromino' || i.type === 'home') && String(i.player) === defenderId)) continue;
			if (items.some(i => i && (i.type === 'chess' || i.type === 'ship'))) continue;
			const [x, z] = key.split(',').map(Number);
			if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
			squares.push({ x, z, d: Math.abs(x - home.x) + Math.abs(z - home.z) });
		}
		squares.sort((a, b) => a.d - b.d || a.x - b.x || a.z - b.z);
		// (near pieces, and any rook, bishop or queen on a line with the
		// square: those strike from across the board)
		const REACH = 16;
		const enemies = (world.chessPieces || []).filter(p => p && p.position && String(p.player) !== defenderId);
		const mayReach = (p, q) => {
			const dx = Math.abs(p.position.x - q.x);
			const dz = Math.abs(p.position.z - q.z);
			if (Math.max(dx, dz) <= REACH) return true;
			const type = String(p.type || '').toUpperCase();
			const straight = dx === 0 || dz === 0;
			const diagonal = dx === dz;
			return (straight && (type === 'ROOK' || type === 'QUEEN'))
				|| (diagonal && (type === 'BISHOP' || type === 'QUEEN'));
		};
		const attacked = (q) => enemies.some(p => mayReach(p, q)
			&& (() => {
				try { return gameManager.chessManager.isValidChessMove(world, p, q.x, q.z, { threatOnly: true }); }
				catch (_e) { return false; }
			})());
		for (const q of squares.slice(0, 60)) {
			pieces.relocatePiece(world, king, q);
			if (!attacked(q)) return { from, to: { x: q.x, z: q.z } };
		}
		pieces.relocatePiece(world, king, from);
		return null;
	}

	function isPlayerInCheck(world, playerId) {
		return !!checkForDefender(world, playerId);
	}

	function isAttackerInCheck(world, attackerPieceId) {
		return !!checkForAttackerPiece(world, attackerPieceId);
	}

	/**
	 * Decide whether a move proposed by the defender clears the
	 * check. Hypothetically apply the move on the live world (mutate
	 * + revert) and ask: can ANY opposing piece still legally reach
	 * the king's new position?
	 *
	 * @returns {{ ok: boolean, reason?: string, threatenedBy?: Object }}
	 */
	function validateEscape({ world, piece, toX, toZ }) {
		const check = piece ? checkForDefender(world, piece.player) : null;
		if (!check) return { ok: true };

		const pos = piece.position || {};
		const fromX = pos.x;
		const fromZ = pos.z;

		// No castling out of check (as in chess): the trial below moves
		// only the king, so a castle that opened a line onto it passed.
		const dxCastle = Math.abs(toX - fromX);
		const dzCastle = Math.abs(toZ - fromZ);
		if (String(piece.type || '').toUpperCase() === 'KING'
			&& ((dxCastle === 2 && dzCastle === 0) || (dxCastle === 0 && dzCastle === 2))) {
			const castle = typeof gameManager.chessManager._validateCastle === 'function'
				? gameManager.chessManager._validateCastle(world, piece, toX, toZ)
				: null;
			if (!castle || castle.valid) {
				return { ok: false, reason: 'no_castling_in_check', message: 'You cannot castle out of check.' };
			}
		}

		// We snapshot only what we mutate so the revert is cheap.
		const fromKey = `${fromX},${fromZ}`;
		const toKey = `${toX},${toZ}`;
		const originalFromCell = world.board.cells[fromKey]
			? world.board.cells[fromKey].slice()
			: null;
		const originalToCell = world.board.cells[toKey]
			? world.board.cells[toKey].slice()
			: null;
		const movedFromMarker = (originalFromCell || []).find(
			item => item && item.type === 'chess'
				&& String(item.pieceId) === String(piece.id)
		);
		const removedFromTarget = (originalToCell || []).filter(
			item => item && item.type === 'chess'
		);

		// Apply hypothetical move.
		piece.position = { x: toX, z: toZ };
		if (originalFromCell) {
			world.board.cells[fromKey] = originalFromCell.filter(item => item !== movedFromMarker);
		}
		if (originalToCell && movedFromMarker) {
			const stripped = originalToCell.filter(item => !(item && item.type === 'chess'));
			stripped.push(movedFromMarker);
			world.board.cells[toKey] = stripped;
		}
		// Remove the captured pieces (if any) from chessPieces list.
		const removedPieces = [];
		for (const marker of removedFromTarget) {
			const captured = world.chessPieces.find(
				p => p && String(p.id) === String(marker.pieceId)
			);
			if (captured) {
				removedPieces.push(captured);
				const idx = world.chessPieces.indexOf(captured);
				if (idx >= 0) world.chessPieces.splice(idx, 1);
			}
		}

		// Look up the king's CURRENT position (might be the king itself
		// that just moved).
		const kingPiece = world.chessPieces.find(
			p => p && String(p.id) === String(check.kingPieceId)
		);
		const kingX = kingPiece ? kingPiece.position.x : check.kingPos.x;
		const kingZ = kingPiece ? kingPiece.position.z : check.kingPos.z;

		let stillThreatenedBy = null;
		for (const opp of world.chessPieces) {
			if (!opp || String(opp.player) === String(check.defenderId)) continue;
			try {
				if (gameManager.chessManager.isValidChessMove(world, opp, kingX, kingZ, { threatOnly: true })) {
					stillThreatenedBy = opp;
					break;
				}
			} catch (_e) { /* defensive */ }
		}

		// Revert hypothetical move.
		piece.position = { x: fromX, z: fromZ };
		if (originalFromCell !== null) world.board.cells[fromKey] = originalFromCell;
		else delete world.board.cells[fromKey];
		if (originalToCell !== null) world.board.cells[toKey] = originalToCell;
		else delete world.board.cells[toKey];
		for (const p of removedPieces) world.chessPieces.push(p);

		if (stillThreatenedBy) {
			return {
				ok: false,
				reason: 'king still threatened after this move',
				threatenedBy: stillThreatenedBy,
			};
		}
		return { ok: true };
	}

	/**
	 * Called every time the defender makes a chess move during a
	 * check. Returns `false` if the move should be REJECTED.
	 */
	function shouldAllowDefenderMove({ world, piece, toX, toZ }) {
		if (!piece || !checkForDefender(world, piece.player)) return true;
		return validateEscape({ world, piece, toX, toZ });
	}

	function rehydrate() {
		const world = World.getWorld();
		if (!world) return;
		for (const check of allChecks(world)) {
			const defenderId = check.defenderId;
			const remaining = check.deadlineAt - Date.now();
			if (remaining <= 0) {
				expireCheck(world.id, defenderId);
				continue;
			}
			clearTimer(defenderId);
			timers.set(String(defenderId), setTimeout(() => expireCheckOf(world.id, check), remaining));
			ensureSweep();
			console.log(`[Check] rehydrated — ${remaining}ms remaining on ${check.attackerId} → ${defenderId}.`);
		}
	}

	/** Cancel every timer (world reset / shutdown / tests). */
	function reset() {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
		if (sweepTimer) clearInterval(sweepTimer);
		sweepTimer = null;
	}

	/**
	 * Cheap predicate the chess handlers call BEFORE deferring a king
	 * capture. Returns false if the attacker piece has already used
	 * up its grace deferrals on this defender — in that case the
	 * caller should capture the king directly instead of starting a
	 * new pending check.
	 */
	function canDeferCapture(world, attackerPiece, defenderId) {
		if (!world || !attackerPiece) return false;
		if (defenderId != null && checkForDefender(world, defenderId)) return false;
		return attemptsOn(attackerPiece, defenderId) < MAX_CHECK_DEFERS_PER_PIECE
			|| captureShield.youngKingMayFlee(world, defenderId);
	}

	return {
		startCheck,
		cancelCheck,
		expireCheck,
		isPlayerInCheck,
		isAttackerInCheck,
		canDeferCapture,
		shouldAllowDefenderMove,
		validateEscape,
		sweepStaleChecks,
		rehydrate,
		reset,
		CHECK_DEADLINE_MS,
		MAX_CHECK_DEFERS_PER_PIECE,
	};
}

module.exports = { createCheckService };
