/**
 * Client-side tetromino networking — sending placements to the server,
 * subscribing to placement-related socket events, and translating
 * server reasons into the right animation.
 *
 * The server is authoritative; this module only renders a hopeful
 * "local placement" effect when client-side validation thinks the move
 * will succeed.  Disagreement between client + server triggers a
 * silent correction.
 */

import NetworkManager from '../utils/networkManager.js';
import gameStateSingleton from '../utils/gameState.js';
import { showToastMessage } from '../showToastMessage.js';
import { highlightClearedLines, showPlacementEffect, pulseHomeSquares } from './animations.js';
import { noteOwnPlacement } from './lineHint.js';
import { vikingActive } from '../edition.js';
import { validatePlacementLocally } from './validation.js';
import { cleanupCurrentTetromino, cleanupGhostPiece } from './rendering.js';
import { armSkipDropTimer } from '../skipChessButton.js';
import { markKingdomProgress } from '../auth/saveReminder.js';
import { applyServerPieces } from './dealer.js';
import { CONNECTION_LOST_TEXT } from '../utils/reconnectRecovery.js';

let _onPlacementFailure = null;

export function setPlacementFailureHandler(fn) {
	_onPlacementFailure = typeof fn === 'function' ? fn : null;
}

function showLocalPlacementEffect(tetrominoData, gameState) {
	const posX = tetrominoData.position.x;
	const posZ = tetrominoData.position.z;
	showPlacementEffect(posX, posZ, gameState);
	if (typeof window.updateBoardVisuals === 'function') window.updateBoardVisuals();
}

async function ensureConnectedAndSend(serverData) {
	if (!NetworkManager.isConnected()) {
		console.log('Not connected to server. Attempting to reconnect...');
		// (the same words as the disconnect notice, so the two show as one)
		if (typeof showToastMessage === 'function') {
			showToastMessage(CONNECTION_LOST_TEXT);
		}
		const connected = await NetworkManager.ensureConnected(null, 5);
		if (!connected) {
			console.error('Failed to reconnect after multiple attempts');
			return {
				success: false,
				reason: 'network_error',
				transport: true,
				message: 'Unable to connect to server after multiple attempts. Please refresh the page.',
			};
		}

		if (!NetworkManager.getGameId()) {
			console.log('No gameId after reconnection, attempting to join a game');
			try {
				const gameData = await NetworkManager.joinGame();
				console.log('Rejoined game:', gameData);
				if (gameData && gameData.gameId && typeof NetworkManager.updateGameId === 'function') {
					NetworkManager.updateGameId(gameData.gameId);
					serverData.gameId = gameData.gameId;
				}
			} catch (error) {
				console.error('Failed to rejoin game after reconnection:', error);
				return {
					success: false,
					reason: 'network_error',
					transport: true,
					message: 'Failed to rejoin game after reconnection',
				};
			}
		}
	}

	try {
		const response = await NetworkManager.submitTetrominoPlacement(serverData);
		// Every placement ack carries the server's deal; the piece we
		// just sent is used either way.
		applyServerPieces(gameStateSingleton, response?.pieces, { used: true });
		return response;
	} catch (error) {
		console.error('Error submitting tetromino placement:', error);
		const ack = error?.details || error?.error?.details;
		applyServerPieces(gameStateSingleton, ack?.pieces, { used: true });
		if (ack?.reason === 'wrong_piece') {
			return {
				success: false,
				reason: 'wrong_piece',
				message: 'Piece was out of sync with the server. Here is your next one.',
				error,
			};
		}

		if (error && error.reason === 'rate_limited') {
			return {
				success: false,
				reason: 'rate_limited',
				retryAfterMs: error.retryAfterMs ?? error.details?.retryAfterMs,
				message: 'rate_limited',
				error,
			};
		}

		if (error && error.reason === 'validation_error' && error.details) {
			return {
				success: false,
				reason: error.details.reason || 'validation_error',
				message: error.details.message || error.message || 'Server rejected placement',
				error,
			};
		}

		// The server answered (its reply is in details): a refusal, never a
		// network error — "No connected path to your king" contains
		// 'connect', and an answer without a reason ('in_check') is still
		// an answer. Only `transport` (no reply came: the connection went
		// with the drop in flight, or the server never answered) is a
		// lost connection.
		const transport = error?.transport === true;
		const answered = !transport && !!(error?.details || error?.error?.details);
		const isNetworkError = transport || (!answered && (
			error?.message?.includes('connect')
			|| error?.message?.includes('network')
			|| error?.message?.includes('timeout')
			|| !NetworkManager.isConnected()));

		if (isNetworkError) {
			// Said once, in the reconnect notice's words; the snapshot
			// after the reconnect shows whether it landed.
			return {
				success: false,
				reason: 'network_error',
				transport: true,
				message: CONNECTION_LOST_TEXT,
			};
		}

		// The server's friendly text lives in details.message; error.message
		// is often just its code ('invalid_placement'), which must never
		// reach a toast.
		const friendly = [error.details?.message, error.message]
			.find(m => typeof m === 'string' && m && !/^[a-z]+(_[a-z]+)+$/.test(m));
		const details = error?.details || error?.error?.details;
		return {
			success: false,
			reason: details?.reason || error?.reason || 'validation_error',
			message: friendly || undefined,
			error,
		};
	}
}

