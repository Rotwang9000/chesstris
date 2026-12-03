/**
 * Chess-flow socket handlers:
 *   • chess_move
 *   • promote_pawn
 *   • detonate_pawn
 *
 * King capture, simultaneous-capture detection and the King's Duel
 * mini-game are handled by the king/* services this module composes.
 */

const captureShield = require('../world/captureShield');
const World = require('../world/World');
const { checkForDefender, checkForAttackerPiece } = require('../king/pendingChecks');
const { PLAYER_SETTINGS, GAME_RULES } = require('../game/Constants');
const { getCooldownRemainingMs } = require('../utils/cooldowns');
const cells = require('../game/cells');
const pieces = require('../game/pieces');
const moveAudit = require('../game/moveAudit');
const territory = require('../game/territory');
// Shared with the AI so human and computer pawns freeze identically.
const { markPawnAwaitingPromotion } = require('../game/promotion');
// Viking longships: shared with the AI so both classify ship moves alike.
const ships = require('../battle/ships');
const shipRules = require('../battle/shipRules');
const worldShips = require('../world/worldShips');
const Sessions = require('../world/Sessions');

/**
 * Legacy credit-banking flow — kept so persisted worlds that still
 * carry `promotionCredits` can drain them via the old redeem path.
 * No new credits should be created on the live server.
 */
