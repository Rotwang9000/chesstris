/**
 * Chess Interaction Module
 *
 * Handles chess piece selection, raycasting, valid-move highlighting,
 * move animation, and server communication for chess moves.
 */

import {
	getTHREE, getGameState,
	getScene, getCamera, getRenderer,
	getBoardGroup, getChessPiecesGroup,
	getRaycaster, getMouse
} from './gameContext.js';
import { boardFunctions } from './boardFunctions.js';
import { highlightSinglePiece, clearSinglePieceHighlight } from './pieceHighlightManager.js';
import { updateUnifiedPlayerBar } from './unifiedPlayerBar.js';
import { setSelectedPiece as setInfoCardPiece, setCardTapHandler } from './selectedPieceCard.js';
import { translatePosition } from './centreBoardMarker.js';
import { setPieceMatrixStatic, bakePieceMatrixIfStatic } from './pieceMatrixState.js';
import * as NetworkManager from './utils/networkManager.js';
import { updateGameStatusDisplay } from './createLoadingIndicator.js';
import * as tetrominoModule from './tetromino.js';
import {
	cancelSkipChessTimer,
	ensureActionStack,
	positionUnderNextPiece,
} from './skipChessButton.js';
import { updateNextPieceHint } from './tetromino/nextPiece.js';
import { showToastMessage, scrubIds } from './showToastMessage.js';
import { playSound } from './audio/soundManager.js';
import { showFrozenPawnPromotionDialog } from './uiOverlays.js';
import { displaySponsorInfo } from '../utils/sponsors.js';
import { shipRulesActive, cellItems, shipEntryAt, SHIP_REFUSAL_TEXT, noMoveShipTip } from './longships/shipEnv.js';
import { cellHasShip } from './viking/shipRulesClient.js';
import { isTouchPrimary } from './utils/inputMode.js';
import {
	trySailLaneClick, pickShipEntry, handleShipClick, clearShipSelection,
	showLanesForPassenger, SHIP_DECK_Y, waterSquareUnderPointer, selectedShipId,
} from './longships/shipControls.js';
import { passengerPose } from './viking/shipRenderer.js';
import { displayNameOf } from './playerNames.js';
import { placeLabel } from './placeNames.js';
import { addDeckMarkers } from './deckMarkers.js';
import { CONNECTION_LOST_TEXT } from './utils/reconnectRecovery.js';

/**
 * In-flight chess move tracker.
 *
 * Set when the user clicks to move (and the optimistic animation starts),
 * cleared when the server ack arrives (success or failure) or the move is
 * abandoned via `chessFailed`.
 *
 * The `updateChessPieces` reconciler reads this from `gameState` so it
 * can keep the moving piece's mesh visible during the optimistic
 * animation even if a concurrent `game_update` removes the piece from
 * `chessPieces`. Without this protection the mesh blinked out the
 * moment the server-side capture arrived, which is the "knight just
 * disappeared" symptom the user reported.
 */
export function setInFlightMove(gameState, move) {
	if (!gameState) return;
	gameState.inFlightMove = move || null;
}