/**
 * Submit a tetromino placement.  Returns a promise that resolves with
 * the server's response object.  Side effects:
 *   - Shows an optimistic placement animation when local validation
 *     agrees with the server's likely answer.
 *   - On mismatch, silently cleans up the current piece + ghost.
 */
export function sendTetrominoPlacementToServer(tetrominoData, gameState) {
	console.log('Sending tetromino placement to server:', tetrominoData);
	console.log('Current turnPhase before placement:', gameState.turnPhase);

	const isLocallyValid = validatePlacementLocally(tetrominoData, gameState);
	console.log('Local validation result:', isLocallyValid ? 'valid' : 'invalid');

	const serverData = JSON.parse(JSON.stringify(tetrominoData));
	serverData.pieceType = tetrominoData.type;
	if (serverData.position) {
		serverData.x = serverData.position.x;
		serverData.z = serverData.position.z;
		serverData.y = serverData.heightAboveBoard || 0;
		console.log(`Sending coordinates to server: (${serverData.x}, ${serverData.z}, ${serverData.y})`);
	}
	const gameId = NetworkManager.getGameId();
	if (gameId) serverData.gameId = gameId;

	if (isLocallyValid) showLocalPlacementEffect(tetrominoData, gameState);
	else console.log('Local validation failed; awaiting server authority for final outcome.');

	return ensureConnectedAndSend(serverData).then(response => {
		const serverAccepted = response && response.success;
		if (serverAccepted) {
			// The player now has something worth keeping — arm the
			// "save your kingdom before you leave" reminder for guests.
			markKingdomProgress();
			// A line that only home squares kept from clearing: show which.
			try {
				noteOwnPlacement(gameState, tetrominoData, {
					pulse: pulseHomeSquares,
					toast: showToastMessage,
					viking: vikingActive(gameState),
				});
			} catch (_e) { /* a hint is best-effort */ }
		}
		if (serverAccepted !== isLocallyValid) {
			console.warn('Client/server validation mismatch — server:', serverAccepted, 'local:', isLocallyValid);
			cleanupCurrentTetromino(gameState);
			cleanupGhostPiece(gameState);
		}
		if (typeof window.updateBoardVisuals === 'function') window.updateBoardVisuals();
		return response;
	});
}

function handleRowCleared(data, gameState) {
	if (!data) return;
	const rows = Array.isArray(data.rows) ? data.rows : [];
	const cols = Array.isArray(data.cols) ? data.cols : [];
	if (rows.length === 0 && cols.length === 0) return;

	// Only flash row-clear highlights for the local player's own clears.
	// In a busy shared world, dozens of remote clears per minute would
	// otherwise spam giant cyan stripes across the whole board.
	const localId = gameState?.localPlayerId;
	const isOwnClear = localId != null && String(data.playerId) === String(localId);
	if (isOwnClear) highlightClearedLines(rows, cols, gameState);

	setTimeout(() => {
		if (typeof window.updateBoardVisuals === 'function') window.updateBoardVisuals();
	}, 1000);
}

function handleTetrominoFailed(data, gameState) {
	console.log('Tetromino placement failed:', data);
	// Our own drop is waiting on its reply, which carries the same
	// refusal and is handled there (movementQueue). Handling the event
	// too exploded the replacement piece and drew a second one for a
	// single refused drop (2026-12-04 client hunt).
	if (gameState && gameState.isSubmittingTetrominoPlacement) return;
	const reason = data?.reason || '';
	let failureMessage = data?.message || 'Placement failed - tetromino exploded.';
	let effect = 'EXPLODE';

	if (reason === 'no_path_to_king') {
		failureMessage = 'No path back to your king - bridge from connected territory first.';
		effect = 'DISSOLVE_FALL';
	} else if (reason === 'not_adjacent') {
		failureMessage = 'Missed connection — pieces must land touching your territory. Watch the outline: green sticks, red dissolves.';
		effect = 'DISSOLVE_FALL';
	} else if (typeof failureMessage === 'string' && failureMessage.toLowerCase().includes('connect')) {
		failureMessage = 'Missed connection — pieces must land touching your territory. Watch the outline: green sticks, red dissolves.';
		effect = 'DISSOLVE_FALL';
	}

	if (gameState.currentTetromino) {
		const posX = gameState.currentTetromino.position.x;
		const posZ = gameState.currentTetromino.position.z;
		if (_onPlacementFailure) _onPlacementFailure(posX, posZ, failureMessage, effect);
	} else if (typeof window.showToastMessage === 'function') {
		window.showToastMessage(failureMessage, 'error');
	}

	// If the player keeps failing to drop a tetromino, arm the
	// "Skip to chess move" affordance so they can escape the loop.
	armSkipDropTimer();
}

export function initializeTetrominoSocketListeners(gameState = gameStateSingleton) {
	if (!NetworkManager || typeof NetworkManager.addEventListener !== 'function') {
		console.warn('NetworkManager not available, tetromino socket events not initialised');
		return;
	}
	NetworkManager.addEventListener('row_cleared', (data) => handleRowCleared(data, gameState));
	NetworkManager.addEventListener('tetrominoFailed', (data) => handleTetrominoFailed(data, gameState));
}