function bankPromotionCredit(world, playerId, pawn, { broadcaster, activityLog, io }) {
	const player = world.players?.[playerId];
	if (!player) throw new Error('Player not found while banking promotion');
	if (!Array.isArray(player.promotionCredits)) player.promotionCredits = [];

	// Idempotency: only one credit per pawn — if the chess_move
	// handler already banked it, the legacy promote_pawn socket
	// should be a no-op.
	const existing = player.promotionCredits.find(c => c && c.fromPieceId === pawn.id);
	if (existing) return existing;

	const originalX = pawn.position?.x ?? null;
	const originalZ = pawn.position?.z ?? null;
	const creditId = `credit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

	pieces.removePiece(world, pawn.id, {
		reason: 'promoted_to_credit',
		activityLog,
		silent: true,
	});

	const credit = {
		id: creditId,
		fromPieceId: pawn.id,
		originalX,
		originalZ,
		createdAt: Date.now(),
	};
	player.promotionCredits.push(credit);
	World.markDirty();

	if (activityLog && typeof activityLog.recordPawnPromotedToCredit === 'function') {
		try {
			activityLog.recordPawnPromotedToCredit({
				playerId,
				playerName: player.username || player.name || playerId,
				creditId,
				x: originalX,
				z: originalZ,
			});
		} catch (logErr) {
			console.warn('[Chess] promotion-credit log failed:', logErr.message);
		}
	}

	if (io && world?.id) {
		try {
			io.to(world.id).emit('promotion_credit_added', {
				playerId,
				creditId,
				originalX,
				originalZ,
				createdAt: credit.createdAt,
			});
		} catch (emitErr) {
			console.warn('[Chess] promotion_credit_added emit failed:', emitErr.message);
		}
	}

	try { broadcaster && broadcaster.broadcastGameUpdate(); }
	catch (broadcastErr) { console.warn('[Chess] broadcast failed:', broadcastErr.message); }
	if (broadcaster && typeof broadcaster.emitPromotionCredits === 'function') {
		try { broadcaster.emitPromotionCredits(playerId); }
		catch (emitErr) { console.warn('[Chess] credits emit failed:', emitErr.message); }
	}

	console.log(
		`Player ${playerId} banked promotion credit ${creditId} ` +
		`(pawn ${pawn.id} at ${originalX},${originalZ})`
	);
	return credit;
}

/**
 * Where should a redeemed captured piece land?
 *
 *   1. If the credit's original cell still belongs to the player AND
 *      has no chess piece on it → spawn there. This is the "natural"
 *      promotion location.
 *   2. Otherwise → nearest owned cell to the king (preferring empty
 *      ones). The user's rule: "If the cell the pawn got promoted on
 *      has gone then it goes on the one nearest to the king".
 *
 * Returns `null` if the player has no owned cells at all.
 */
function resolveRedeemSpawnCell(world, playerId, credit) {
	const { originalX, originalZ } = credit || {};
	const hasOriginal = Number.isFinite(originalX) && Number.isFinite(originalZ);
	if (hasOriginal
		&& territory.isOwnedTerritory(world, originalX, originalZ, playerId)
		&& !territory.cellHasChessPiece(world, originalX, originalZ)
	) {
		return { x: originalX, z: originalZ, fallback: false };
	}
	const fallback = territory.findNearestOwnedCell(world, playerId, {
		skip: (x, z) => territory.cellHasChessPiece(world, x, z),
	});
	if (!fallback) return null;
	return { ...fallback, fallback: true };
}

/**
 * "Hans has 15s to escape" for the attacker's check reply. The defender's
 * id is never shown: with no real name (none, "Guest", "Player_3fa2c1",
 * or the id itself) it reads "They have 15s to escape".
 */
function checkEscapeMessage(defender, defenderId, deadlineMs) {
	const seconds = Math.round(deadlineMs / 1000);
	const raw = typeof defender?.name === 'string' ? defender.name.trim() : '';
	const placeholder = !raw
		|| raw.toLowerCase() === 'guest'
		|| raw === String(defenderId)
		|| /^(Dev)?Player_[a-z0-9-]{4,}$/i.test(raw)
		|| /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(raw);
	return placeholder ? `They have ${seconds}s to escape` : `${raw} has ${seconds}s to escape`;
}

/**
 * Why this player can't act right now, or null. Mirrors the gates on
 * chess_move: eliminated players are out, and paused players are
 * protected, so letting them act would make pause an invulnerability
 * shield.
 */
function inactiveReason(player) {
	if (!player) return null;
	if (player.eliminated) return { reason: 'eliminated', error: 'Player is eliminated' };
	if (player.paused) return { reason: 'paused', error: 'You are paused — press Resume to play.' };
	return null;
}

function registerChessHandlers(socket, ctx) {
	const {
		playerId: boundPlayerId,
		io,
		gameManager,
		broadcaster,
		integrityService,
		kingCaptureService,
		kingDetonationService,
		checkService,
		spectatorRegistry,
		activityLog,
		persistence,
	} = ctx;
	// While in an active battle the socket acts as its SEAT id.
	const actingPlayerId = typeof ctx.resolveActingPlayerId === 'function'
		? ctx.resolveActingPlayerId
		: () => boundPlayerId;

	socket.on('chess_move', (data, callback) => {
		const playerId = actingPlayerId();
		try {
			const player = World.getPlayer(playerId);
			if (!player) {
				if (callback) callback({ success: false, error: 'Not registered' });
				return;
			}

			// Eliminated players are out — their king is gone for good.
			// Without this gate a player whose run ended (king detonated /
			// lives exhausted) could keep issuing moves if any stray piece
			// of theirs lingered, which is exactly the "it just said Game
			// Over and let me carry on" report.
			if (player.eliminated) {
				const msg = 'You have been eliminated — your king is gone.';
				socket.emit('chessFailed', { message: msg, reason: 'eliminated' });
				if (callback) callback({ success: false, error: msg, reason: 'eliminated' });
				return;
			}

			// Paused players are "away": their zone, cells and pieces are
			// frozen and immune to capture/decay (see `pauseService`). They
			// must not also be able to act — otherwise pausing would be a
			// free invulnerability shield while still attacking. The client
			// shows a clear PAUSED banner and the auto-pause watcher resumes
			// on the first input, so a returning idle player rarely hits this.
			if (player.paused) {
				const msg = 'You are paused — press Resume to play.';
				socket.emit('chessFailed', { message: msg, reason: 'paused' });
				if (callback) callback({ success: false, error: msg, reason: 'paused' });
				return;
			}

			const cooldown = getCooldownRemainingMs(
				player, 'lastChessMoveAt', PLAYER_SETTINGS.CHESS_MOVE_COOLDOWN_MS
			);
			if (cooldown > 0) {
				if (callback) callback({ success: false, error: 'rate_limited', retryAfterMs: cooldown });
				return;
			}

			const movePayload = (data && typeof data === 'object' && data.move && typeof data.move === 'object')
				? data.move : data;
			const pieceId = movePayload?.pieceId;
			const targetPosition = movePayload?.targetPosition || (
				(movePayload?.toX !== undefined && movePayload?.toZ !== undefined)
					? { x: movePayload.toX, z: movePayload.toZ }
					: null
			);

			if (!pieceId || !targetPosition || targetPosition.x === undefined || targetPosition.z === undefined) {
				socket.emit('chessFailed', { message: 'Invalid chess move data format' });
				if (callback) callback({ success: false, error: 'Invalid chess move data format' });
				return;
			}

			const world = World.getWorld();
			const pieceIndex = world.chessPieces.findIndex(p => p && p.id === pieceId);
			if (pieceIndex === -1) {
				// The piece is gone from chessPieces but the client UI may
				// still think it exists (last sync was stale). Re-broadcast
				// so the user's board updates immediately, and tell them
				// the piece is no longer available rather than the cryptic
				// 'not found'. Only this client is behind, so only it gets
				// the full state (a full broadcast cost everyone ~400KB).
				broadcaster.emitFullStateTo(socket);
				const msg = 'Piece no longer on the board (board was out of sync — refreshed)';
				socket.emit('chessFailed', { message: msg, reason: 'piece_gone', pieceId });
				logRejection(activityLog, world, player, null, targetPosition, 'piece_gone', msg);
				if (callback) callback({ success: false, error: msg, reason: 'piece_gone' });
				return;
			}

			const piece = world.chessPieces[pieceIndex];

			// Check-mode guards. While a check is pending (one per
			// defender — see king/pendingChecks.js):
			//   • the attacker piece is committed — they can't move
			//     it elsewhere to wriggle out of the threat;
			//   • the defender may only make moves that escape
			//     (validated below via `checkService.validateEscape`);
			//   • everyone ELSE can play normally.
			if (checkService) {
				if (checkForAttackerPiece(world, piece.id)) {
					const msg = 'Your piece is committed to the check — wait for the defender to act.';
					socket.emit('chessFailed', { message: msg, reason: 'attacker_locked' });
					logRejection(activityLog, world, player, piece, targetPosition, 'attacker_locked', msg);
					if (callback) callback({ success: false, error: msg, reason: 'attacker_locked' });
					return;
				}
				if (checkForDefender(world, playerId)) {
					const escape = checkService.validateEscape({
						world, piece, toX: targetPosition.x, toZ: targetPosition.z,
					});
					if (!escape.ok) {
						const msg = escape.message
							|| 'In check — your king is still threatened after that move. Try a different escape.';
						socket.emit('chessFailed', { message: msg, reason: 'check_not_escaped' });
						logRejection(activityLog, world, player, piece, targetPosition, 'check_not_escaped', msg);
						if (callback) callback({ success: false, error: msg, reason: 'check_not_escaped' });
						return;
					}
				}
			}
			if (piece.player !== playerId) {
				const msg = 'Not your chess piece';
				socket.emit('chessFailed', { message: msg });
				logRejection(activityLog, world, player, piece, targetPosition, 'not_your_piece', msg);
				if (callback) callback({ success: false, error: msg });
				return;
			}

			// Frozen pawns can't move — they're waiting for the player
			// to deploy a captured piece in their place.
			if (piece.awaitingPromotion) {
				const msg = 'Pawn is frozen — deploy a captured piece or skip to dismiss.';
				socket.emit('chessFailed', { message: msg, reason: 'awaiting_promotion', pieceId });
				logRejection(activityLog, world, player, piece, targetPosition, 'awaiting_promotion', msg);
				if (callback) callback({ success: false, error: msg, reason: 'awaiting_promotion' });
				return;
			}

			// Self-heal: if the piece's recorded position has no cell, we
			// know there's been a desync between `chessPieces` and the
			// board. Don't leave the user staring at a "Source cell not
			// found" error — auto-reanchor a king or quietly drop a
			// non-king piece (it would have decayed within the next 30s
			// anyway), refresh the client, and tell the user the piece
			// could not be moved.
			let sourceCell = gameManager.boardManager.getCell(world.board, piece.position.x, piece.position.z);
			if (!sourceCell || !Array.isArray(sourceCell) || sourceCell.length === 0) {
				console.warn(
					`[Chess] ${playerId}'s ${piece.type} (${piece.id}) at ` +
					`(${piece.position?.x}, ${piece.position?.z}) had no supporting cell. ` +
					`Self-healing before failing the move.`
				);
				integrityService.runIslandIntegrityPass({ emitAnimation: false });
				broadcaster.broadcastGameUpdate();
				broadcaster.emitFullStateTo(socket);
				const stillThere = world.chessPieces.find(p => p && p.id === pieceId);
				const msg = stillThere
					? 'Your piece had drifted off the board — its square has been restored. Please try again.'
					: 'That piece had already been lost when you clicked. The board has been refreshed.';
				socket.emit('chessFailed', { message: msg, reason: 'desync_repaired' });
				logRejection(activityLog, world, player, piece, targetPosition, 'desync_repaired', msg);
				if (callback) callback({ success: false, error: msg, reason: 'desync_repaired' });
				return;
			}

			if (!gameManager.chessManager.isValidChessMove(world, piece, targetPosition.x, targetPosition.z)) {
				// Distinguish "destination doesn't exist on the board"
				// (race against decay/line-clear that the client hasn't
				// caught up to yet) from a true geometry rejection. The
				// former should trigger a forced refresh client-side so
				// the user isn't stuck staring at a stale highlight.
				const destCell = gameManager.boardManager.getCell(
					world.board, targetPosition.x, targetPosition.z
				);
				const destExists = !!(destCell && Array.isArray(destCell) && destCell.length > 0);
				const detail = classifyMoveRejection(
					gameManager, world, piece, targetPosition, destExists
				);
				const reason = detail.reason;
				const msg = detail.message;
				socket.emit('chessFailed', {
					message: msg,
					reason,
					attempted: { x: targetPosition.x, z: targetPosition.z },
				});
				logRejection(activityLog, world, player, piece, targetPosition, reason, msg);
				// Stale-snapshot rescue: when the destination is gone we
				// proactively push the latest board so the user's next
				// click is against the real state, not the cached one.
				if (!destExists) {
					broadcaster.emitFullStateTo(socket);
				}
				if (callback) callback({ success: false, error: msg, reason });
				return;
			}

			// Make sure the source cell has a matching chess marker. If it
			// doesn't, the source cell is out of sync with `chessPieces` —
			// re-stamp the marker so the move can proceed normally.
			let chessPieceObj = sourceCell.find(
				item => item && item.type === 'chess' && String(item.pieceId) === String(pieceId)
			);
			if (!chessPieceObj) {
				// If a DIFFERENT player's chess marker is already on the
				// source cell, our piece record is bogus and re-stamping
				// would stack two markers (the pattern that produced the
				// "two pawns on one cell" bug). Force a refresh instead
				// of pretending to move a piece that isn't there.
				const foreignChess = sourceCell.find(item =>
					item && item.type === 'chess'
					&& String(item.player) !== String(playerId)
				);
				if (foreignChess) {
					console.warn(
						`[Chess] ${playerId}'s ${piece.type} (${piece.id}) claims ` +
						`source (${piece.position.x}, ${piece.position.z}) but cell holds ` +
						`${foreignChess.player}'s ${foreignChess.pieceType || '?'} — refusing.`
					);
					integrityService.runIslandIntegrityPass({ emitAnimation: false });
					broadcaster.broadcastGameUpdate();
					broadcaster.emitFullStateTo(socket);
					const msg = 'That piece is no longer on that square — board refreshed.';
					socket.emit('chessFailed', { message: msg, reason: 'desync_repaired' });
					logRejection(activityLog, world, player, piece, targetPosition, 'desync_repaired', msg);
					if (callback) callback({ success: false, error: msg, reason: 'desync_repaired' });
					return;
				}
				console.warn(
					`[Chess] Re-stamping missing source marker for ${piece.type} (${piece.id}) ` +
					`at (${piece.position.x}, ${piece.position.z}) before move.`
				);
				chessPieceObj = {
					type: 'chess',
					player: playerId,
					pieceId: piece.id,
					pieceType: String(piece.type || '').toLowerCase(),
					color: world.players?.[playerId]?.color,
				};
				// Strip any other markers for OUR own player on this cell
				// before pushing ours — they're stale duplicates from a
				// prior corruption event. The piece-side sweep in
				// `missingKingSweep` will retire the orphaned chessPiece
				// records on its next pass.
				const cleaned = sourceCell.filter(item =>
					!(item && item.type === 'chess'
						&& String(item.player) === String(playerId)
						&& String(item.pieceId) !== String(piece.id))
				);
				cleaned.push(chessPieceObj);
				gameManager.boardManager.setCell(
					world.board, piece.position.x, piece.position.z, cleaned
				);
				sourceCell.length = 0;
				for (const item of cleaned) sourceCell.push(item);
			}

			const originalPosition = { x: piece.position.x, z: piece.position.z };
			const targetCell = gameManager.boardManager.getCell(world.board, targetPosition.x, targetPosition.z);
			// Viking: classify embark / land / raid / seize / boarded against
			// the board as it is NOW — the move below flips the ship's owner.
			const shipPlan = ships.planChessMove(world, piece, targetPosition.x, targetPosition.z);

			// The captured piece's *last server-authoritative position* is
			// the capture cell. We snapshot the live record before removal
			// so the broadcast / capture animation event can show clients
			// the exact (x, z) where the capture happened — the user's
			// stale-mesh problem was that the client could only guess from
			// its own outdated cache, and the dissolve ended up at the
			// wrong place.
			let capturedPiece = null;
			let capturedPieceSnapshot = null;
			if (Array.isArray(targetCell) && targetCell.length > 0) {
				const captureObj = targetCell.find(
					item => item && item.type === 'chess' && item.player !== playerId
				);
				if (captureObj) {
					const target = world.chessPieces.find(
						p => p && String(p.id) === String(captureObj.pieceId)
					);
					// Deferred king-capture (the "Check" flow). The
					// attacker's move is held back — piece doesn't move,
					// king doesn't die — and the defender gets a
					// timed window to escape. Resolution is handled by
					// `checkService.expireCheck` (timeout: execute the
					// queued capture) or `checkService.cancelCheck`
					// (defender successfully moved out of danger).
					//
					// Anti-spam: the same attacker piece only gets to
					// defer a few times on each king. After
					// `MAX_CHECK_DEFERS_PER_PIECE` deferrals, `startCheck`
					// returns null and we fall through to the direct
					// capture path below.
					// A check window is already open on this very king.
					// Don't let a SECOND piece (or a third player) skip
					// the queue and instant-capture during the defender's
					// grace — the bypass that made the 20s window
					// effectively optional. The defender's escape already
					// has to evade EVERY threat (validateEscape checks all
					// opposing pieces), so the second attacker simply
					// waits for this window to resolve. (Chess-C2)
					// Answering a check of our own by taking a king (the
					// checking one, as in chess): that is the escape
					// `validateEscape` passed above, so it happens now. Made
					// into a check of its own, the piece stayed put and our
					// check ran out (2026-12-03 review).
					// Only the CHECKING piece: any other king taken by a
					// player in check is a check of its own as usual (an
					// open check let one take a neighbour's realm outright).
					const ownCheck = checkService ? checkForDefender(world, playerId) : null;
					const escapingCheck = !!(ownCheck && target
						&& String(target.id) === String(ownCheck.attackerPieceId));
					if (target && String(target.type || '').toUpperCase() === 'KING'
						&& checkService && !escapingCheck && checkForDefender(world, target.player)) {
						if (callback) {
							callback({
								success: false,
								error: 'king_in_check',
								message: 'That king is already in check — wait for the current attempt to resolve.',
							});
						}
						return;
					}

					if (target && String(target.type || '').toUpperCase() === 'KING'
						&& checkService && !escapingCheck) {
						const started = checkService.startCheck({
							world,
							attackerPiece: piece,
							kingPiece: target,
							queuedMove: {
								captorId: playerId,
								defeatedId: target.player,
								toX: targetPosition.x,
								toZ: targetPosition.z,
								attackerPieceId: piece.id,
							},
						});
						if (started) {
							// Starting a check IS the attacker's move for
							// this turn — stamp the cooldown so they can't
							// spam king attacks (H7). Without this the early
							// return skipped the `lastChessMoveAt` update at
							// the end of a normal move, letting a player fire
							// off back-to-back checks with no rate limit.
							player.lastChessMoveAt = Date.now();
							player.moveCount = (player.moveCount || 0) + 1;
							World.markDirty();
							if (callback) {
								callback({
									success: true,
									check: true,
									message: checkEscapeMessage(World.getPlayer(target.player), target.player, checkService.CHECK_DEADLINE_MS),
									updatedPiece: piece,
								});
							}
							return;
						}
						// Else: defer was denied (attacker has used up
						// their grace). Fall through to the direct king
						// capture path.
					}
					if (target) {
						capturedPiece = target;
						capturedPieceSnapshot = {
							id: target.id,
							type: target.type,
							player: target.player,
							position: {
								x: targetPosition.x,
								z: targetPosition.z,
							},
						};

						// Drop the captured piece into the captor's
						// "basket". Pawns are too common to be
						// strategically valuable here, and kings
						// trigger the standalone king-capture flow,
						// so we limit the basket to the four
						// promotable types. The basket is later
						// surfaced in the UI and offered as an
						// alternative on pawn promotion.
						const promotableTypes = new Set(['ROOK', 'KNIGHT', 'BISHOP', 'QUEEN']);
						const capturedType = String(target.type || '').toUpperCase();
						if (promotableTypes.has(capturedType)) {
							const captorRecord = world.players?.[playerId];
							if (captorRecord) {
								if (!Array.isArray(captorRecord.capturedBasket)) {
									captorRecord.capturedBasket = [];
								}
								captorRecord.capturedBasket.push({
									type: capturedType,
									originalOwner: capturedPieceSnapshot.player,
									originalOwnerName: world.players?.[capturedPieceSnapshot.player]?.name
										|| capturedPieceSnapshot.player,
									originalColor: world.players?.[capturedPieceSnapshot.player]?.color,
									capturedAt: Date.now(),
								});
							}
						}

						const captorPlayer = world.players?.[playerId];
						pieces.removePiece(world, target, {
							reason: pieces.REMOVAL_REASONS.CAPTURED,
							activityLog,
							capturedBy: {
								playerId,
								playerName: captorPlayer?.name || captorPlayer?.username || playerId,
								pieceType: String(piece.type || '').toLowerCase(),
								pieceId: piece.id,
							},
						});
						console.log(
							`[Chess] ${playerId} (${piece.type} ${piece.id}) captured ` +
							`${capturedPieceSnapshot.player}'s ${capturedPieceSnapshot.type} ` +
							`(${capturedPieceSnapshot.id}) at (${targetPosition.x}, ${targetPosition.z})`
						);
					}
				}
			}

			const remainingAtSource = sourceCell.filter(
				item => !(item && item.type === 'chess' && String(item.pieceId) === String(piece.id))
			);
			if (remainingAtSource.length > 0) {
				gameManager.boardManager.setCell(world.board, piece.position.x, piece.position.z, remainingAtSource);
			} else {
				gameManager.boardManager.setCell(world.board, piece.position.x, piece.position.z, null);
			}

			// Strip enemy chess markers from the destination (capture already
			// happened above), then transfer non-home content ownership to
			// the mover. Home markers stay with the original owner — they're
			// intrinsic to that player's home zone, per the bible.
			const playerColor = world.players?.[playerId]?.color;
			const targetCellContents = Array.isArray(targetCell)
				? cells.stripAllChessMarkers(targetCell)
				: [];
			// Note the previous owner of the destination's non-home,
			// non-chess content so we can log the territory grab — the
			// user has reported "cells disappeared from me" with no
			// activity trace, and this transfer is one of the silent
			// paths that strips a defender's island connectivity.
			const previousOwners = new Set();
			for (const item of targetCellContents) {
				if (item && item.type !== 'home' && item.player != null
					&& String(item.player) !== String(playerId)
					&& !cells.isPausedOwner(world.players, item.player)) {
					previousOwners.add(String(item.player));
				}
			}
			// World raiders visiting an away ruler's land take nothing,
			// not even the ground (worldShips: away rulers are safe).
			const keepGround = !!(shipPlan && shipPlan.world) && worldShips.keepsGroundOwner(
				world, piece, shipRules.landOwnerOf(targetCellContents), Sessions.isOnline,
			);
			if (keepGround) previousOwners.clear();
			else cells.transferOwnership(targetCellContents, playerId, playerColor, world.players);
			targetCellContents.push({ ...chessPieceObj, position: targetPosition, player: playerId });
			gameManager.boardManager.setCell(world.board, targetPosition.x, targetPosition.z, targetCellContents);

			if (activityLog && previousOwners.size > 0) {
				try {
					for (const prevOwnerId of previousOwners) {
						const prevOwner = world.players ? world.players[prevOwnerId] : null;
						activityLog.recordTerritoryCaptured({
							fromPlayerId: prevOwnerId,
							fromPlayerName: prevOwner?.username || prevOwner?.name || prevOwnerId,
							toPlayerId: playerId,
							toPlayerName: player.username || player.name || playerId,
							cellCount: 1,
							sampleCells: [{ x: targetPosition.x, z: targetPosition.z }],
							reason: 'chess_move',
						});
					}
				} catch (logError) {
					console.warn('[Chess] activity log failed (territory):', logError.message);
				}
			}

			// Capture the original (pre-move) coordinates BEFORE we
			// overwrite `piece.position` — the forward-distance
			// helper compares them to the new position. Without this
			// the freeze never trips because forwardDistance is the
			// only thing the promotion guard inspects.
			if (piece.type === 'PAWN') {
				gameManager.chessManager.updatePawnForwardDistance(
					piece,
					originalPosition.x, originalPosition.z,
					targetPosition.x, targetPosition.z,
				);
			}

			// Copy only the coordinates — the client's object could carry
			// arbitrary extra payload that would be persisted and broadcast.
			piece.position = { x: targetPosition.x, z: targetPosition.z };
			piece.hasMoved = true;
			piece.moveCount = (piece.moveCount || 0) + 1;
			moveAudit.chessMove(piece, originalPosition, piece.position, {
				note: shipPlan ? shipPlan.kind : null,
				loud: !!(shipPlan && shipPlan.world) || !!piece.raid,
			});
			// (no writing `piece` back by index: it is the list's own
			// object, and a capture has spliced the list since the index
			// was taken — taking a piece listed earlier overwrote the
			// NEXT piece with a copy of the mover: a vanished bishop, a
			// duplicate knight, a lost king. Found by a soak, 2026-12-03.)

			// A capture or territory transfer may strand the previous owner's
			// territory; let the integrity service decide whether anything
			// has decayed.
			integrityService.runIslandIntegrityPass({ emitAnimation: true });

			if (piece.type === 'KING' && !capturedPiece) {
				handleCastling(world, piece, originalPosition, targetPosition, gameManager, playerId);
			}

			// Validated fields only (see tetromino_placed): this is
			// broadcast in every game_update and persisted.
			world.lastAction = {
				type: 'chess_move',
				playerId,
				data: {
					pieceId: piece.id,
					from: { x: originalPosition.x, z: originalPosition.z },
					to: { x: piece.position.x, z: piece.position.z },
					captured: capturedPiece,
				},
			};
			player.lastChessMoveAt = Date.now();
			player.moveCount = (player.moveCount || 0) + 1;
			World.markDirty();

			if (callback) callback({ success: true, updatedPiece: piece, capturedPiece });

			if (activityLog) {
				try {
					activityLog.recordChessMove({
						playerId,
						playerName: player.username || player.name || playerId,
						pieceType: String(piece.type || '').toLowerCase(),
						from: originalPosition,
						to: targetPosition,
						captured: capturedPiece ? {
							playerId: capturedPiece.player,
							pieceType: String(capturedPiece.type || '').toLowerCase(),
						} : null,
					});
				} catch (logError) {
					console.warn('[Chess] activity log failed:', logError.message);
				}
			}

			broadcaster.broadcastGameUpdate();
			const shipMove = ships.afterPieceMoved(
				world, piece, originalPosition,
				{ x: targetPosition.x, z: targetPosition.z },
				capturedPieceSnapshot, shipPlan,
				{
					hasPathToKing: (x, z, pid) => gameManager.islandManager.hasPathToKing(world, x, z, pid),
					emitAll: (event, payload) => io.to(world.id).emit(event, payload),
				},
			);
			io.to(world.id).emit('chess_move', {
				playerId,
				movedPiece: piece,
				movedFrom: originalPosition,
				movedTo: { x: targetPosition.x, z: targetPosition.z },
				capturedPiece: capturedPieceSnapshot,
				// Only moves that touch a longship carry the field, so
				// standard payloads are unchanged.
				...(shipMove ? { ship: shipMove } : {}),
			});

			// Dedicated capture event so the client can play an
			// authoritative dissolve / flash at the precise server cell
			// without having to peer into its own stale chessPieces cache.
			// Previously the only signal was the broadcast `chess_move`
			// (toast only) and `chess_piece_captured` activity event
			// (no VFX), so the user saw their knight "vanish" with the
			// dissolve playing wherever the *server* later decayed
			// stranded cells — entirely the wrong place.
			if (capturedPieceSnapshot) {
				io.to(world.id).emit('chess_capture', {
					at: { x: targetPosition.x, z: targetPosition.z },
					capturedPiece: capturedPieceSnapshot,
					capturedBy: {
						playerId,
						pieceId: piece.id,
						pieceType: String(piece.type || '').toLowerCase(),
					},
					t: Date.now(),
				});

				// Tell the captor about their updated basket so the
				// UI can render the new total and (eventually) offer
				// the new piece for redeployment on promotion.
				if (typeof broadcaster.emitCapturedBasket === 'function') {
					try { broadcaster.emitCapturedBasket(playerId); }
					catch (basketErr) { console.warn('[Chess] basket emit failed:', basketErr.message); }
				}
			}

			if (capturedPiece && capturedPiece.type === 'KING') {
				// (a check answered by taking the king: over)
				if (checkService && checkForDefender(world, playerId)) {
					try { checkService.cancelCheck(world, 'escaped', playerId); }
					catch (e) { console.warn('[Check] cancel after escape failed:', e.message); }
				}
				handleKingCaptured({
					world, playerId, capturedPiece, callback,
					piece, kingCaptureService, broadcaster, spectatorRegistry,
				});
				return;
			}

			// Pawn promotion: when net forward progress crosses the
			// threshold, the pawn freezes in place and the cell
			// becomes home-like. The player can then optionally swap
			// the frozen pawn for a captured piece via
			// `deploy_promotion`. We use `forwardDistance` (net
			// forward progress) rather than `moveCount` so
			// capture-shuffling and lateral moves don't trigger a
			// fake promotion.
			if (piece.type === 'PAWN'
				&& !piece.awaitingPromotion
				&& (piece.forwardDistance || 0) >= GAME_RULES.PAWN_PROMOTION_DISTANCE
			) {
				try {
					markPawnAwaitingPromotion(world, playerId, piece, {
						broadcaster, activityLog, io,
					});
				} catch (markErr) {
					console.warn('[Chess] freeze-for-promotion failed:', markErr.message);
				}
			}

			// Defender successfully made an escape move — drop the
			// pending check so the attacker's queued capture is voided.
			// `validateEscape` already confirmed the king is no longer
			// threatened.
			if (checkService && checkForDefender(world, playerId)) {
				try { checkService.cancelCheck(world, 'escaped', playerId); }
				catch (e) { console.warn('[Check] cancel after escape failed:', e.message); }
			}

			spectatorRegistry.broadcastUpdate(playerId, world);
		} catch (error) {
			console.error('Error processing chess move:', error);
			socket.emit('chessFailed', { message: error.message || 'Server error processing chess move' });
			if (callback) callback({ success: false, error: `Server error: ${error.message}` });
		}
	});

	// promote_pawn is now a *banking* operation only. When a pawn
	// completes the promotion walk (forwardDistance >= PAWN_PROMOTION_DISTANCE)
	// the chess_move handler auto-banks a credit; this handler exists
	// for legacy clients (or manual triggers) that send the request
	// explicitly. The pawn is removed and a credit is added to
	// `player.promotionCredits` at the pawn's current cell. Players
	// later spend credits via `redeem_promotion`.
	socket.on('promote_pawn', (data, callback) => {
		const playerId = actingPlayerId();
		try {
			const world = World.getWorld();
			const blocked = inactiveReason(World.getPlayer(playerId));
			if (blocked) {
				if (callback) callback({ success: false, ...blocked });
				return;
			}
			const { pieceId } = data || {};
			const piece = (world.chessPieces || []).find(
				p => p && p.id === pieceId && p.player === playerId && p.type === 'PAWN'
			);
			if (!piece) {
				if (callback) callback({ success: false, error: 'Pawn not found' });
				return;
			}
			const distance = piece.forwardDistance || 0;
			if (distance < GAME_RULES.PAWN_PROMOTION_DISTANCE) {
				if (callback) callback({
					success: false,
					error: `Pawn has not advanced far enough (need ${GAME_RULES.PAWN_PROMOTION_DISTANCE}, has ${distance})`,
				});
				return;
			}
			const credit = bankPromotionCredit(world, playerId, piece, {
				broadcaster, activityLog, io,
			});
			if (callback) callback({ success: true, creditId: credit.id });
		} catch (error) {
			console.error('Error banking promotion credit:', error);
			if (callback) callback({ success: false, error: error.message });
		}
	});

	// redeem_promotion: spend one banked credit + one matching basket
	// entry to deploy that captured piece on the board. The deploy
	// cell is the credit's `originalX/Z` if it still belongs to the
	// player and has no chess piece on it; otherwise it's the nearest
	// owned cell to the player's king (the user's "if the cell got
	// cleared, fall back to nearest-to-king" rule).
	socket.on('redeem_promotion', (data, callback) => {
		const playerId = actingPlayerId();
		try {
			const world = World.getWorld();
			const player = World.getPlayer(playerId);
			if (!player) {
				if (callback) callback({ success: false, error: 'Not registered' });
				return;
			}
			const blocked = inactiveReason(player);
			if (blocked) {
				if (callback) callback({ success: false, ...blocked });
				return;
			}

			const validTypes = ['QUEEN', 'ROOK', 'BISHOP', 'KNIGHT'];
			const requestedType = String((data && data.capturedType) || '').toUpperCase();
			if (!validTypes.includes(requestedType)) {
				if (callback) callback({ success: false, error: 'Invalid captured type for redeem' });
				return;
			}

			const credits = Array.isArray(player.promotionCredits) ? player.promotionCredits : null;
			if (!credits || credits.length === 0) {
				if (callback) callback({ success: false, error: 'No promotion credits to redeem' });
				return;
			}
			// If the client supplied a specific creditId honour it;
			// otherwise consume the oldest (FIFO so credits don't
			// stack indefinitely without UX feedback).
			const creditId = data && data.creditId;
			const creditIdx = creditId
				? credits.findIndex(c => c && c.id === creditId)
				: 0;
			if (creditIdx < 0) {
				if (callback) callback({ success: false, error: 'Promotion credit not found' });
				return;
			}
			const credit = credits[creditIdx];

			const basket = Array.isArray(player.capturedBasket) ? player.capturedBasket : null;
			const basketIdx = basket
				? basket.findIndex(item => String(item?.type || '').toUpperCase() === requestedType)
				: -1;
			if (basketIdx < 0) {
				if (callback) callback({
					success: false,
					error: `No captured ${requestedType} in basket`,
				});
				return;
			}

			const spawnCell = resolveRedeemSpawnCell(world, playerId, credit);
			if (!spawnCell) {
				if (callback) callback({
					success: false,
					error: 'No owned cell available to deploy the piece',
				});
				return;
			}

			const piece = pieces.addPiece(world, {
				type: requestedType,
				player: playerId,
				x: spawnCell.x,
				z: spawnCell.z,
				orientation: world.homeZones?.[playerId]?.orientation || 0,
				reason: 'promotion_redeem',
				activityLog,
			});
			if (!piece) {
				if (callback) callback({ success: false, error: 'Failed to spawn piece' });
				return;
			}

			basket.splice(basketIdx, 1);
			credits.splice(creditIdx, 1);
			World.markDirty();

			if (activityLog && typeof activityLog.recordPromotionRedeemed === 'function') {
				try {
					activityLog.recordPromotionRedeemed({
						playerId,
						playerName: player.username || player.name || playerId,
						creditId: credit.id,
						capturedType: requestedType.toLowerCase(),
						pieceId: piece.id,
						x: spawnCell.x,
						z: spawnCell.z,
						originalX: credit.originalX,
						originalZ: credit.originalZ,
						fallback: spawnCell.fallback,
					});
				} catch (logErr) {
					console.warn('[Chess] redeem log failed:', logErr.message);
				}
			}

			try {
				io.to(world.id).emit('promotion_credit_redeemed', {
					playerId,
					creditId: credit.id,
					pieceId: piece.id,
					pieceType: requestedType,
					x: spawnCell.x,
					z: spawnCell.z,
					originalX: credit.originalX,
					originalZ: credit.originalZ,
					fallback: spawnCell.fallback,
				});
			} catch (emitErr) {
				console.warn('[Chess] promotion_credit_redeemed emit failed:', emitErr.message);
			}

			broadcaster.broadcastGameUpdate();
			if (typeof broadcaster.emitCapturedBasket === 'function') {
				try { broadcaster.emitCapturedBasket(playerId); }
				catch (basketErr) { console.warn('[Chess] basket emit failed:', basketErr.message); }
			}
			if (typeof broadcaster.emitPromotionCredits === 'function') {
				try { broadcaster.emitPromotionCredits(playerId); }
				catch (emitErr) { console.warn('[Chess] credits emit failed:', emitErr.message); }
			}

			console.log(
				`Player ${playerId} redeemed promotion credit ${credit.id} → ${requestedType} at ` +
				`(${spawnCell.x}, ${spawnCell.z})${spawnCell.fallback ? ' (fallback near king)' : ''}`
			);

			if (callback) callback({
				success: true,
				pieceId: piece.id,
				pieceType: requestedType,
				position: { x: spawnCell.x, z: spawnCell.z },
				fallback: spawnCell.fallback,
			});
		} catch (error) {
			console.error('Error processing redeem_promotion:', error);
			if (callback) callback({ success: false, error: error.message });
		}
	});

	// deploy_promotion: spend a captured-piece basket entry to replace
	// a frozen pawn (awaitingPromotion) with the chosen piece type
	// in-place. The frozen pawn must still be on the board; deploying
	// keeps the same cell (which is locked as home-like while frozen).
	// launch_promotion_ship {pawnId}: World longships — a frozen pawn
	// that finished its march beside open water may become a longship
	// instead of a captured piece. The pawn goes; its square stays (it is
	// home-like ground); the ship is moored on the touching water. No
	// basket entry is spent. Capped by worldShips.WORLD_SHIP.MAX_PER_PLAYER.
	socket.on('launch_promotion_ship', (data, callback) => {
		const playerId = actingPlayerId();
		const reply = typeof callback === 'function' ? callback : () => {};
		try {
			const world = World.getWorld();
			const player = World.getPlayer(playerId);
			if (!player) return reply({ success: false, error: 'Not registered' });
			const blocked = inactiveReason(player);
			if (blocked) return reply({ success: false, ...blocked });
			if (!worldShips.appliesTo(world, playerId)) {
				return reply({ success: false, reason: 'not_viking', error: 'There are no longships here.' });
			}
			const pawnId = data && data.pawnId;
			const pawn = (world.chessPieces || []).find(p =>
				p && String(p.id) === String(pawnId)
				&& String(p.player) === String(playerId)
				&& p.type === 'PAWN'
				&& p.awaitingPromotion === true,
			);
			if (!pawn || !pawn.position) return reply({ success: false, error: 'Frozen pawn not found' });

			const launched = worldShips.launchShipNear(world, playerId, pawn.position, { radius: 1 });
			if (!launched || launched.refused) {
				const why = launched && launched.refused;
				const error = why === 'fleet_full'
					? `You already have ${worldShips.WORLD_SHIP.MAX_PER_PLAYER} longships.`
					: why === 'no_water'
						? 'A longship needs open water right beside the pawn.'
						: 'No longship can be launched here.';
				return reply({ success: false, reason: why || 'refused', error });
			}
			const at = { x: pawn.position.x, z: pawn.position.z };
			pieces.removePiece(world, pawn.id, { reason: 'promoted_to_ship', activityLog, silent: true });
			World.markDirty();
			if (persistence && typeof persistence.markDirty === 'function') persistence.markDirty();
			broadcaster.broadcastGameUpdate();
			io.to(world.id).emit('ship_launched', {
				playerId,
				pawnId: String(pawn.id),
				from: at,
				shipId: launched.shipId,
				x: launched.x,
				z: launched.z,
				world: true,
			});
			return reply({ success: true, shipId: launched.shipId, x: launched.x, z: launched.z });
		} catch (error) {
			console.error('Error processing launch_promotion_ship:', error);
			return reply({ success: false, error: 'Server error' });
		}
	});

	socket.on('deploy_promotion', (data, callback) => {
		const playerId = actingPlayerId();
		try {
			const world = World.getWorld();
			const player = World.getPlayer(playerId);
			if (!player) {
				if (callback) callback({ success: false, error: 'Not registered' });
				return;
			}
			const blocked = inactiveReason(player);
			if (blocked) {
				if (callback) callback({ success: false, ...blocked });
				return;
			}

			const pawnId = data && data.pawnId;
			const requestedType = String((data && data.capturedType) || '').toUpperCase();
			const validTypes = ['QUEEN', 'ROOK', 'BISHOP', 'KNIGHT'];
			if (!validTypes.includes(requestedType)) {
				if (callback) callback({ success: false, error: 'Invalid captured type' });
				return;
			}

			const pawn = (world.chessPieces || []).find(p =>
				p && String(p.id) === String(pawnId)
				&& String(p.player) === String(playerId)
				&& p.type === 'PAWN'
				&& p.awaitingPromotion === true,
			);
			if (!pawn) {
				if (callback) callback({ success: false, error: 'Frozen pawn not found' });
				return;
			}

			const basket = Array.isArray(player.capturedBasket) ? player.capturedBasket : null;
			const basketIdx = basket
				? basket.findIndex(item => String(item?.type || '').toUpperCase() === requestedType)
				: -1;
			if (basketIdx < 0) {
				if (callback) callback({
					success: false,
					error: `No captured ${requestedType} in basket`,
				});
				return;
			}

			const targetX = pawn.position?.x;
			const targetZ = pawn.position?.z;
			const orientation = Number.isFinite(pawn.orientation) ? pawn.orientation : 0;

			// Validate the spawn coordinates BEFORE we touch the pawn —
			// `addPiece` returns null on non-finite x/z, and we must not
			// remove the frozen pawn if we can't place its replacement.
			if (!Number.isFinite(targetX) || !Number.isFinite(targetZ)) {
				if (callback) callback({ success: false, error: 'Frozen pawn has no valid cell' });
				return;
			}

			// Remove the frozen pawn first; this strips its chess marker
			// from the cell, leaving the supporting terrain intact (which
			// `addPiece` will re-anchor with the new chess marker).
			// (`addPiece` drops same-cell same-owner records, so we can't
			// safely add the replacement before removing the pawn.)
			pieces.removePiece(world, pawn.id, {
				reason: 'promoted_to_credit',
				activityLog,
				silent: true,
			});

			const piece = pieces.addPiece(world, {
				type: requestedType,
				player: playerId,
				x: targetX,
				z: targetZ,
				orientation,
				reason: 'promotion_deploy',
				activityLog,
			});
			if (!piece) {
				// Transactional rollback: re-anchor the frozen pawn we
				// just removed so a failed spawn never costs the player
				// their promotion (and the basket entry is untouched
				// because we splice it only after a confirmed spawn).
				try {
					if (!world.chessPieces.some(p => p && String(p.id) === String(pawn.id))) {
						world.chessPieces.push(pawn);
					}
					const key = `${targetX},${targetZ}`;
					const existing = Array.isArray(world.board.cells[key])
						? world.board.cells[key].slice() : [];
					const withoutChess = existing.filter(item => !item || item.type !== 'chess');
					withoutChess.push({
						type: 'chess',
						pieceType: 'pawn',
						player: playerId,
						color: pawn.color,
						pieceId: pawn.id,
						orientation,
					});
					world.board.cells[key] = withoutChess;
				} catch (rollbackErr) {
					console.error('[Chess] deploy_promotion rollback failed:', rollbackErr.message);
				}
				if (callback) callback({ success: false, error: 'Failed to spawn piece' });
				return;
			}

			basket.splice(basketIdx, 1);
			World.markDirty();

			if (activityLog && typeof activityLog.recordPromotionRedeemed === 'function') {
				try {
					activityLog.recordPromotionRedeemed({
						playerId,
						playerName: player.username || player.name || playerId,
						capturedType: requestedType.toLowerCase(),
						pieceId: piece.id,
						x: targetX,
						z: targetZ,
					});
				} catch (logErr) {
					console.warn('[Chess] deploy log failed:', logErr.message);
				}
			}

			try {
				io.to(world.id).emit('pawn_promotion_deployed', {
					playerId,
					pawnId: pawn.id,
					pieceId: piece.id,
					pieceType: requestedType,
					x: targetX,
					z: targetZ,
				});
			} catch (emitErr) {
				console.warn('[Chess] pawn_promotion_deployed emit failed:', emitErr.message);
			}

			broadcaster.broadcastGameUpdate();
			if (typeof broadcaster.emitCapturedBasket === 'function') {
				try { broadcaster.emitCapturedBasket(playerId); }
				catch (basketErr) { console.warn('[Chess] basket emit failed:', basketErr.message); }
			}

			console.log(
				`Player ${playerId} deployed ${requestedType} at (${targetX}, ${targetZ}) ` +
				`replacing frozen pawn ${pawn.id}.`
			);

			if (callback) callback({
				success: true,
				pieceId: piece.id,
				pieceType: requestedType,
				position: { x: targetX, z: targetZ },
			});
		} catch (error) {
			console.error('Error processing deploy_promotion:', error);
			if (callback) callback({ success: false, error: error.message });
		}
	});

	socket.on('skip_chess_move', (data, callback) => {
		const playerId = actingPlayerId();
		try {
			const player = World.getPlayer(playerId);
			if (!player) {
				if (callback) callback({ success: false, error: 'Not registered' });
				return;
			}

			const world = World.getWorld();

			// You can't duck a check by skipping to tetris. While a
			// check window is open against this player their only legal
			// action is a king-saving chess move (or eating the
			// deadline). The client already pauses the fall on
			// `pendingCheck`; this enforces it server-side too so a
			// modified/old client can't bypass it. (Chess-H3)
			if (checkService && checkService.isPlayerInCheck(world, playerId)) {
				if (callback) {
					callback({
						success: false,
						error: 'in_check',
						message: 'Your king is in check — move it to safety or take the attacker first.',
					});
				}
				return;
			}

			// Hand over the dealt piece to play now (the next one if the
			// current was placed) so the player can keep building.
			gameManager.tetrominoManager.freshPiece(world, playerId);
			const next = gameManager.tetrominoManager.currentTetromino(world, playerId);
			const pieces = gameManager.tetrominoManager.piecesView(world, playerId);
			if (!world.currentTurns) world.currentTurns = {};
			world.currentTurns[playerId] = {
				playerId,
				phase: 'tetris',
				startTime: Date.now(),
				minTime: 10000,
				activeTetromino: next,
			};

			// Mark the player as having performed an action so cooldowns + skip
			// detection are honest. Treat a skip as a move for decay
			// purposes too — the player is actively interacting.
			player.lastChessMoveAt = Date.now();
			player.moveCount = (player.moveCount || 0) + 1;
			World.markDirty();

			socket.emit('new_tetromino', {
				tetromino: next,
				pieces,
				message: 'Chess move skipped',
			});
			socket.emit('chess_move_skipped', { playerId });

			if (callback) callback({ success: true, tetromino: next, pieces });
			broadcaster.broadcastGameUpdate();
		} catch (error) {
			console.error('Error skipping chess move:', error);
			if (callback) callback({ success: false, error: error.message });
		}
	});

	socket.on('detonate_pawn', (data, callback) => {
		const playerId = actingPlayerId();
		try {
			const world = World.getWorld();
			const blocked = inactiveReason(World.getPlayer(playerId));
			if (blocked) {
				if (callback) callback({ success: false, ...blocked });
				return;
			}
			const { pieceId } = data || {};

			const piece = (world.chessPieces || []).find(p =>
				p && String(p.id) === String(pieceId) && String(p.player) === String(playerId)
			);
			const pieceType = String(piece?.type || '').toUpperCase();

			if (pieceType === 'KING') {
				// Voluntary king self-destruct: only allowed when it's the
				// player's *last* piece. Delegate the full lemming-style
				// teardown to the dedicated service so the visual matches
				// the AI-driven path.
				const ownPieces = (world.chessPieces || []).filter(
					p => p && String(p.player) === String(playerId)
				);
				if (ownPieces.length > 1) {
					const err = 'King can only be detonated when it is your last piece';
					if (callback) callback({ success: false, error: err });
					return;
				}

				const player = World.getPlayer(playerId);
				if (player) player.eliminated = true;

				const result = kingDetonationService.detonateKing({
					playerId,
					kingPieceId: pieceId,
					reason: 'voluntary_self_destruct',
				});
				if (callback) callback(result);
				return;
			}

			const result = gameManager.chessManager.detonatePawn(world, playerId, pieceId);

			if (result.success) {
				integrityService.runIslandIntegrityPass({ emitAnimation: true });
				console.log(`Player ${playerId} detonated ${result.pieceType || 'PAWN'} ${pieceId}`);

				socket.to(world.id).emit('pawn_detonation', {
					playerId,
					pieceId,
					pieceType: result.pieceType || 'PAWN',
					detonatedAt: result.detonatedAt,
					endedGame: false,
				});

				if (activityLog) {
					try {
						const player = World.getPlayer(playerId);
						activityLog.recordPieceDetonated({
							playerId,
							playerName: player?.username || player?.name || playerId,
							pieceType: String(result.pieceType || 'pawn').toLowerCase(),
							pieceId,
							x: result.detonatedAt?.x,
							z: result.detonatedAt?.z,
							reason: 'self_detonation',
						});
					} catch (logError) {
						console.warn('[Chess] activity log failed (detonate):', logError.message);
					}
				}

				World.markDirty();
				broadcaster.broadcastGameUpdate();
			}

			if (callback) callback(result);
		} catch (error) {
			console.error('Error detonating piece:', error);
			if (callback) callback({ success: false, error: error.message });
		}
	});
}