export function clearInFlightMove(gameState) {
	if (!gameState) return;
	gameState.inFlightMove = null;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

export function findChessPieceMeshAt(x, z) {
	const chessPiecesGroup = getChessPiecesGroup();
	if (!chessPiecesGroup) return null;

	for (const child of chessPiecesGroup.children) {
		const userData = child.userData;
		if (!userData) continue;
		if (userData.type === 'chessPiece' || userData.pieceType) {
			const pos = userData.position;
			if (pos && Number(pos.x) === Number(x) && Number(pos.z) === Number(z)) {
				return child;
			}
		}
	}
	return null;
}

/** Remove a piece mesh from the scene and dispose GPU resources. */
export function disposeChessPieceMesh(pieceMesh) {
	if (!pieceMesh) return;
	const chessPiecesGroup = getChessPiecesGroup();
	// If the mesh being torn down IS the current selection, drop the
	// selection with it. A selection pointing at a disposed mesh can't be
	// clicked (it's out of the scene graph, so no raycast will ever hit
	// it) yet still counts as "a piece is selected" everywhere else —
	// which wedges the player: the piece looks selected, taps on it do
	// nothing, and the tetris-phase click path just repeats "finish your
	// drop first". Clearing here kills that state at the source.
	try {
		const gameState = getGameState();
		if (gameState && gameState.selectedChessPiece === pieceMesh) clearChessSelection();
	} catch (_err) { /* best-effort */ }
	try {
		if (chessPiecesGroup) chessPiecesGroup.remove(pieceMesh);
		pieceMesh.traverse(child => {
			if (!child?.isMesh) return;
			if (child.geometry) child.geometry.dispose();
			if (child.material) {
				if (Array.isArray(child.material)) {
					child.material.forEach(m => m && m.dispose && m.dispose());
				} else if (child.material.dispose) {
					child.material.dispose();
				}
			}
		});
	} catch (_err) { /* best-effort */ }
}

/**
 * Remove every chess piece mesh on a board cell except an optional keeper.
 * Fixes stacked pawn+knight ghosts after captures.
 */
export function removeChessMeshesAtCell(x, z, exceptPieceId = null) {
	const chessPiecesGroup = getChessPiecesGroup();
	if (!chessPiecesGroup || !Number.isFinite(x) || !Number.isFinite(z)) return 0;

	const keepId = exceptPieceId != null ? String(exceptPieceId) : null;
	let removed = 0;
	const toRemove = [];

	for (const child of chessPiecesGroup.children) {
		const pos = child?.userData?.position;
		if (!pos || Number(pos.x) !== Number(x) || Number(pos.z) !== Number(z)) continue;
		if (keepId && child.userData?.id && String(child.userData.id) === keepId) continue;
		toRemove.push(child);
	}

	for (const mesh of toRemove) {
		disposeChessPieceMesh(mesh);
		removed++;
	}
	return removed;
}

// ── Raycasting ──────────────────────────────────────────────────────────────

// Tracks {pieceId -> lastClickAt} for the double-click rule on pieces
// adjacent to a valid move target. Cleared on selection / deselection.
const _adjacentClickGuard = new Map();
const ADJACENT_DOUBLE_CLICK_MS = 450;

function isOrthogonallyAdjacent(a, b) {
	if (!a || !b) return false;
	const dx = Math.abs(Number(a.x) - Number(b.x));
	const dz = Math.abs(Number(a.z) - Number(b.z));
	return (dx + dz === 1);
}

function resolveMoveHighlightUserData(intersections) {
	if (!intersections || intersections.length === 0) return null;
	for (let i = 0; i < intersections.length; i++) {
		let node = intersections[i].object;
		while (node) {
			if (node.userData?.moveTarget) return node.userData;
			node = node.parent;
		}
	}
	return null;
}

function tryMoveViaHighlightRaycast(raycaster) {
	if (!raycaster || !window.moveHighlightsGroup || window.moveHighlightsGroup.children.length === 0) {
		return false;
	}
	const hits = raycaster.intersectObjects(window.moveHighlightsGroup.children, true);
	const data = resolveMoveHighlightUserData(hits);
	if (!data) return false;
	moveChessPieceToCell(data.x, data.z);
	return true;
}

/**
 * Execute a pending chess move (highlight or capture) even when the client
 * is in the tetris phase — e.g. the player selected a piece then started
 * dropping without clearing selection.
 */
export function tryPriorityChessMoveClick(mouse) {
	const gameState = getGameState();
	if (!gameState?.selectedChessPiece || gameState.processingMove) return false;
	if (!Array.isArray(gameState.validMoves) || gameState.validMoves.length === 0) return false;

	const raycaster = getRaycaster();
	const camera = getCamera();
	const pointer = mouse || getMouse();
	if (!raycaster || !camera || !pointer) return false;

	raycaster.setFromCamera(pointer, camera);
	if (tryMoveViaHighlightRaycast(raycaster)) return true;

	const chessPiecesGroup = getChessPiecesGroup();
	const boardGroup = getBoardGroup();
	const PIECE_TYPES = ['chess', 'chessPiece', 'ROOK', 'KNIGHT', 'BISHOP', 'QUEEN', 'KING', 'PAWN'];

	if (chessPiecesGroup) {
		const pieceHits = raycaster.intersectObjects([chessPiecesGroup], true);
		for (let i = 0; i < pieceHits.length; i++) {
			let parentObj = pieceHits[i].object;
			const scene = getScene();
			while (parentObj.parent
				&& parentObj.parent !== chessPiecesGroup
				&& parentObj.parent !== scene) {
				parentObj = parentObj.parent;
			}
			if (!parentObj.userData) continue;
			if (!PIECE_TYPES.includes(parentObj.userData.type) && !parentObj.userData.pieceType) continue;
			const pos = parentObj.userData.position;
			if (!pos) continue;
			const isCaptureTarget = gameState.validMoves.some(
				m => m && Number(m.x) === Number(pos.x) && Number(m.z) === Number(pos.z),
			);
			if (isCaptureTarget) {
				moveChessPieceToCell(pos.x, pos.z);
				return true;
			}
		}
	}

	if (boardGroup) {
		const boardHits = raycaster.intersectObjects([boardGroup], true);
		for (let i = 0; i < boardHits.length; i++) {
			// Most cells are instanced; map the instance back to {x,z}
			// the same way performRaycast does.
			const hitObj = boardHits[i].object;
			if (hitObj?.userData?.type === 'instancedCells' && boardHits[i].instanceId != null) {
				const pos = hitObj.userData.cellAt?.[boardHits[i].instanceId];
				if (pos && gameState.validMoves.some(m => m && Number(m.x) === Number(pos.x) && Number(m.z) === Number(pos.z))) {
					moveChessPieceToCell(pos.x, pos.z);
					return true;
				}
				continue;
			}
			let parentObj = boardHits[i].object;
			const scene = getScene();
			while (parentObj.parent
				&& parentObj.parent !== boardGroup
				&& parentObj.parent !== scene) {
				parentObj = parentObj.parent;
			}
			if (parentObj.userData?.type !== 'cell' || !parentObj.userData.position) continue;
			const { x, z } = parentObj.userData.position;
			const isValidMove = gameState.validMoves.some(
				m => m && Number(m.x) === Number(x) && Number(m.z) === Number(z),
			);
			if (isValidMove) {
				moveChessPieceToCell(x, z);
				return true;
			}
		}
	}

	return false;
}

/**
 * Drop a selection that can no longer be acted on.
 *
 * `updateChessPieces` rebuilds meshes when the server snapshot changes,
 * and a capture removes them outright, so `gameState.selectedChessPiece`
 * can end up pointing at a mesh that is no longer in the scene (or at a
 * piece the server no longer knows about). Everything that gates on "is
 * something selected" then blocks, but nothing the player can tap will
 * ever clear it. Sweep it instead of nagging them.
 *
 * @returns {boolean} true if a stale selection was cleared
 */
export function clearStaleChessSelection() {
	const gameState = getGameState();
	const selected = gameState?.selectedChessPiece;
	if (!selected) return false;

	const group = getChessPiecesGroup();
	// No group yet (early boot) — can't judge, so leave the selection be.
	if (!group) return false;
	const attached = group.children.indexOf(selected) !== -1;

	const id = selected.userData?.id;
	const pieces = gameState.chessPieces;
	// An empty/absent roster means the snapshot hasn't landed, not that
	// the piece is gone — only treat a populated roster as authoritative.
	const known = !id
		|| !Array.isArray(pieces)
		|| pieces.length === 0
		|| pieces.some(p => p && String(p.id) === String(id));

	if (attached && known) return false;
	clearChessSelection();
	return true;
}

/**
 * Tapping/clicking the already-selected piece deselects it, even outside
 * the chess phase. Touch devices have no Escape key, so without this the
 * "finish your tetromino drop first" path is a dead end on a tablet: the
 * piece stays selected with no gesture that can release it.
 *
 * @returns {boolean} true if the pointer was over the selected piece
 */
export function tryDeselectByClickingSelectedPiece(mouse) {
	const gameState = getGameState();
	const selected = gameState?.selectedChessPiece;
	if (!selected) return false;

	const raycaster = getRaycaster();
	const camera = getCamera();
	const pointer = mouse || getMouse();
	if (!raycaster || !camera || !pointer) return false;

	raycaster.setFromCamera(pointer, camera);
	const hits = raycaster.intersectObject(selected, true);
	if (!hits || hits.length === 0) return false;

	clearChessSelection();
	showToastMessage('Piece deselected.', 2000);
	return true;
}

function pieceIsAdjacentToValidMove(pieceMesh, validMoves) {
	if (!pieceMesh || !pieceMesh.userData || !Array.isArray(validMoves) || validMoves.length === 0) {
		return false;
	}
	const pos = pieceMesh.userData.position;
	if (!pos) return false;
	for (const move of validMoves) {
		if (!move) continue;
		if (isOrthogonallyAdjacent(pos, move)) return true;
	}
	return false;
}

function clearAdjacentClickGuard() {
	_adjacentClickGuard.clear();
}

export function performRaycast() {
	const raycaster = getRaycaster();
	const camera = getCamera();
	const mouse = getMouse();
	const boardGroup = getBoardGroup();
	const chessPiecesGroup = getChessPiecesGroup();
	const scene = getScene();
	const gameState = getGameState();

	if (!raycaster || !camera) return;
	if (!gameState) return;
	if (gameState.turnPhase !== 'chess') {
		// During the brief send/ack window (`isSubmittingTetrominoPlacement`)
		// the player is still nominally in the tetris phase, so chess
		// raycasts get dropped silently. Surfacing a toast here means
		// the user gets a clear "Confirming placement…" message instead
		// of clicks that simply do nothing.
		if (gameState.isSubmittingTetrominoPlacement) {
			showToastMessage('Confirming placement — chess phase will open in a moment.', 1800);
		}
		return;
	}

	raycaster.setFromCamera(mouse, camera);

	// Viking battles: a sail-lane tile sails, when it is the nearest
	// thing under the pointer (a piece, ring or land in front keeps it).
	const shipsLive = shipRulesActive(gameState);
	if (shipsLive && trySailLaneClick(raycaster)) return;

	if (tryMoveViaHighlightRaycast(raycaster)) return;

	const pieceIntersections = chessPiecesGroup
		? raycaster.intersectObjects([chessPiecesGroup], true)
		: [];
	const boardIntersections = boardGroup
		? raycaster.intersectObjects([boardGroup], true)
		: [];

	const PIECE_TYPES = ['chess', 'chessPiece', 'ROOK', 'KNIGHT', 'BISHOP', 'QUEEN', 'KING', 'PAWN'];
	const resolveParentHit = (intersections, matcher) => {
		for (let i = 0; i < intersections.length; i++) {
			let parentObj = intersections[i].object;
			while (parentObj.parent &&
				parentObj.parent !== chessPiecesGroup &&
				parentObj.parent !== boardGroup &&
				parentObj.parent !== scene) {
				parentObj = parentObj.parent;
			}
			if (matcher(parentObj)) return parentObj;
		}
		return null;
	};

	let chessPieceHit = resolveParentHit(
		pieceIntersections,
		(obj) => obj.userData && (PIECE_TYPES.includes(obj.userData.type) || obj.userData.pieceType)
	);
	// Resolve the nearest CELL hit, handling BOTH individual cell meshes
	// and the shared instanced-terrain mesh. Instanced hits carry an
	// `instanceId` we map back to a board {x,z} via the instancer. Walk
	// the depth-sorted intersections so a closer instanced cell isn't
	// lost to a farther individual one (or vice versa).
	let cellHit = null;
	let cellHitDistance = Infinity;
	for (let i = 0; i < boardIntersections.length; i++) {
		const it = boardIntersections[i];
		const obj = it.object;
		if (obj && obj.userData && obj.userData.type === 'instancedCells' && it.instanceId != null) {
			// Each instanced bucket (opaque, ex-home) carries its own
			// instanceId → {x,z} map on userData, so the hit resolves
			// without needing to know which bucket it came from.
			const cellAt = obj.userData.cellAt;
			const pos = (cellAt && it.instanceId >= 0 && it.instanceId < cellAt.length)
				? cellAt[it.instanceId] : null;
			if (pos) {
				cellHit = { userData: { type: 'cell', position: { x: pos.x, z: pos.z } } };
				cellHitDistance = it.distance;
				break;
			}
			continue;
		}
		let parentObj = obj;
		while (parentObj.parent &&
			parentObj.parent !== chessPiecesGroup &&
			parentObj.parent !== boardGroup &&
			parentObj.parent !== scene) {
			parentObj = parentObj.parent;
		}
		if (parentObj.userData && parentObj.userData.type === 'cell') {
			cellHit = parentObj;
			cellHitDistance = it.distance;
			break;
		}
	}

	// If both board cell and piece hits exist but disagree, prefer the piece on the clicked cell.
	// This fixes occasional "one square ahead/behind" picks from overlapping hitboxes.
	if (cellHit?.userData?.position) {
		const cellPiece = findChessPieceMeshAt(cellHit.userData.position.x, cellHit.userData.position.z);
		if (cellPiece) {
			if (!chessPieceHit || chessPieceHit !== cellPiece) chessPieceHit = cellPiece;
		}
	}

	// Viking battles: a longship's hull and sail stand in front of the
	// pieces behind it. When the ship is nearer than any piece the ray
	// meets, the click is the ship's (its passenger, if it has one).
	if (shipsLive && chessPieceHit && cellHit?.userData?.ship && cellHit.userData.position) {
		const pieceDistance = pieceIntersections.length ? pieceIntersections[0].distance : Infinity;
		if (cellHitDistance < pieceDistance) {
			chessPieceHit = findChessPieceMeshAt(cellHit.userData.position.x, cellHit.userData.position.z);
		}
	}

	// Viking battles: a click on a longship (no piece in the way) picks
	// the ship for sailing, or boards it when it is a legal target.
	if (shipsLive && !chessPieceHit) {
		const cellPos = cellHit?.userData?.position;
		const landHit = !!(cellPos && !cellHasShip(cellItems(gameState, cellPos.x, cellPos.z)));
		// The renderer's hull resolves to its square like a cell does.
		const shipEntry = (cellPos && !landHit && shipEntryAt(gameState, cellPos.x, cellPos.z))
			|| pickShipEntry(raycaster, { landHit, landDistance: cellHitDistance });
		if (shipEntry && handleShipClick(shipEntry, moveChessPieceToCell)) return;
		// Water with a ship selected and no lane there: say so, keep it.
		if (!cellHit && selectedShipId()) {
			const sq = waterSquareUnderPointer(raycaster);
			const lanes = gameState.sailLanes || [];
			if (sq && lanes.length && !lanes.some(l => l.x === sq.x && l.z === sq.z)) {
				showToastMessage(`A longship sails 1 to ${gameState?.worldShips && !gameState?.activeBattle ? 8 : 5} squares in a straight line over open water: pick a tile.`, { duration: 2500, aboveInfoCard: true });
				return;
			}
		}
	}

	if (chessPieceHit) {
		if (!gameState.processingMove) {
			const piecePlayer = chessPieceHit.userData.player;
			const isLocalPlayerPiece = String(piecePlayer) === String(gameState.localPlayerId);
			if (!isLocalPlayerPiece) {
				const enemyPos = chessPieceHit.userData.position;
				if (enemyPos) {
					const isCaptureTarget = (gameState.validMoves || []).some(
						m => m && Number(m.x) === Number(enemyPos.x) && Number(m.z) === Number(enemyPos.z),
					);
					if (isCaptureTarget) {
						moveChessPieceToCell(enemyPos.x, enemyPos.z);
						return;
					}
					// A longship rule refuses this capture: say why.
					const shipRefusal = gameState.selectedChessPiece && (gameState.shipRefusedMoves || []).find(
						m => m.x === Number(enemyPos.x) && m.z === Number(enemyPos.z),
					);
					if (shipRefusal) {
						showToastMessage(SHIP_REFUSAL_TEXT[shipRefusal.reason] || shipRefusal.message, { duration: 3500, aboveInfoCard: true });
						return;
					}
				}
				showPieceInfo(chessPieceHit);
				return;
			}

			// Frozen pawn → re-open the promotion deployment dialog
			// instead of selecting. Always available so the player
			// can come back to deploy whenever they're ready.
			if (chessPieceHit.userData?.awaitingPromotion) {
				const pieceId = chessPieceHit.userData.id;
				if (pieceId) {
					try { showFrozenPawnPromotionDialog(pieceId); }
					catch (err) { console.warn('[FrozenPawn] dialog failed:', err); }
					return;
				}
			}

			// Click on the piece that's already selected → deselect.
			// Gives the user an obvious "click-off" for misclicks and
			// makes the green-circle move-target reachable without first
			// having to find an empty cell to dismiss the selection.
			if (
				gameState.selectedChessPiece
				&& gameState.selectedChessPiece === chessPieceHit
			) {
				clearChessSelection();
				return;
			}

			// If a different piece is selected and has valid moves, and
			// the candidate piece sits orthogonally adjacent to one of
			// those move targets, require a double-click within
			// ADJACENT_DOUBLE_CLICK_MS. The first click "fizzles" so
			// the player can re-aim at the green cell behind it.
			if (
				gameState.selectedChessPiece
				&& Array.isArray(gameState.validMoves)
				&& gameState.validMoves.length > 0
				&& pieceIsAdjacentToValidMove(chessPieceHit, gameState.validMoves)
			) {
				const pieceId = String(chessPieceHit.userData.id || '');
				const now = performance.now();
				const lastClick = _adjacentClickGuard.get(pieceId) || 0;
				if (now - lastClick > ADJACENT_DOUBLE_CLICK_MS) {
					_adjacentClickGuard.set(pieceId, now);
					return; // ignore the first click; await confirm
				}
				_adjacentClickGuard.delete(pieceId);
			}

			selectChessPiece(chessPieceHit);
		}
	} else if (cellHit) {
		const cellPosition = cellHit.userData.position;
		if (gameState.selectedChessPiece && !gameState.processingMove) {
			const isValidMove = (gameState.validMoves || []).some(
				m => m.x === cellPosition.x && m.z === cellPosition.z,
			);
			const shipRefusal = !isValidMove && (gameState.shipRefusedMoves || []).find(
				m => m.x === cellPosition.x && m.z === cellPosition.z,
			);
			if (isValidMove) {
				moveChessPieceToCell(cellPosition.x, cellPosition.z);
			} else if (shipRefusal) {
				// A longship rule says no: say why, keep the selection.
				showToastMessage(SHIP_REFUSAL_TEXT[shipRefusal.reason] || shipRefusal.message, { duration: 3500, aboveInfoCard: true });
			} else {
				clearChessSelection();
			}
		} else {
			showCellInfo(cellHit);
		}
	} else if (gameState.selectedChessPiece && !gameState.processingMove) {
		// Click on empty space (sky / off-board) — treat as deselect.
		clearChessSelection();
	}
}

// ── Hover ───────────────────────────────────────────────────────────────────

let _hoverLastRun = 0;
const HOVER_THROTTLE_MS = 80;
let _pieceInfoPopup = null;

export function handleMouseHover() {
	const now = performance.now();
	if (now - _hoverLastRun < HOVER_THROTTLE_MS) return;
	_hoverLastRun = now;

	const mouse = getMouse();
	const raycaster = getRaycaster();
	const camera = getCamera();
	const chessPiecesGroup = getChessPiecesGroup();
	const boardGroup = getBoardGroup();
	const scene = getScene();
	const gameState = getGameState();

	if (!mouse || !raycaster || !chessPiecesGroup) return;

	raycaster.setFromCamera(mouse, camera);
	const intersects = raycaster.intersectObjects([chessPiecesGroup], true);

	if (gameState.hoveredPlayer && gameState.hoveredPlayer !== gameState.selectedHoveredPlayer) {
		gameState.hoveredPlayer = null;
		if (!_pieceInfoPopup) _pieceInfoPopup = document.getElementById('piece-info-popup');
		if (_pieceInfoPopup) _pieceInfoPopup.style.opacity = '0';
	}

	if (intersects.length > 0) {
		const intersectedObject = intersects[0].object;
		let parentPiece = intersectedObject;
		while (parentPiece.parent &&
			parentPiece.parent !== chessPiecesGroup &&
			parentPiece.parent !== boardGroup &&
			parentPiece.parent !== scene) {
			parentPiece = parentPiece.parent;
		}

		if (parentPiece.userData &&
			(parentPiece.userData.type === 'chess' || parentPiece.userData.pieceType ||
				parentPiece.userData.type === 'chessPiece')) {
			const piecePlayer = parentPiece.userData.player;
			if (String(piecePlayer) !== String(gameState.selectedHoveredPlayer)) {
				gameState.hoveredPlayer = piecePlayer;
				if (String(piecePlayer) !== String(gameState.localPlayerId)) {
					showPieceInfoPopup(parentPiece);
				}
			}
		}
	}
}

// ── Selection ───────────────────────────────────────────────────────────────

export function selectChessPiece(piece) {
	const gameState = getGameState();
	if (!gameState || gameState.turnPhase !== 'chess') return;

	clearAdjacentClickGuard();
	clearChessSelection();
	gameState.selectedChessPiece = piece;
	gameState.selectedHoveredPlayer = piece.userData.player;
	highlightSinglePiece(piece, { mode: 'selected' });
	showValidMoves(piece);
	updateUnifiedPlayerBar(gameState);
	try { setInfoCardPiece(piece); } catch (_e) { /* card is non-critical */ }

	const pieceType = String(piece.userData.pieceType || piece.userData.type || '').toUpperCase();
	const isOwn = String(piece.userData.player) === String(gameState.currentPlayer);
	// Selecting a boxed-in piece used to do nothing visible at all.
	const noMoves = !Array.isArray(gameState.validMoves) || gameState.validMoves.length === 0;
	// Boxed in by a longship (still rowing, not moored, out at sea): say
	// why, and how to sail (longships/shipEnv.js).
	const shipTip = isOwn && noMoves && shipRulesActive(gameState)
		? noMoveShipTip(gameState, { type: pieceType, position: piece.userData.position }, {
			refused: gameState.shipRefusedMoves || [],
			lanes: (gameState.sailLanes || []).length,
			touch: isTouchPrimary(),
		})
		: null;
	if (shipTip) {
		showToastMessage(shipTip, { duration: 3500, aboveInfoCard: true });
	} else if (isOwn && noMoves) {
		const movable = movablePieceNames(gameState, piece.userData.player);
		showToastMessage(movable
			? `This piece has nowhere to go yet. Try your ${movable}.`
			: 'This piece has nowhere to go yet. Pieces only move onto board cells, so build in front of it.', 4000);
	}
	const isLastPieceKing = (
		pieceType === 'KING' &&
		isOwn &&
		isOnlyRemainingPiece(piece.userData.id, piece.userData.player)
	);
	if ((pieceType === 'PAWN' && isOwn) || isLastPieceKing) {
		showDetonateButton(piece);
	}
}

/**
 * Names of the player's piece types that have at least one move, e.g.
 * "knight" or "knight or rook"; null when nothing can move.
 */
function movablePieceNames(gameState, playerId) {
	const names = new Set();
	for (const p of gameState.chessPieces || []) {
		if (!p || String(p.player) !== String(playerId) || !p.position) continue;
		const type = String(p.type || '').toUpperCase();
		if (!type || names.has(type)) continue;
		try {
			const moves = boardFunctions.getChessPieceMoveSets(gameState, {
				id: p.id,
				type,
				player: p.player,
				position: { x: p.position.x, z: p.position.z },
				hasMoved: !!p.hasMoved,
				orientation: Number.isFinite(p.orientation) ? p.orientation : 0,
			});
			if (Array.isArray(moves) && moves.length > 0) names.add(type);
		} catch (_e) { /* best-effort hint */ }
	}
	if (names.size === 0) return null;
	const list = [...names].slice(0, 3).map(t => t.toLowerCase());
	return list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}`;
}

export function showValidMoves(piece) {
	if (!piece || !piece.userData) return;
	const gameState = getGameState();

	const pieceData = {
		id: piece.userData.id || `piece_${Date.now()}`,
		type: piece.userData.pieceType || piece.userData.type,
		player: piece.userData.player,
		position: {
			x: piece.userData.position?.x ?? 0,
			z: piece.userData.position?.z ?? 0
		},
		hasMoved: !!piece.userData.hasMoved,
		orientation: Number.isFinite(piece.userData.orientation) ? piece.userData.orientation : 0
	};

	const shipOut = { refused: [] };
	const validMoves = boardFunctions.getChessPieceMoveSets(gameState, pieceData, shipOut);
	gameState.validMoves = validMoves;
	gameState.shipRefusedMoves = shipOut.refused;
	highlightValidMoves(validMoves);
	// Viking battles: a piece aboard your ship shows the ship's lanes too.
	if (shipRulesActive(gameState)) showLanesForPassenger(pieceData);
}

export function highlightValidMoves(validMoves) {
	const boardGroup = getBoardGroup();
	const scene = getScene();
	const gameState = getGameState();
	const THREE = getTHREE();

	if (!validMoves || !Array.isArray(validMoves) || !boardGroup || !THREE) return;

	const getChessPieceAt = (x, z) => {
		const pieces = gameState?.chessPieces;
		if (!Array.isArray(pieces)) return null;
		for (const p of pieces) {
			if (!p) continue;
			const pos = p.position || p;
			if (Number(pos.x) === Number(x) && Number(pos.z) === Number(z)) return p;
		}
		return null;
	};

	clearMoveHighlights();

	if (!window.moveHighlightsGroup) {
		window.moveHighlightsGroup = new THREE.Group();
		window.moveHighlightsGroup.name = 'moveHighlights';
		scene.add(window.moveHighlightsGroup);
	}

	const isRetroProfile = !!(gameState.retroMode || gameState.renderProfile === 'retro');
	const cacheKey = isRetroProfile ? '_moveHighlightCacheRetro' : '_moveHighlightCache';
	if (!window[cacheKey]) {
		// Retro cells are bright green for owned territory, so the
		// default phosphor-green ring is invisible on top. Use amber
		// for the standard target and a deeper red-orange for captures.
		const moveColour = isRetroProfile ? 0xFFB300 : 0x33FF66;
		const captureColour = isRetroProfile ? 0xFF6A00 : 0xFF3355;
		window[cacheKey] = {
			geo: new THREE.RingGeometry(0.18, 0.42, 32),
			matMove: new THREE.MeshBasicMaterial({
				color: moveColour, transparent: true, opacity: 0.85,
				side: THREE.DoubleSide, depthTest: false, depthWrite: false,
			}),
			matCapture: new THREE.MeshBasicMaterial({
				color: captureColour, transparent: true, opacity: 0.9,
				side: THREE.DoubleSide, depthTest: false, depthWrite: false,
			}),
			// Viking battles: stepping onto a longship (embark / seize).
			matShip: new THREE.MeshBasicMaterial({
				color: 0xffcc33, transparent: true, opacity: 0.92,
				side: THREE.DoubleSide, depthTest: false, depthWrite: false,
			}),
			// Invisible full-cell click target. The ring has a hole in
			// the middle, exactly where people click, and the board
			// fallback in tryPriorityChessMoveClick can't resolve
			// instanced cells, so a click in the hole did nothing.
			hitGeo: new THREE.PlaneGeometry(1, 1),
			hitMat: new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide }),
		};
	}
	const hlCache = window[cacheKey];

	validMoves.forEach(move => {
		const absPos = translatePosition({ x: move.x, z: move.z }, gameState, true);
		const selectedPlayer = gameState.selectedChessPiece?.userData?.player;
		const occupant = getChessPieceAt(move.x, move.z);
		const isCapture = !!(occupant && selectedPlayer !== undefined && String(occupant.player) !== String(selectedPlayer));

		const geometry = hlCache.geo;
		// Viking battles: a ring on a longship square sits on its deck.
		const onShip = move.ship === 'embark' || move.ship === 'seize' || move.ship === 'boarded';
		const material = isCapture ? hlCache.matCapture
			: ((move.ship === 'embark' || move.ship === 'seize') && hlCache.matShip ? hlCache.matShip : hlCache.matMove);

		const highlight = new THREE.Mesh(geometry, material);
		highlight.name = 'moveHighlight';
		highlight.renderOrder = 999;
		highlight.rotation.x = -Math.PI / 2;
		// (each render profile's longship has its own deck height)
		let deckY = SHIP_DECK_Y;
		if (onShip) {
			try {
				const pose = passengerPose(gameState, move.x, move.z);
				if (pose && Number.isFinite(pose.y)) deckY = Math.max(SHIP_DECK_Y, pose.y + 0.08);
			} catch (_e) { /* the default deck height */ }
		}
		highlight.position.set(absPos.x, onShip ? deckY : 0.46, absPos.z);

		highlight.userData = { moveTarget: true, x: move.x, z: move.z, isCapture };
		highlight.add(new THREE.Mesh(hlCache.hitGeo, hlCache.hitMat));

		if (window.TWEEN) {
			const scaleData = { value: 1.0 };
			const tween = new TWEEN.Tween(scaleData)
				.to({ value: 1.12 }, 650)
				.easing(TWEEN.Easing.Quadratic.InOut)
				.yoyo(true)
				.repeat(Infinity)
				.onUpdate(() => { highlight.scale.set(scaleData.value, scaleData.value, 1); })
				.start();
			highlight.userData.tween = tween;
		}

		window.moveHighlightsGroup.add(highlight);
	});

	// Longships: mark the hull's second square the moves go through.
	try {
		addDeckMarkers(window.moveHighlightsGroup, validMoves, {
			THREE,
			toWorld: sq => translatePosition({ x: sq.x, z: sq.z }, gameState, true),
			// (each render profile's longship has its own deck height: read
			// it off the ship beside the square, as the rings above do)
			deckY: (x, z) => {
				for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
					if (!cellHasShip(cellItems(gameState, x + dx, z + dz))) continue;
					const pose = passengerPose(gameState, x + dx, z + dz);
					if (pose && Number.isFinite(pose.y)) return Math.max(SHIP_DECK_Y, pose.y + 0.08);
				}
				return SHIP_DECK_Y;
			},
		});
	} catch (_e) { /* markers are a hint only */ }
}

export function clearMoveHighlights() {
	if (!window.moveHighlightsGroup) return;

	while (window.moveHighlightsGroup.children.length > 0) {
		const highlight = window.moveHighlightsGroup.children[0];
		if (highlight?.userData?.tween && typeof highlight.userData.tween.stop === 'function') {
			try { highlight.userData.tween.stop(); } catch (_) {}
		}
		window.moveHighlightsGroup.remove(highlight);
	}
}

// A tap on the piece card deselects the piece (and so hides the card).
setCardTapHandler(() => clearChessSelection());

// In-page handle for playtests and debugging (as window.__tetchesShips):
// select a piece by id as a tap would. Client-side only; the server
// still judges every move.
if (typeof window !== 'undefined') {
	window.__tetchesChess = {
		select: (pieceId) => {
			const mesh = findChessPieceMeshById(pieceId);
			if (!mesh) return false;
			selectChessPiece(mesh);
			return true;
		},
		clear: () => clearChessSelection(),
	};
}

function findChessPieceMeshById(pieceId) {
	const scene = getScene();
	if (!scene || pieceId == null) return null;
	let found = null;
	scene.traverse(o => {
		if (!found && o.userData && o.userData.type === 'chessPiece' && String(o.userData.id) === String(pieceId)) found = o;
	});
	return found;
}

export function clearChessSelection() {
	const gameState = getGameState();

	if (gameState.selectedChessPiece) {
		try { clearSinglePieceHighlight(gameState.selectedChessPiece); } catch (_) {}
	}

	gameState.selectedChessPiece = null;
	gameState.selectedHoveredPlayer = null;
	gameState.validMoves = [];
	gameState.shipRefusedMoves = [];
	clearMoveHighlights();
	if (gameState.selectedShipId || window.sailLanesGroup) clearShipSelection();
	hideDetonateButton();
	try { setInfoCardPiece(null); } catch (_e) { /* card is non-critical */ }
	clearAdjacentClickGuard();
}

// ── Movement ────────────────────────────────────────────────────────────────

export function moveChessPieceToCell(x, z) {
	const gameState = getGameState();
	if (!gameState.selectedChessPiece || !gameState.validMoves) return;

	const isValidMove = gameState.validMoves.some(move => move.x === x && move.z === z);
	if (!isValidMove) return;

	const piece = gameState.selectedChessPiece;
	const pieceId = piece.userData.id || `piece_${Date.now()}`;
	const pieceData = {
		id: pieceId,
		type: piece.userData.pieceType || piece.userData.type,
		player: piece.userData.player,
		x: piece.userData.position?.x || 0,
		z: piece.userData.position?.z || 0
	};

	const originalX = pieceData.x;
	const originalZ = pieceData.z;
	gameState.processingMove = true;

	// Track the in-flight optimistic move so `updateChessPieces` doesn't
	// rip the moving mesh out from underneath us if a `game_update`
	// arrives while the tween is running. This was the root cause of
	// the user's "knight just disappeared" report — an enemy capture
	// landed mid-animation and the mesh was removed before the user
	// even saw it move.
	setInFlightMove(gameState, {
		pieceId,
		fromX: originalX,
		fromZ: originalZ,
		toX: x,
		toZ: z,
		startedAt: Date.now(),
	});

	clearMoveHighlights();

	animateChessPieceMove(piece, originalX, originalZ, x, z, () => {
		sendChessMoveToServer(pieceData, x, z, (success, responseData) => {
			gameState.processingMove = false;

			// Both a completed move and a committed king-threat ("check")
			// spend the player's chess move for this turn, so the follow-up
			// — advance to the tetris phase and spawn the next piece — is
			// identical. Factored out so the two success paths can't drift.
			const advanceToTetrisPhase = () => endChessMove(gameState);

			// Deferred king capture — the server started a "check" and the
			// attacker did NOT move (the king gets a grace window to
			// escape). Don't leave the attacker sitting on the king's
			// square as if it had captured (it would snap back when the
			// authoritative snapshot arrived, looking like a glitch). Glide
			// it back to where it really is; the on-board battle markers and
			// CHECK banner (driven by the `chess_check` broadcast in
			// checkAlert.js) make the clash obvious to both players.
			if (success && responseData && responseData.check) {
				clearChessSelection();
				animateChessPieceMove(piece, x, z, originalX, originalZ, () => {
					clearInFlightMove(gameState);
				});
				advanceToTetrisPhase();
				showTemporaryMessage(
					responseData.message
						? `Check! ${responseData.message}`
						: 'Check! Your piece has the enemy king pinned.',
					'success',
				);
				return;
			}

			if (success) {
				// (Viking set only: the piece set down; silent in standard)
				try { playSound('move'); } catch (_e) { /* sound is best-effort */ }
				clearChessSelection();
				updateGameStateAfterChessMove(pieceData, x, z);
				removeChessMeshesAtCell(x, z, pieceId);
				advanceToTetrisPhase();

				// IMPORTANT: do not clear `inFlightMove` here. The server
				// will broadcast a stale chessPieces snapshot for one or
				// two more ticks before catching up; if we drop the pin
				// now the smart-merge can't protect the optimistic
				// position and the piece flicks back to its source. The
				// PIN_SAFETY_MS timer in updateChessPieces releases it
				// after 2s as a safety net, and any incoming snapshot
				// that already has the piece at (x, z) is harmless.
				return;
			}

			// Rejected — the piece never actually moved, so the player
			// stays in "chess mode" with this piece still selected. The
			// rejection handler keeps the selection and re-shows the
			// valid-move rings for revertible failures (only `piece_gone`
			// drops the selection, because there's nothing left to move).
			handleChessMoveRejection({
				gameState,
				piece,
				pieceId,
				originalX,
				originalZ,
				attemptedX: x,
				attemptedZ: z,
				responseData,
			});
		});
	});
}

/**
 * Robust rejection handler — called when the server ack returns
 * `success: false`. Cleans up the optimistic state, surfaces a clear
 * message, and either reverts the visual or surrenders to the server
 * snapshot (when the piece is already gone). Centralised so the rules
 * are visible in one place instead of being scattered across the
 * promise chain.
 */
function handleChessMoveRejection({
	gameState, piece, pieceId, originalX, originalZ,
	attemptedX, attemptedZ, responseData,
}) {
	const reason = responseData?.reason || (responseData?.error === 'rate_limited' ? 'rate_limited' : null);
	const retryAfterMs = Number(responseData?.retryAfterMs || 0);

	// A rejected move never left the source square, so the player should
	// stay in "chess mode" with the same piece selected and ready to try a
	// different target. The selection itself is already intact (the move
	// callback no longer clears it up-front); we just re-draw the
	// valid-move rings that were cleared the moment the move was fired.
	const keepChessMode = () => {
		try {
			if (gameState.selectedChessPiece && Array.isArray(gameState.validMoves) && gameState.validMoves.length) {
				highlightValidMoves(gameState.validMoves);
			}
		} catch (_) { /* highlight is non-critical */ }
	};

	if (reason === 'rate_limited') {
		// Rate-limited rejections still hold the piece at the destination
		// briefly while the user reads the warning; we revert *and* clear
		// the in-flight pin so the next legitimate move starts clean.
		animateChessPieceMove(piece, attemptedX, attemptedZ, originalX, originalZ, () => {
			clearInFlightMove(gameState);
		});
		const seconds = retryAfterMs > 0 ? Math.max(0.1, Math.ceil(retryAfterMs / 100) / 10) : null;
		showTemporaryMessage(
			seconds ? `Too fast. Try again in ${seconds}s.` : 'Too fast. Please wait a moment.',
			'error',
		);
		keepChessMode();
		return;
	}

	const pieceIsStillKnown = Array.isArray(gameState?.chessPieces)
		&& gameState.chessPieces.some(p => p && String(p.id) === String(pieceId));

	if (reason === 'piece_gone' || !pieceIsStillKnown) {
		// The piece has been removed from world.chessPieces server-side
		// (captured or decayed) — there's nothing to revert to. Drop the
		// optimistic mesh by clearing the in-flight pin and letting
		// updateChessPieces sync to the canonical server state.
		clearInFlightMove(gameState);
		gameState._forceUpdate = true;
		// Nothing left to move — drop out of chess mode rather than leaving
		// a dangling selection on a piece that no longer exists.
		clearChessSelection();
		try { showToastMessage(
			'That piece was already gone — the board has been refreshed.',
			{ variant: 'alert', duration: 4500 },
		); } catch (_) { /* toast best-effort */ }
		return;
	}

	if (reason === 'desync_repaired' || reason === 'destination_missing') {
		// Server has restored the source cell or removed the target
		// from under us; revert visually and force a fresh board so
		// the user's next click isn't against the stale highlight.
		animateChessPieceMove(piece, attemptedX, attemptedZ, originalX, originalZ, () => {
			clearInFlightMove(gameState);
			gameState._forceUpdate = true;
		});
		// Viking battles: the "square" was a longship that sailed on.
		const shipTarget = (gameState.validMoves || []).find(
			m => m && m.ship && m.x === attemptedX && m.z === attemptedZ,
		);
		const message = reason === 'destination_missing'
			? (shipTarget
				? 'That longship sailed off before you reached it. Pick another target.'
				: 'That square is gone — board refreshed. Please pick a different target.')
			: (responseData?.error || 'Move could not be applied — please try again.');
		try { showToastMessage(message, { duration: 4500 }); } catch (_) { /* toast best-effort */ }
		keepChessMode();
		return;
	}

	// Generic validation failure — revert in place.
	animateChessPieceMove(piece, attemptedX, attemptedZ, originalX, originalZ, () => {
		clearInFlightMove(gameState);
	});
	// The server is freezing for a restart (server/world/freeze.js): the
	// ice banner says so, and the move can be made again after the thaw.
	if (reason === 'frozen' || responseData?.error === 'frozen') {
		keepChessMode();
		return;
	}
	// Translate stable reason codes into friendly toasts so the user
	// has some idea WHY a move was refused beyond the catch-all
	// "Invalid chess move". The same reasons are also recorded in the
	// Recent Activity panel server-side.
	const reasonToText = {
		bad_geometry: 'That square isn\'t reachable for this piece.',
		path_blocked: 'Path is blocked by another piece.',
		path_off_board: 'Path passes through empty space.',
		friendly_blocker: 'That square has one of your own pieces.',
		same_square: 'Cannot move to the same square.',
		not_your_piece: 'That piece belongs to someone else.',
		paused: 'You are paused — press Resume to play.',
		awaiting_promotion: 'That pawn is frozen — deploy a captured piece or skip.',
		attacker_locked: 'That piece is committed to the check — wait for the defender.',
		check_not_escaped: 'Your king is still threatened — pick a move that escapes.',
		king_in_check: 'That king is already in check — wait for it to resolve.',
		// Viking battles: longship refusals (server/battle/shipRules.js).
		cannot_board: SHIP_REFUSAL_TEXT.cannot_board,
		ship_rowing: SHIP_REFUSAL_TEXT.ship_rowing,
		ship_not_moored: SHIP_REFUSAL_TEXT.ship_not_moored,
		aboard_no_king_attack: SHIP_REFUSAL_TEXT.aboard_no_king_attack,
		ship_to_ship: SHIP_REFUSAL_TEXT.ship_to_ship,
		path_blocked_by_ship: SHIP_REFUSAL_TEXT.path_blocked_by_ship,
	};
	// A fair chance to answer (server/world/captureShield.js): the
	// server's own words carry the seconds left.
	const shielded = (reason === 'sheltered' || reason === 'reply_turn') && responseData?.error;
	// The connection went with the move in flight (no reply came), or
	// was already down: said in the reconnect notice's words, so the two
	// show as one. A refusal the server did send is never this.
	const offline = responseData?.transport === true
		|| (!reason && /not connected/i.test(String(responseData?.error || '')));
	const friendly = shielded ? responseData.error
		: offline ? CONNECTION_LOST_TEXT
			: (reason && reasonToText[reason]);
	const errorMessage = friendly
		|| (responseData?.error ? `Move failed: ${responseData.error}` : 'Move failed. Please try again.');
	showTemporaryMessage(errorMessage, 'error');
	keepChessMode();
}

export function animateChessPieceMove(piece, _fromX, _fromZ, toX, toZ, onComplete) {
	const gameState = getGameState();

	if (!piece || !window.TWEEN) {
		updatePiecePosition(piece, toX, toZ);
		if (onComplete) onComplete();
		return;
	}

	const endAbs = translatePosition({ x: toX, z: toZ }, gameState, true);
	// Viking longships: stepping aboard lands on the deck down on the
	// sea, stepping ashore climbs back up to land height. Null / false
	// everywhere else, so every other move hops exactly as before.
	let deck = null;
	try { deck = passengerPose(gameState, toX, toZ); } catch (_e) { deck = null; }
	const restY = deck ? deck.y : (piece.userData?.aboard ? 0.5 : piece.position.y);
	const endX = deck ? deck.x : endAbs.x;
	const endZ = deck ? deck.z : endAbs.z;
	const startPos = { x: piece.position.x, y: piece.position.y, z: piece.position.z };
	const endPos = { x: endX, y: Math.max(piece.position.y, restY) + 0.6, z: endZ };
	const finalPos = { x: endX, y: restY, z: endZ };

	const duration = 500;
	// The ship renderer carries whatever stands on its square each frame;
	// let this hop fly (on or off the deck) until it lands.
	const shipHop = !!(deck || piece.userData?.aboard);
	if (shipHop && piece.userData) piece.userData.hopUntil = Date.now() + duration + 400;

	const upTween = new TWEEN.Tween(startPos)
		.to(endPos, duration / 2)
		.easing(TWEEN.Easing.Quadratic.Out)
		.onUpdate(() => { piece.position.set(startPos.x, startPos.y, startPos.z); });

	const downTween = new TWEEN.Tween(endPos)
		.to(finalPos, duration / 2)
		.easing(TWEEN.Easing.Bounce.Out)
		.onUpdate(() => { piece.position.set(endPos.x, endPos.y, endPos.z); })
		.onComplete(() => {
			if (piece.userData) piece.userData.position = { x: toX, z: toZ };
			if (shipHop && piece.userData) piece.userData.hopUntil = 0;
			if (onComplete) onComplete();
		});

	// Thaw the mesh so the per-frame tween writes render (the static-
	// pieces optimisation may have frozen it). The reconciler / settle
	// re-freezes once the move lands.
	setPieceMatrixStatic(piece, false);
	upTween.chain(downTween);
	upTween.start();
}

export function updatePiecePosition(piece, x, z) {
	if (!piece) return;
	const gameState = getGameState();
	const abs = translatePosition({ x, z }, gameState, true);
	piece.position.set(abs.x, piece.position.y, abs.z);
	// The piece may be frozen by the static-pieces optimisation; re-bake
	// so this snap actually renders. The reconciler re-freezes on its
	// next pass at the canonical cell.
	bakePieceMatrixIfStatic(piece);
	if (piece.userData) piece.userData.position = { x, z };
}

function sendChessMoveToServer(piece, toX, toZ, callback) {
	if (!NetworkManager || typeof NetworkManager.submitChessMove !== 'function') {
		callback(false, { error: 'Network manager not available' });
		return;
	}

	const moveData = { pieceId: piece.id, targetPosition: { x: toX, z: toZ } };

	NetworkManager.submitChessMove(moveData)
		.then(data => callback(true, data))
		.catch(error => {
			console.error('Error sending chess move:', error);
			const retryAfterMs = error?.retryAfterMs || error?.details?.retryAfterMs;
			callback(false, {
				error: error?.message || String(error),
				reason: error?.reason,
				transport: error?.transport === true,
				retryAfterMs
			});
		});
}

function updateGameStateAfterChessMove(piece, toX, toZ) {
	const gameState = getGameState();

	if (gameState.chessPieces && Array.isArray(gameState.chessPieces)) {
		gameState.chessPieces = gameState.chessPieces.filter(p => {
			if (!p || String(p.id) === String(piece.id)) return true;
			const pos = p.position;
			if (!pos) return true;
			return !(Number(pos.x) === Number(toX) && Number(pos.z) === Number(toZ));
		});
		const idx = gameState.chessPieces.findIndex(p => p && p.id === piece.id);
		if (idx >= 0 && gameState.chessPieces[idx]?.position) {
			gameState.chessPieces[idx].position.x = toX;
			gameState.chessPieces[idx].position.z = toZ;
			// Stamp the optimistic move so the smart-merge in
			// gameState.update() keeps this local position until the
			// server's chessPieces snapshot catches up. See the
			// docblock on `mergeChessPieces`.
			gameState.chessPieces[idx].clientMovedAt = Date.now();
		}
	}

	gameState.moveCount = (typeof gameState.moveCount === 'number') ? gameState.moveCount + 1 : 1;
}

// ── Pawn detonation ─────────────────────────────────────────────────────────

let activeDetonationCountdown = null;

function isOnlyRemainingPiece(pieceId, playerId) {
	const gameState = getGameState();
	const pieces = Array.isArray(gameState?.chessPieces) ? gameState.chessPieces : [];
	const ownPieces = pieces.filter(
		p => p && String(p.player) === String(playerId)
	);
	return ownPieces.length === 1 && String(ownPieces[0]?.id) === String(pieceId);
}

function showDetonateButton(piece) {
	hideDetonateButton();
	const btn = document.createElement('button');
	btn.id = 'pawn-detonate-btn';

	Object.assign(btn.style, {
		padding: '8px 12px',
		background: 'rgba(220,50,50,0.9)', color: '#fff',
		border: '2px solid #ff6666', borderRadius: '6px',
		fontSize: '13px', fontWeight: 'bold', cursor: 'pointer',
		boxShadow: '0 0 12px rgba(255,50,50,0.6)',
		fontFamily: 'serif', letterSpacing: '1px',
		textTransform: 'uppercase',
		pointerEvents: 'auto',
	});
	const pieceType = String(piece?.userData?.pieceType || piece?.userData?.type || '').toUpperCase();
	btn.textContent = pieceType === 'KING' ? 'Detonate King' : 'Detonate Pawn';
	btn.addEventListener('click', () => {
		const id = piece.userData.id;
		if (!id) return;
		hideDetonateButton();
		clearChessSelection();
		requestPawnDetonation(id);
	});
	const stack = ensureActionStack();
	positionUnderNextPiece(stack);
	stack.appendChild(btn);
}

function hideDetonateButton() {
	const existing = document.getElementById('pawn-detonate-btn');
	if (existing) existing.remove();
}

function requestPawnDetonation(pieceId) {
	if (!NetworkManager || typeof NetworkManager.detonatePawn !== 'function') {
		showTemporaryMessage('Detonation unavailable.', 'error');
		return;
	}
	if (activeDetonationCountdown) return;

	const pieceMesh = findChessPieceMeshAt(
		...(function () {
			const gameState = getGameState();
			const cp = (gameState.chessPieces || []).find(p => p && p.id === pieceId);
			return cp ? [cp.position.x, cp.position.z] : [null, null];
		})()
	);

	activeDetonationCountdown = runDetonationCountdown(pieceMesh, {
		onComplete: () => {
			activeDetonationCountdown = null;
			NetworkManager.detonatePawn(pieceId)
				.then(result => {
					if (result && result.success) {
						runDetonationExplosion(pieceMesh);
						const gameState = getGameState();
						const piecePos = pieceMesh?.userData?.position
							? { ...pieceMesh.userData.position }
							: null;
						if (Array.isArray(gameState?.chessPieces)) {
							gameState.chessPieces = gameState.chessPieces.filter(
								p => p && String(p.id) !== String(pieceId)
							);
						}
						if (piecePos && gameState?.board?.cells) {
							delete gameState.board.cells[`${piecePos.x},${piecePos.z}`];
						}
						if (pieceMesh?.parent) {
							pieceMesh.parent.remove(pieceMesh);
						}
						if (typeof window.updateBoardVisuals === 'function') {
							window.updateBoardVisuals();
						}
						clearChessSelection();
						
						if (result.endedGame || String(result.pieceType || '').toUpperCase() === 'KING') {
							showTemporaryMessage('King detonated - your territory has collapsed.', 'info');
							updateGameStatusDisplay();
							return;
						}
						
						gameState.turnPhase = 'tetris';
						updateGameStatusDisplay();
						if (!gameState.currentTetromino) {
							const spawned = tetrominoModule.initializeNextTetromino(gameState);
							if (spawned) {
								gameState.currentTetromino = spawned;
								gameState.currentTetromino.heightAboveBoard = gameState.TETROMINO_START_HEIGHT;
								tetrominoModule.renderTetromino(gameState);
							}
						}
					} else {
						showTemporaryMessage(result?.error || 'Detonation failed.', 'error');
					}
				})
				.catch(err => {
					console.error('Piece detonation error:', err);
					showTemporaryMessage('Detonation failed.', 'error');
				});
		},
		onCancel: () => {
			activeDetonationCountdown = null;
			showTemporaryMessage('Detonation cancelled.', 'info');
			if (pieceMesh?.userData?.player !== undefined) {
				selectChessPiece(pieceMesh);
			}
		}
	});
}

/**
 * Lemmings-style pawn detonation countdown.
 * Turns the pawn top green, shows a 5..1 countdown, then "Oh no!"
 */
function runDetonationCountdown(pieceMesh, onComplete) {
	const THREE = getTHREE();
	const gameState = getGameState();
	const callbacks = (typeof onComplete === 'object' && onComplete !== null) ? onComplete : { onComplete };
	if (!THREE || !pieceMesh) {
		if (typeof callbacks.onComplete === 'function') callbacks.onComplete();
		return null;
	}

	let timeoutId = null;
	let finished = false;

	const greenMat = new THREE.MeshBasicMaterial({ color: 0x44FF44 });
	const topParts = [];
	pieceMesh.traverse(child => {
		if (child.isMesh && child.position && child.position.y > 0.3 &&
			child.name !== 'raycast-hitbox' && child.name !== 'hover-highlight' &&
			child.name !== 'selected-highlight' && child.name !== 'selected-indicator') {
			topParts.push({ mesh: child, origMat: child.material });
			child.material = greenMat;
		}
	});

	const labelCanvas = document.createElement('canvas');
	labelCanvas.width = 256;
	labelCanvas.height = 128;
	const ctx = labelCanvas.getContext('2d');
	const texture = new THREE.CanvasTexture(labelCanvas);
	const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false });
	const sprite = new THREE.Sprite(spriteMat);
	sprite.scale.set(1.9, 0.95, 1);
	sprite.position.y = 1.85;
	sprite.name = 'detonation-label';
	pieceMesh.add(sprite);

	// Cancel goes where the Detonate button was (the turn-action stack
	// under Next piece), so the thumb that pressed Detonate finds it in
	// the same spot. At the bottom of a phone screen, toasts and the piece
	// card were drawn over it. While it shows, the stack sits above every
	// message and tip.
	const cancelBtn = document.createElement('button');
	cancelBtn.id = 'pawn-detonate-cancel-btn';
	cancelBtn.type = 'button';
	Object.assign(cancelBtn.style, {
		padding: '10px 12px',
		minHeight: '44px',
		background: 'rgba(20,20,20,0.92)',
		color: '#fff',
		border: '2px solid #55ff55',
		borderRadius: '6px',
		fontSize: '14px',
		fontWeight: 'bold',
		cursor: 'pointer',
		boxShadow: '0 0 12px rgba(85,255,85,0.5)',
		fontFamily: 'serif',
		letterSpacing: '1px',
		textTransform: 'uppercase',
		pointerEvents: 'auto',
	});
	cancelBtn.textContent = 'Cancel Detonation';
	const actionStack = ensureActionStack();
	positionUnderNextPiece(actionStack);
	const stackZ = actionStack.style.zIndex;
	actionStack.style.zIndex = '12700';
	actionStack.prepend(cancelBtn);

	function cleanupVisuals() {
		if (finished) return;
		finished = true;
		if (timeoutId) {
			clearTimeout(timeoutId);
			timeoutId = null;
		}
		try {
			pieceMesh.remove(sprite);
		} catch (_) { /* ignore */ }
		try {
			spriteMat.dispose();
			texture.dispose();
		} catch (_) { /* ignore */ }
		for (const p of topParts) p.mesh.material = p.origMat;
		greenMat.dispose();
		const existingCancel = document.getElementById('pawn-detonate-cancel-btn');
		if (existingCancel) existingCancel.remove();
		actionStack.style.zIndex = stackZ;
	}

	function drawLabel(text) {
		ctx.clearRect(0, 0, 256, 128);
		const isRetro = gameState.retroMode || gameState.renderProfile === 'retro';
		const isCute = gameState.lowQuality || gameState.renderProfile === 'cute';
		const isOhNo = text.toLowerCase().includes('oh');
		const fontSize = isOhNo ? 54 : 84;
		ctx.font = (isRetro || isCute)
			? `bold ${fontSize}px monospace`
			: `bold ${fontSize}px Arial`;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.strokeStyle = '#000000';
		ctx.lineWidth = 8;
		ctx.strokeText(text, 128, 64);
		ctx.fillStyle = '#FFFFFF';
		ctx.fillText(text, 128, 64);
		texture.needsUpdate = true;
	}

	const steps = ['5', '4', '3', '2', '1', 'Oh no!'];
	let step = 0;

	const cancel = () => {
		cleanupVisuals();
		if (typeof callbacks.onCancel === 'function') callbacks.onCancel();
	};
	cancelBtn.addEventListener('click', cancel);

	function tick() {
		if (finished) return;
		if (step >= steps.length) {
			cleanupVisuals();
			if (typeof callbacks.onComplete === 'function') callbacks.onComplete();
			return;
		}
		drawLabel(steps[step]);
		step++;
		timeoutId = setTimeout(tick, step <= 5 ? 650 : 900);
	}
	tick();
	return { cancel };
}

/**
 * Explosion particle effect after pawn detonation.
 */
function runDetonationExplosion(pieceMesh) {
	const THREE = getTHREE();
	const gameState = getGameState();
	if (!THREE || !pieceMesh) return;

	let targetScene;
	if (gameState && gameState.scene) targetScene = gameState.scene;
	else return;

	const worldPos = new THREE.Vector3();
	pieceMesh.getWorldPosition(worldPos);

	const isRetro = gameState.retroMode || gameState.renderProfile === 'retro';
	const isCute = gameState.lowQuality || gameState.renderProfile === 'cute';

	const particleCount = isRetro ? 8 : (isCute ? 12 : 24);
	const particleGroup = new THREE.Group();
	targetScene.add(particleGroup);

	const colours = [0xFF4400, 0xFFAA00, 0xFFFF00, 0xFF0000];

	for (let i = 0; i < particleCount; i++) {
		const size = isRetro ? 0.2 : (Math.random() * 0.15 + 0.05);
		const geometry = isCute
			? new THREE.BoxGeometry(size, size, size)
			: new THREE.SphereGeometry(size, 6, 6);
		const material = new THREE.MeshBasicMaterial({
			color: colours[Math.floor(Math.random() * colours.length)],
			transparent: true, opacity: 0.9
		});
		const p = new THREE.Mesh(geometry, material);
		const angle = Math.random() * Math.PI * 2;
		const speed = Math.random() * 0.2 + 0.08;
		p.position.copy(worldPos);
		p.position.y += 0.5;
		p.userData.velocity = {
			x: Math.cos(angle) * speed,
			y: Math.random() * 0.35 + 0.15,
			z: Math.sin(angle) * speed
		};
		particleGroup.add(p);
	}

	let frame = 0;
	const animate = () => {
		frame++;
		for (const p of particleGroup.children) {
			p.position.x += p.userData.velocity.x;
			p.position.y += p.userData.velocity.y;
			p.position.z += p.userData.velocity.z;
			p.userData.velocity.y -= 0.015;
			if (p.material) p.material.opacity = Math.max(0, 0.9 - frame / 25);
		}
		if (frame < 25) {
			requestAnimationFrame(animate);
		} else {
			targetScene.remove(particleGroup);
			for (const p of particleGroup.children) {
				if (p.geometry) p.geometry.dispose();
				if (p.material) p.material.dispose();
			}
		}
	};
	animate();
}

// ── Info popups ─────────────────────────────────────────────────────────────

/**
 * "your" / "Hans’s" / "a rival’s" for a player id. A raw id never goes
 * on screen (it is a UUID).
 */
function capitalise(text) {
	return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function ownerLabel(gameState, playerId) {
	if (playerId == null || playerId === '') return 'unclaimed';
	if (gameState?.localPlayerId != null && String(playerId) === String(gameState.localPlayerId)) return 'your';
	let saved = null;
	try { saved = localStorage.getItem('playerName'); } catch (_e) { saved = null; }
	const name = displayNameOf(gameState?.players, playerId, { localId: gameState?.localPlayerId, localName: saved });
	if (!name) return 'a rival’s';
	return /s$/i.test(name) ? `${name}’` : `${name}’s`;
}

function describeCellContents(cellData, gameState) {
	if (!cellData) return 'Empty cell';
	const items = Array.isArray(cellData) ? cellData : [cellData];
	const parts = [];
	for (const item of items) {
		if (!item || !item.type) continue;
		if (item.type === 'tetromino' && item.fromHomeZone) {
			parts.push(`${ownerLabel(gameState, item.player)} old home ground`);
		} else if (item.type === 'tetromino') {
			parts.push(`${ownerLabel(gameState, item.player)} land`);
		} else if (item.type === 'chess') {
			parts.push(`chess marker: ${item.pieceType || 'piece'}`);
		} else if (item.type === 'home') {
			parts.push(`${ownerLabel(gameState, item.player)} home zone`);
		} else {
			parts.push(item.type);
		}
	}
	if (!parts.length) return 'Unknown cell contents';
	const text = parts.join(', ');
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export function showCellInfo(cellMesh) {
	if (!cellMesh?.userData?.position) return;
	const { x, z } = cellMesh.userData.position;
	const gameState = getGameState();
	const key = `${x},${z}`;
	const cellData = gameState?.board?.cells?.[key] || cellMesh.userData.data;
	const summary = describeCellContents(cellData, gameState);
	const piece = Array.isArray(gameState?.chessPieces)
		? gameState.chessPieces.find(p => p?.position?.x === x && p?.position?.z === z)
		: null;
	const pieceLine = piece
		? ` ${capitalise(`${ownerLabel(gameState, piece.player)} ${String(piece.type || 'piece').toLowerCase()}`)}.`
		: '';
	showToastMessage(`${placeLabel(x, z, gameState) || `(${x}, ${z})`}: ${summary}.${pieceLine}`, { duration: 5000 });

	// Sponsored cell — surface the ad popup. This is the only place
	// in the UI that opens the ad now; the auto-show on placement
	// (and the floating banner) were removed because the user asked
	// the ad box to "only show when clicked".
	const sponsor = cellMesh.userData?.sponsor;
	if (sponsor && sponsor.id) {
		displaySponsorInfo({
			id: sponsor.id,
			name: sponsor.name,
			image: sponsor.adImage || sponsor.image,
			adText: sponsor.adText,
			adUrl: sponsor.adLink || sponsor.adUrl,
		});
	}
}

/**
 * Raycast the board in any turn phase and show cell details (tetris or chess).
 */
export function inspectCellAtMouse(mouse) {
	const raycaster = getRaycaster();
	const camera = getCamera();
	const boardGroup = getBoardGroup();
	if (!raycaster || !camera || !boardGroup || !mouse) return false;
	raycaster.setFromCamera(mouse, camera);
	const hits = raycaster.intersectObject(boardGroup, true);
	for (const hit of hits) {
		let obj = hit.object;
		while (obj && obj.userData?.type !== 'cell') obj = obj.parent;
		if (obj?.userData?.type === 'cell') {
			showCellInfo(obj);
			return true;
		}
	}
	return false;
}

export function showPieceInfo(piece) {
	if (!piece || !piece.userData) return;
	const gameState = getGameState();
	highlightSinglePiece(piece);
	gameState.selectedHoveredPlayer = piece.userData.player;
	updateUnifiedPlayerBar(gameState);
	showPieceInfoPopup(piece);
}

export function showPieceInfoPopup(piece) {
	const pieceType = piece.userData.pieceType || piece.userData.type;
	const piecePlayer = piece.userData.player;
	const gameState = getGameState();

	if (!_pieceInfoPopup) _pieceInfoPopup = document.getElementById('piece-info-popup');
	let popup = _pieceInfoPopup;
	if (!popup) {
		popup = document.createElement('div');
		popup.id = 'piece-info-popup';
		_pieceInfoPopup = popup;
		Object.assign(popup.style, {
			position: 'absolute', padding: '10px',
			background: 'rgba(0,0,0,0.8)', color: 'white',
			borderRadius: '5px', zIndex: '1000',
			pointerEvents: 'none', boxShadow: '0 0 10px rgba(0,0,0,0.5)',
			transition: 'opacity 0.3s', fontFamily: 'Arial, sans-serif'
		});
		document.body.appendChild(popup);
	}

	const position = piece.userData.position || { x: '?', z: '?' };
	popup.innerHTML = `
		<div style="font-weight:bold;margin-bottom:5px;">${pieceType ? pieceType.toUpperCase() : 'UNKNOWN'}</div>
		<div>Player: ${piecePlayer}</div>
		<div>Position: [${position.x}, ${position.z}]</div>
	`;

	popup.style.transform = '';
	const mouse = getMouse();
	if (mouse && mouse.clientX != null && mouse.clientY != null) {
		popup.style.left = `${mouse.clientX + 15}px`;
		popup.style.top = `${mouse.clientY + 15}px`;
	} else {
		popup.style.left = '50%';
		popup.style.top = '50%';
		popup.style.transform = 'translate(-50%, -50%)';
	}

	popup.style.opacity = '1';

	if (window.popupTimeout) clearTimeout(window.popupTimeout);
	window.popupTimeout = setTimeout(() => {
		popup.style.opacity = '0';
		if (!gameState.selectedChessPiece ||
			(gameState.selectedChessPiece.userData.player !== piecePlayer)) {
			setTimeout(() => {
				gameState.selectedHoveredPlayer = null;
				updateUnifiedPlayerBar(gameState);
			}, 300);
		}
	}, 3000);
}

// ── Temporary messages ──────────────────────────────────────────────────────

/**
 * A short message after a chess action. It goes through the toasts, the
 * one place messages appear (it used to be its own box at the bottom
 * centre, where it sat on top of other things).
 */
export function showTemporaryMessage(message, type = 'info') {
	const variant = type === 'error' ? 'alert' : (type === 'success' ? 'success' : 'info');
	showToastMessage(scrubIds(message), { duration: 3000, variant });
}

/**
 * The chess move is spent (a piece moved, a check was committed, or a
 * longship sailed): hand over to the tetris phase and deal the next piece.
 */
export function endChessMove(gameState) {
	if (!gameState) return;
	gameState._forceUpdate = true;
	gameState.turnPhase = 'tetris';
	cancelSkipChessTimer();
	updateGameStatusDisplay();
	updateNextPieceHint(gameState);

	if (!gameState.currentTetromino) {
		const spawned = tetrominoModule.initializeNextTetromino(gameState);
		if (spawned) {
			gameState.currentTetromino = spawned;
			gameState.currentTetromino.heightAboveBoard = gameState.TETROMINO_START_HEIGHT;
			tetrominoModule.renderTetromino(gameState);
		}
	}
}