function handleCastling(world, piece, originalPosition, targetPosition, gameManager, playerId) {
	const dx = targetPosition.x - originalPosition.x;
	const dz = targetPosition.z - originalPosition.z;
	const isCastle = (Math.abs(dx) === 2 && dz === 0) || (dx === 0 && Math.abs(dz) === 2);
	if (!isCastle) return;

	// Re-validate from the original position so we can detect which rook to move.
	const savedPos = { x: piece.position.x, z: piece.position.z };
	piece.position = { ...originalPosition };
	piece.hasMoved = false;
	const castleResult = gameManager.chessManager._validateCastle(world, piece, targetPosition.x, targetPosition.z);
	piece.position = savedPos;
	piece.hasMoved = true;

	if (!castleResult.valid || !castleResult.rookId) return;

	const rook = world.chessPieces.find(p => p && p.id === castleResult.rookId);
	if (!rook) return;

	const rookOldKey = `${castleResult.rookFromX},${castleResult.rookFromZ}`;
	const rookOldCell = world.board.cells[rookOldKey];
	if (Array.isArray(rookOldCell)) {
		const remaining = rookOldCell.filter(item => !(item && item.type === 'chess' && item.pieceId === rook.id));
		if (remaining.length > 0) world.board.cells[rookOldKey] = remaining;
		else delete world.board.cells[rookOldKey];
	}

	rook.position = { x: castleResult.rookToX, z: castleResult.rookToZ };
	rook.hasMoved = true;

	const rookNewCell = gameManager.boardManager.getCell(world.board, castleResult.rookToX, castleResult.rookToZ) || [];
	rookNewCell.push({
		type: 'chess',
		pieceId: rook.id,
		pieceType: 'rook',
		player: playerId,
		color: rook.color,
	});
	gameManager.boardManager.setCell(world.board, castleResult.rookToX, castleResult.rookToZ, rookNewCell);
	console.log(`Castling: rook ${rook.id} moved to (${castleResult.rookToX}, ${castleResult.rookToZ})`);
}

function handleKingCaptured({
	world, playerId, capturedPiece, callback, piece,
	kingCaptureService, broadcaster, spectatorRegistry,
}) {
	const defeatedId = capturedPiece.player;

	// Shared with the AI path: detects a near-simultaneous reverse
	// capture (→ King's Duel), records the capture in the window, and
	// otherwise executes it. Behaviour for the human is unchanged — the
	// logic simply lives in one place now (see kingCaptureService).
	const result = kingCaptureService.resolveKingCapture({ captorId: playerId, defeatedId });

	if (result && result.duel) {
		if (callback) {
			callback({
				success: true,
				updatedPiece: piece,
				capturedPiece,
				duelStarted: true,
				duelId: result.duelId,
			});
		}
	}

	broadcaster.broadcastGameUpdate();
	spectatorRegistry.broadcastUpdate(playerId, world);
}

/**
 * Build a more useful rejection reason than the original binary
 * "invalid_geometry vs destination_missing". The user reported that
 * "Invalid chess move" gave no clue what was wrong, so we now break
 * the failure into more specific cases:
 *
 *   - destination_missing  — cell at (x,z) doesn't exist
 *   - same_square         — pieceId targeted its own square
 *   - friendly_blocker    — destination contains the player's own piece
 *   - path_blocked        — geometry OK, but a piece sits on the path
 *   - path_off_board      — geometry OK, but the slide crosses a void
 *   - bad_geometry        — destination is not reachable for this piece
 *
 * These are stable identifiers a UI can render. The human-readable
 * `message` is for the toast / activity-log copy.
 */
function classifyMoveRejection(gameManager, world, piece, targetPosition, destExists) {
	if (!destExists) {
		return {
			reason: 'destination_missing',
			message: 'That square has gone — the board has been refreshed.',
		};
	}
	const { x: toX, z: toZ } = targetPosition;
	const fromX = piece.position?.x;
	const fromZ = piece.position?.z;

	if (fromX === toX && fromZ === toZ) {
		return { reason: 'same_square', message: 'Cannot move to the same square.' };
	}

	const targetCell = gameManager.boardManager.getCell(world.board, toX, toZ);
	if (Array.isArray(targetCell)) {
		const friendly = targetCell.find(
			it => it && it.type === 'chess' && String(it.player) === String(piece.player)
		);
		if (friendly) {
			return {
				reason: 'friendly_blocker',
				message: `That square is occupied by your own ${(friendly.pieceType || 'piece')}.`,
			};
		}
	}

	// A fair chance to answer (world/captureShield.js).
	if (Array.isArray(targetCell)) {
		const enemy = targetCell.find(
			it => it && it.type === 'chess' && String(it.player) !== String(piece.player)
		);
		const shield = enemy && captureShield.shieldVeto(world, piece.player, enemy.player);
		if (shield) {
			const secs = Math.max(1, Math.ceil(shield.waitMs / 1000));
			return {
				reason: shield.reason,
				message: shield.reason === 'sheltered'
					? `That kingdom has only just arrived: it is sheltered for ${secs}s more.`
					: `Give them a chance to answer: you can take another of their pieces once they have moved, or in ${secs}s.`,
			};
		}
	}

	const shipRejection = classifyShipRejection(gameManager, world, piece, targetPosition, targetCell);
	if (shipRejection) return shipRejection;

	const pieceType = String(piece.type || '').toUpperCase();
	const dx = toX - fromX;
	const dz = toZ - fromZ;
	const absX = Math.abs(dx);
	const absZ = Math.abs(dz);

	const isSlider = pieceType === 'ROOK' || pieceType === 'BISHOP' || pieceType === 'QUEEN';

	if (isSlider) {
		const onRay = (pieceType === 'ROOK' && (dx === 0 || dz === 0))
			|| (pieceType === 'BISHOP' && absX === absZ && absX > 0)
			|| (pieceType === 'QUEEN' && (dx === 0 || dz === 0 || absX === absZ));
		if (onRay) {
			const stepX = Math.sign(dx);
			const stepZ = Math.sign(dz);
			let x = fromX + stepX;
			let z = fromZ + stepZ;
			while (x !== toX || z !== toZ) {
				const cell = gameManager.boardManager.getCell(world.board, x, z);
				const hasCell = !!(cell && Array.isArray(cell) && cell.length > 0);
				if (!hasCell) {
					return {
						reason: 'path_off_board',
						message: `Path passes through empty space at (${x}, ${z}).`,
					};
				}
				const blocker = cell.find(it => it && it.type === 'chess');
				if (blocker) {
					return {
						reason: 'path_blocked',
						message: `Path is blocked by a ${blocker.pieceType || 'piece'} at (${x}, ${z}).`,
					};
				}
				x += stepX;
				z += stepZ;
			}
		}
	}

	return {
		reason: 'bad_geometry',
		message: `That square isn't reachable by your ${pieceType.toLowerCase()}.`,
	};
}

/**
 * Viking battles: name the longship rule a refused move broke (boarding,
 * rowing, mooring, attacking a king from aboard, ship to ship, sliding
 * over a ship), or null so the generic reasons apply.
 */
function classifyShipRejection(gameManager, world, piece, targetPosition, targetCell) {
	const inWorld = worldShips.appliesTo(world, piece.player);
	if (!inWorld && !ships.vikingBattleOf(world, piece.player)) return null;
	const getCell = (x, z) => gameManager.boardManager.getCell(world.board, x, z);
	const from = { x: piece.position.x, z: piece.position.z };
	const to = { x: targetPosition.x, z: targetPosition.z };
	const marker = Array.isArray(targetCell)
		? targetCell.find(it => it && it.type === 'chess') : null;
	const veto = shipRules.chessMoveVeto({ getCell, now: Date.now() }, piece, from, to, marker || null)
		|| (inWorld ? worldShips.awayRulerVeto(world, piece, to.x, to.z, Sessions.isOnline) : null);
	if (veto) return veto;
	const type = String(piece.type || '').toUpperCase();
	if (type === 'KNIGHT') return null;
	const dx = to.x - from.x;
	const dz = to.z - from.z;
	if (!(dx === 0 || dz === 0 || Math.abs(dx) === Math.abs(dz))) return null;
	const sx = Math.sign(dx);
	const sz = Math.sign(dz);
	for (let x = from.x + sx, z = from.z + sz; x !== to.x || z !== to.z; x += sx, z += sz) {
		if (shipRules.pathBlockedByShip(getCell, x, z)) {
			return { reason: 'path_blocked_by_ship', message: shipRules.SHIP_REJECTIONS.path_blocked_by_ship };
		}
	}
	return null;
}

// Per-player throttle on rejected-chess-move log entries. Without
// this an over-eager bot (or a human spam-clicking) could fill the
// rolling 200-event activity log with their own bad attempts in a
// few seconds, drowning out everything interesting for spectators
// and fly-through tools.
const REJECTION_LOG_COOLDOWN_MS = 1500;
const _rejectionLogLastAt = new Map();

function logRejection(activityLog, world, player, piece, targetPosition, reason, message) {
	if (!activityLog || typeof activityLog.recordChessMoveRejected !== 'function') return;
	const playerId = player?.id || (piece && piece.player) || null;
	if (playerId) {
		const last = _rejectionLogLastAt.get(playerId) || 0;
		const now = Date.now();
		if (now - last < REJECTION_LOG_COOLDOWN_MS) return;
		_rejectionLogLastAt.set(playerId, now);
	}
	try {
		const playerName = player?.username || player?.name || playerId;
		activityLog.recordChessMoveRejected({
			playerId,
			playerName,
			pieceType: piece ? String(piece.type || '').toLowerCase() : null,
			from: piece && piece.position
				? { x: piece.position.x, z: piece.position.z }
				: null,
			to: targetPosition
				? { x: targetPosition.x, z: targetPosition.z }
				: null,
			reason,
			message,
		});
	} catch (logError) {
		console.warn('[Chess] activity log failed (reject):', logError.message);
	}
}

module.exports = { registerChessHandlers, checkEscapeMessage };
