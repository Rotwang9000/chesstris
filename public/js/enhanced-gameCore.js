/**
 * Enhanced Game Core Module
 *
 * Central coordinator for game initialisation, state management, and
 * network event wiring. Delegates rendering, input, chess interaction,
 * UI overlays, and the animation loop to dedicated modules.
 */

// ── Foundation ──────────────────────────────────────────────────────────────

import gameState, { reset, update } from './utils/gameState.js';
import {
	getTHREE, setTHREE, getGameState,
	getScene, setScene, getCamera, setCamera,
	getRenderer, setRenderer, getControls, setControls,
	getContainerElement, setContainerElement,
	getGameContainer, setGameContainer,
	getBoardGroup, setBoardGroup,
	getTetrominoGroup, setTetrominoGroup,
	getChessPiecesGroup, setChessPiecesGroup,
	setRaycaster, setMouse,
	getPlayerColors,
} from './gameContext.js';

// ── Extracted modules ───────────────────────────────────────────────────────

import { createRendererWithFallback } from './rendererManager.js';
import { setupInputHandlers, setTetrisPhaseClickHandler, setAxisHelpersVisibilityHandler } from './inputManager.js';
import { startGameLoop, resetTetrisLastFallTime, setUpdateBoardVisuals } from './gameLoop.js';
import { setupNetworkEvents as installNetworkEvents } from './enhanced-gameCore/networkEvents.js';
import { showWebglUnavailableOverlay } from './enhanced-gameCore/webglOverlay.js';
import { createLabeledAxisHelpers } from './enhanced-gameCore/axisHelpers.js';
import { showGameOverPulseOverlay } from './enhanced-gameCore/gameOverOverlay.js';
import { syncDealtPieces } from './tetromino/dealer.js';
import { initializeOrbitControls } from './enhanced-gameCore/orbitControls.js';

// ── Existing dependencies ───────────────────────────────────────────────────

import * as sceneModule from './scene.js';
import * as tetrominoModule from './tetromino.js';
import { boardFunctions } from './boardFunctions.js';
import { createUnifiedPlayerBar } from './unifiedPlayerBar.js';
import * as NetworkManager from './utils/networkManager.js';
import { showToastMessage } from './showToastMessage.js';
import { createNetworkStatusDisplay } from './createNetworkStatusDisplay.js';
import {
	createLoadingIndicator, hideAllLoadingElements,
	showErrorMessage, hideError,
	updateGameStatusDisplay,
	showTutorialMessage
} from './createLoadingIndicator.js';
import { resetCameraForGameplay, moveToPlayerZone, bringPendingTetrominoIntoView, setCameraToOverview as setCameraToOverviewExtracted, flyToPosition } from './setupCamera.js';
import { initCameraControlsHelp } from './cameraControlsHelp.js';
import { setChessPiecesGroup as setWingsChessGroup } from './wingAnimations.js';
import { preserveCentreMarker, translatePosition } from './centreBoardMarker.js';
import { updateChessPieces } from './updateChessPieces.js';
import { refreshSponsoredCells } from './sponsoredCells.js';
import chessPieceCreator from './chessPieceCreator.js';
import {
	setChessPiecesGroup as setPieceHighlightGroup,
	highlightPlayerPieces, removePlayerPiecesHighlight,
	highlightCurrentPlayerPieces
} from './pieceHighlightManager.js';
import * as animationsModule from './animations.js';
import { clearChessSelection } from './chessInteraction.js';
import { cancelSkipChessTimer, cancelSkipDropTimer } from './skipChessButton.js';
import { dropPieceInHand } from './battle/pieceInHand.js';
import { isTouchPrimary } from './utils/inputMode.js';
import { vikingActive } from './edition.js';

// ── Backward-compatible re-exports ──────────────────────────────────────────

export { getTHREE, getGameState } from './gameContext.js';
export const PLAYER_COLORS = getPlayerColors();

// ── Local state ─────────────────────────────────────────────────────────────

let uiButtons = {};

let _axisHelpersCtrl = null;

// True once the player has actually entered the world (clicked the welcome
// modal's "Enter shared world", or a mode-switch resume). This is the gate
// for the welcome modal and the idempotency guard for `startPlayingGame`.
// It is deliberately NOT keyed off `gameState.inProgress`/`gameStarted`,
// because a server `game_update` flips those true as soon as board data
// arrives — which previously let a fast join skip the welcome modal (or
// start the game underneath it).
let worldEntered = false;

// Async gate the app shell registers so the server-side `join_game`
// only happens when the player actually enters (welcome modal PLAY
// button) rather than silently at page load. Resolves true on success.
let worldJoinGate = null;

export function setWorldJoinGate(gateFn) {
	worldJoinGate = typeof gateFn === 'function' ? gateFn : null;
}

/** Has the player entered the shared world (kingdom created/joined)? */
export function isWorldEntered() {
	return worldEntered;
}

// ── Phase switching (used by createLoadingIndicator & inputManager) ─────────

export function handleTetrisPhaseClick() {
	try {
		clearChessSelection();
		gameState.turnPhase = 'tetris';
		if (!gameState.currentTetromino && typeof tetrominoModule.initializeNextTetromino === 'function') {
			gameState.currentTetromino = tetrominoModule.initializeNextTetromino(gameState);
		}
		if (gameState.currentTetromino && typeof tetrominoModule.renderTetromino === 'function') {
			tetrominoModule.renderTetromino(gameState);
		}
		updateGameStatusDisplay(gameState);
		return true;
	} catch (error) {
		console.error('handleTetrisPhaseClick failed:', error);
		return false;
	}
}

export function handleChessPhaseClick() {
	try {
		gameState.turnPhase = 'chess';
		updateGameStatusDisplay(gameState);
		return true;
	} catch (error) {
		console.error('handleChessPhaseClick failed:', error);
		return false;
	}
}

// ── Initialisation ──────────────────────────────────────────────────────────

export function initGame(container, options = {}) {
	console.log("Initialising Tetches game...");

	try {
		let THREE = getTHREE();
		if (!THREE && window.THREE) {
			setTHREE(window.THREE);
			THREE = window.THREE;
		}

		const loadingIndicator = createLoadingIndicator();
		console.log("Loading indicator created");

		const isDevMode = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
		if (isDevMode) {
			console.log("Development mode detected: enabling debug features");
			gameState.debugMode = true;
		}

		reset();
		if (isDevMode) gameState.debugMode = true;

		const requestedProfile = options && typeof options === 'object' ? options.renderProfile : null;
		gameState.renderProfile = (['cute', 'normal', 'retro'].includes(requestedProfile))
			? requestedProfile
			: (gameState.renderProfile || 'normal');
		gameState.lowQuality = gameState.renderProfile === 'cute';
		gameState.retroMode = gameState.renderProfile === 'retro';

		window.gameState = gameState;
		exposeHighlightFunctionsGlobally();

		if (!container) {
			container = document.getElementById('game-container');
			if (!container) {
				container = document.createElement('div');
				container.id = 'game-container';
				document.body.appendChild(container);
			}
		} else if (!(container instanceof HTMLElement)) {
			container = document.getElementById('game-container');
			if (!container) {
				container = document.createElement('div');
				container.id = 'game-container';
				document.body.appendChild(container);
			}
		}

		setContainerElement(container);
		setGameContainer(container);

		const containerWidth = container.clientWidth || window.innerWidth;
		const containerHeight = container.clientHeight || window.innerHeight;

		if (!THREE) throw new Error("THREE.js is not initialised");

		chessPieceCreator.initMaterials();

		const scene = new THREE.Scene();
		scene.background = new THREE.Color(0xAFE9FF);
		scene.fog = new THREE.Fog(0xC5F0FF, 60, 150);
		setScene(scene);

		// Near plane at 1.0, not the reflexive 0.1. Depth-buffer precision
		// is dominated by the near plane, and mobile/tablet GPUs often hand
		// out a 16-bit depth buffer where a 0.1 near plane leaves coplanar
		// surfaces (the sea at y=-0.50 vs the foam discs at y=-0.45 under
		// every cell) inside the same depth bucket — they then z-fight and
		// shimmer as the camera orbits. Orbit `minDistance` is 8, so
		// nothing the player can look at ever gets within 1 unit of the
		// camera and nothing is clipped by the change.
		const camera = new THREE.PerspectiveCamera(50, containerWidth / containerHeight, 1, 1000);
		camera.position.set(20, 25, 20);
		camera.lookAt(0, 0, 0);
		setCamera(camera);

		const isCute = gameState.renderProfile === 'cute';
		const rendererResult = createRendererWithFallback(isCute, containerWidth, containerHeight);
		const renderer = rendererResult.renderer;
		setRenderer(renderer);
		if (rendererResult.strategy !== 'primary') {
			console.warn(`Renderer fallback mode active: ${rendererResult.strategy}`);
		}

		const containerElement = getContainerElement();
		while (containerElement.firstChild) containerElement.removeChild(containerElement.firstChild);
		containerElement.appendChild(renderer.domElement);

		try {
			if (!renderer.domElement.id) renderer.domElement.id = 'game-canvas';
			renderer.domElement.__renderer = renderer;
			renderer.domElement.setAttribute('role', 'img');
			renderer.domElement.setAttribute('aria-label', 'Tetches game board');
			renderer.domElement.tabIndex = 0;
		} catch (_) { /* best-effort accessibility */ }

		try {
			containerElement.classList.toggle('render-cute', isCute);
			renderer.domElement.style.imageRendering = isCute ? 'pixelated' : '';
		} catch (_) { /* styling failures are non-fatal */ }

		sceneModule.setupLights(scene, { lowQuality: isCute, renderProfile: gameState.renderProfile });

		const controls = initializeOrbitControls(camera, renderer.domElement);
		setControls(controls);
		if (controls) {
			afterWelcomeClosed(() => {
				if (typeof showToastMessage === 'function') {
					showToastMessage(isTouchPrimary()
						? 'Drag to look around, pinch to zoom.'
						: 'Game controls active. Click and drag to move camera.', 8000);
				}
			});
		}
		hideError();

		initializeScene();
		setupEventSystem();
		setupNetworkEvents();

		if (NetworkManager && NetworkManager.ensureConnected) NetworkManager.ensureConnected();
		requestGameState();

		initializeGameUI();

		if (uiButtons && uiButtons.startButton) uiButtons.startButton.style.display = 'none';

		setTimeout(() => {
			// The welcome modal is the gate for entering the world. Skip it
			// only if we've already entered (resume auto-start) — never key
			// this off server-driven `inProgress`/`gameStarted`.
			if (worldEntered || gameState.resumeSession) return;
			window.startTetchesGame = startPlayingGame;
			setCameraToOverview();
			showTutorialMessage(window.startTetchesGame);
		}, 500);

		// Register callbacks that avoid circular imports
		setTetrisPhaseClickHandler(handleTetrisPhaseClick);
		setAxisHelpersVisibilityHandler(updateAxisHelpersVisibility);
		setUpdateBoardVisuals(updateBoardVisuals);

		startGameLoop();

		initializeAnimations();

		setTimeout(() => {
			const loadingElement = document.getElementById('loading');
			if (loadingElement && loadingElement.style.display !== 'none') {
				loadingElement.style.display = 'none';
			}
		}, 10000);

		console.log("Game initialisation complete!");
		return true;
	} catch (error) {
		console.error("Error initialising game:", error);
		const errorMessage = (error && error.message)
			? String(error.message)
			: String(error || 'Unknown initialisation error');
		const webglInitFailure = /webgl/i.test(errorMessage) && /context|renderer/i.test(errorMessage);
		
		const loadingIndicator = document.getElementById('loading-indicator');
		if (loadingIndicator) loadingIndicator.style.display = 'none';
		const loadingElement = document.getElementById('loading');
		if (loadingElement) loadingElement.style.display = 'none';
		
		if (webglInitFailure) {
			showWebglUnavailableOverlay(errorMessage);
		} else if (typeof showErrorMessage === 'function') {
			showErrorMessage(`Game initialisation failed: ${errorMessage}`);
		}
		return false;
	}
}

export { showWebglUnavailableOverlay };

function initializeScene() {
	const THREE = getTHREE();
	const scene = getScene();

	let boardGroup = getBoardGroup();
	if (!boardGroup) {
		boardGroup = new THREE.Group();
		boardGroup.name = 'boardGroup';
		scene.add(boardGroup);
		setBoardGroup(boardGroup);
	}

	let tetrominoGroup = getTetrominoGroup();
	if (!tetrominoGroup) {
		tetrominoGroup = new THREE.Group();
		tetrominoGroup.name = 'tetrominos';
		scene.add(tetrominoGroup);
		setTetrominoGroup(tetrominoGroup);
	}

	let chessPiecesGroup = getChessPiecesGroup();
	if (!chessPiecesGroup) {
		chessPiecesGroup = new THREE.Group();
		chessPiecesGroup.name = 'chessPieces';
		scene.add(chessPiecesGroup);
		setChessPiecesGroup(chessPiecesGroup);
		setPieceHighlightGroup(chessPiecesGroup);
	}
	setWingsChessGroup(chessPiecesGroup);

	const raycaster = new THREE.Raycaster();
	const mouse = new THREE.Vector2();
	setRaycaster(raycaster);
	setMouse(mouse);

	if (gameState.debugMode) _axisHelpersCtrl = createLabeledAxisHelpers();

	setupInputHandlers();

	const renderer = getRenderer();
	const camera = getCamera();
	if (renderer && scene && camera) renderer.render(scene, camera);
}

function updateAxisHelpersVisibility() {
	if (!_axisHelpersCtrl && gameState.debugMode) {
		_axisHelpersCtrl = createLabeledAxisHelpers();
	}
	if (_axisHelpersCtrl) _axisHelpersCtrl.setVisible(!!gameState.debugMode);
}

// ── Camera helpers ──────────────────────────────────────────────────────────

function setCameraToOverview() {
	return setCameraToOverviewExtracted(getCamera(), getControls(), gameState);
}

// ── Event system (game update dispatcher) ───────────────────────────────────

function setupEventSystem() {
	const gameContainer = getGameContainer();
	if (!gameContainer || typeof gameContainer !== 'object') return;

	window.addEventListener('gameupdate', function (e) {
		try {
			if (!e.detail) return;
			const tetrominoGroup = getTetrominoGroup();
			updateGameState(e.detail, tetrominoGroup);

			if (e.detail.board && getBoardGroup()) {
				updateBoardState(e.detail.board);
				const li = document.getElementById('loading-indicator');
				if (li) li.style.display = 'none';
			}
			if (e.detail.chessPieces && getBoardGroup()) {
				updateBoardVisuals();
			} else if (Array.isArray(e.detail.chessPieces)) {
				const chessPiecesGroup = getChessPiecesGroup();
				const camera = getCamera();
				if (chessPiecesGroup && camera) {
					updateChessPieces(chessPiecesGroup, camera, { ...gameState, _forceUpdate: true });
				}
			}

			// Auto-fly to the player's king once their pieces exist —
			// but never before they've actually entered (spectators on
			// the welcome overview keep the wide view; a returning
			// cookie identity must not yank the camera to their old
			// kingdom before they press PLAY).
			if ((worldEntered || gameState.activeBattle)
				&& !gameState._cameraFlownToPlayer && gameState.localPlayerId && gameState.chessPieces?.length > 0) {
				const king = boardFunctions.getPlayersKing(gameState, gameState.localPlayerId, false);
				if (king) {
					gameState._cameraFlownToPlayer = true;
					resetCameraForGameplay(getRenderer(), getCamera(), getControls(), gameState, getScene(), true, false);
				}
			}

			if (e.detail.currentTetromino) updateCurrentTetromino(e.detail.currentTetromino);

			// Spawn the player's piece only once we KNOW who the player
			// is. Falling back to `currentPlayer` (the whose-turn field)
			// spawned "our" tetromino above some other player's zone —
			// in battles it materialised over a bot's home zone in the
			// hash palette. A later update spawns it correctly instead.
			if (gameState.inProgress && gameState.turnPhase === 'tetris' && !gameState.currentTetromino) {
				const playerId = gameState.localPlayerId;
				const king = playerId ? boardFunctions.getPlayersKing(gameState, playerId, false) : null;
				if (king) {
					const spawned = tetrominoModule.initializeNextTetromino(gameState);
					if (spawned) {
						gameState.currentTetromino = spawned;
						gameState.currentTetromino.heightAboveBoard = gameState.TETROMINO_START_HEIGHT;
						renderCurrentTetromino();
					}
				}
			} else if (e.detail.players && gameState.currentTetromino) {
				// Player records (seat colours) can land AFTER the piece
				// was first rendered — repaint it if the resolved colour
				// has changed since.
				tetrominoModule.refreshTetrominoColourIfStale(gameState);
			}

			updateGameStatusDisplay(gameState);
		} catch (err) {
			console.error("Error processing game update:", err);
		}
	});
}

// ── Network events ──────────────────────────────────────────────────────────

export function setupNetworkEvents() {
	installNetworkEvents({
		showGameOverPulseOverlay,
		renderCurrentTetromino,
	});
}

// ── State management ────────────────────────────────────────────────────────

export function resetGameState(_gameStateObj) {
	reset();
}

function updateGameState(data, tetrominoGroup) {
	if (!data) return;
	update(data);
	gameState.tetrominoGroup = tetrominoGroup || getTetrominoGroup();
	gameState.scene = getScene();
}

function updateCurrentTetromino(currentTetromino) {
	if (!currentTetromino || typeof currentTetromino !== 'object') return;
	gameState.currentTetromino = currentTetromino;
	if (!gameState.tetrominoGroup) gameState.tetrominoGroup = getTetrominoGroup();
	if (typeof tetrominoModule?.renderTetromino === 'function') tetrominoModule.renderTetromino(gameState);
}

function updateBoardState(boardData) {
	try {
		if (!boardData || typeof boardData !== 'object') return;
		if (!boardData.cells || typeof boardData.cells !== 'object') return;

		const previousMarker = gameState.board?.centreMarker
			? { ...gameState.board.centreMarker }
			: null;
		const centreMarker = preserveCentreMarker(gameState, boardData);
		gameState.board = boardData;

		if (Number.isFinite(boardData.minX) && Number.isFinite(boardData.maxX) &&
			Number.isFinite(boardData.minZ) && Number.isFinite(boardData.maxZ)) {
			gameState.boardBounds = { minX: boardData.minX, maxX: boardData.maxX, minZ: boardData.minZ, maxZ: boardData.maxZ };
		}

		if (centreMarker) {
			gameState.board.centreMarker = centreMarker;
			// The marker only ever moves when the server re-anchors it
			// (e.g. the one-off migration to the pinned (0,0) marker).
			// Every mesh re-renders at new offsets, so re-frame the
			// camera or the player is left staring at empty sea.
			if (previousMarker
				&& (previousMarker.x !== centreMarker.x || previousMarker.z !== centreMarker.z)
				&& gameState.localPlayerId && gameState._cameraFlownToPlayer) {
				setTimeout(() => {
					try {
						resetCameraForGameplay(getRenderer(), getCamera(), getControls(), gameState, getScene(), true, false);
					} catch (_e) { /* camera not ready */ }
				}, 250);
			}
		}

		gameState.gameStarted = true;
		updateBoardVisuals();

		// First board snapshot while the welcome modal is still up:
		// re-frame the overview around the now-known world so the
		// backdrop shows the actual board, not empty sea (the initial
		// overview at page load ran before any cells existed).
		// Only mark framed once the camera actually found in-view cells
		// — a snapshot whose cells are all filtered out must retry.
		if (!worldEntered && !gameState.activeBattle && !gameState._overviewFramed) {
			if (setCameraToOverview()) gameState._overviewFramed = true;
		}

		const li = document.getElementById('loading-indicator');
		if (li) li.style.display = 'none';
	} catch (error) {
		console.error('Error in updateBoardState:', error);
	}
}

function updateBoardVisuals() {
	try {
		const THREE = getTHREE();
		if (!THREE) return;

		let boardGroup = getBoardGroup();
		const scene = getScene();
		const camera = getCamera();
		const renderer = getRenderer();

		if (!boardGroup) {
			boardGroup = new THREE.Group();
			boardGroup.name = 'board';
			if (scene) scene.add(boardGroup);
			setBoardGroup(boardGroup);
		}

		gameState.boardGroup = boardGroup;
		gameState.scene = scene;
		gameState.camera = camera;
		gameState.renderer = renderer;

		if (typeof boardFunctions?.renderBoard === 'function') {
			boardFunctions.renderBoard(gameState, boardGroup, sceneModule.createFloatingIsland, THREE);
		}

		refreshSponsoredCells(gameState, boardGroup, THREE).catch((sponsorErr) => {
			if (gameState.debugMode) {
				console.warn('Sponsored cells refresh failed:', sponsorErr);
			}
		});

		let chessPiecesGroup = getChessPiecesGroup();
		if (!chessPiecesGroup) {
			chessPiecesGroup = new THREE.Group();
			chessPiecesGroup.name = 'chessPieces';
			if (scene) scene.add(chessPiecesGroup);
			setChessPiecesGroup(chessPiecesGroup);
		}

		if (typeof updateChessPieces === 'function') {
			updateChessPieces(chessPiecesGroup, camera, gameState);
		}

		if (typeof tetrominoModule?.synchronizeCenterPositions === 'function') {
			tetrominoModule.synchronizeCenterPositions(gameState);
		}

		if (renderer && scene && camera) renderer.render(scene, camera);

		if (gameState.board?.cells && (function() { for (const _ in gameState.board.cells) return true; return false; })()) {
			hideAllLoadingElements();
		}
	} catch (error) {
		console.error('Error in updateBoardVisuals:', error);
	}
}

if (typeof window !== 'undefined') {
	window.updateBoardVisuals = updateBoardVisuals;
	window.updateBoardState = updateBoardState;
	window.updateGameStatusDisplay = updateGameStatusDisplay;
}

function renderCurrentTetromino() {
	if (!gameState.currentTetromino) return;
	if (!gameState.tetrominoGroup) gameState.tetrominoGroup = getTetrominoGroup();
	if (typeof tetrominoModule?.renderTetromino === 'function') tetrominoModule.renderTetromino(gameState);
	updateBoardVisuals();
}

// ── UI initialisation ───────────────────────────────────────────────────────

function initializeGameUI() {
	try { if (typeof createUnifiedPlayerBar === 'function') createUnifiedPlayerBar(gameState); }
	catch (error) { console.error('Error creating player bar:', error); }

	try { if (typeof createNetworkStatusDisplay === 'function') createNetworkStatusDisplay(); }
	catch (error) { console.error('Error creating network status display:', error); }

	try {
		const existing = document.getElementById('controls-hint-overlay');
		// Phones: the on-screen pad labels itself, and this strip would
		// sit right on top of its buttons.
		if (!existing && !isTouchPrimary()) {
			const hint = document.createElement('div');
			hint.id = 'controls-hint-overlay';
			hint.textContent = 'Controls: Arrow keys = Tetromino, Click = Chess';
			Object.assign(hint.style, {
				// Centred above the bottom toast — at bottom-left it sat
				// right on top of the Reset Camera / Mode buttons.
				position: 'fixed', bottom: '84px', left: '50%',
				transform: 'translateX(-50%)', whiteSpace: 'nowrap',
				padding: '8px 10px', background: 'rgba(0,0,0,0.65)',
				color: '#fff', border: '1px solid rgba(255,204,0,0.5)',
				borderRadius: '6px', fontSize: '12px',
				zIndex: '10002', pointerEvents: 'none'
			});
			afterWelcomeClosed(() => {
				// Viking edition: the keys are on the NEXT PIECE panel already,
				// and this strip landed on the player's own longship.
				if (vikingActive(gameState)) return;
				// Nor when the NEXT PIECE panel lists them (it does on
				// desktop): it stacked on the toasts, bottom-centre.
				if (document.getElementById('tetromino-controls-hint')) return;
				document.body.appendChild(hint);
				setTimeout(() => { hint.style.opacity = '0'; hint.style.transition = 'opacity 1s'; }, 8000);
			});
		}
	} catch (_) { /* non-fatal */ }
}

/**
 * Run `fn` once the player is actually playing — in the world or seated
 * in a battle — and the welcome screen is gone. Control hints used to
 * fire on a timer during start-up, i.e. on top of the welcome dialog
 * (worst on phones). Gives up quietly after 10 minutes.
 */
function afterWelcomeClosed(fn, delayMs = 1500) {
	const started = Date.now();
	const check = () => {
		const playing = worldEntered || !!(gameState && gameState.activeBattle);
		if (playing && !document.getElementById('tutorial-message')) return setTimeout(fn, delayMs);
		if (Date.now() - started < 10 * 60 * 1000) setTimeout(check, 500);
	};
	check();
}

export async function startPlayingGame(gameKey = null) {
	// Idempotent on the player's intent to enter — not on server flags
	// (`gameStarted` flips true the moment board data arrives, which would
	// otherwise make the welcome modal's "Enter" button a no-op).
	if (worldEntered) return true;
	worldEntered = true;
	console.log('Entering world...', gameKey ? `with key: ${gameKey}` : 'default shared world');

	if (gameKey) {
		localStorage.setItem('tetches_game_key', gameKey);
		gameState.gameKey = gameKey;
	}

	// The server-side `join_game` is deferred until this moment (see
	// setWorldJoinGate) so page load never silently spawns a kingdom.
	if (worldJoinGate) {
		let joined = false;
		try { joined = await worldJoinGate() !== false; }
		catch (err) {
			console.error('World join gate failed:', err);
			joined = false;
		}
		if (!joined) {
			worldEntered = false;
			showToastMessage('Could not enter the world — check your connection and try again.', 6000);
			// Put the welcome modal back so the player can retry.
			try { showTutorialMessage(window.startTetchesGame || startPlayingGame); }
			catch (_e) { /* modal already visible */ }
			return false;
		}
	}

	try {
		gameState.error = null;
		gameState.inProgress = true;
		gameState.gameStarted = true;
		if (gameState.localPlayerId) gameState.currentPlayer = gameState.localPlayerId;
		hideError();

		const chessPiecesGroup = getChessPiecesGroup();
		const camera = getCamera();
		const renderer = getRenderer();
		const controls = getControls();
		const scene = getScene();

		if (chessPiecesGroup) {
			if (!gameState.chessPieces || gameState.chessPieces.length === 0) {
				gameState.chessPieces = boardFunctions.extractChessPiecesFromCells(gameState);
			}
			if (gameState.currentPlayer) highlightCurrentPlayerPieces(gameState.currentPlayer);
			updateChessPieces(chessPiecesGroup, camera, { ...gameState, _forceUpdate: true });
		}
		updateBoardVisuals();
		updateGameStatusDisplay(gameState);

		// Fetch the server's deal while the camera flies in; the first
		// piece spawns when it lands.
		syncDealtPieces(gameState);
		resetCameraForGameplay(renderer, camera, controls, gameState, scene, true, false, () => {
			gameState.turnPhase = 'tetris';
			resetTetrisLastFallTime();

			if (!gameState.currentTetromino) {
				const initialTetromino = tetrominoModule.initializeNextTetromino(gameState);
				gameState.currentTetromino = initialTetromino || null;
			}
			if (gameState.currentTetromino) {
				gameState.currentTetromino.heightAboveBoard = gameState.TETROMINO_START_HEIGHT;
				renderCurrentTetromino();
				// Its fall waits for the first key, so it must be on screen.
				bringPendingTetrominoIntoView(camera, controls, gameState, renderer, scene);
			}
		});
		return true;
	} catch (error) {
		console.error('Error starting game:', error);
		showErrorMessage(`Error starting game: ${error.message}`);
		return false;
	}
}

/**
 * Battle-only entry: spin up the gameplay systems for a player whose
 * ONLY identity is a battle seat — no `join_game`, no kingdom in the
 * shared world. Called by battleMode when a battle starts (adoptSeat
 * has already swapped `gameState.localPlayerId` to the seat id).
 *
 * Deliberately does NOT set `worldEntered`: when the battle ends the
 * welcome overview returns, and PLAY still performs the real world
 * join. The first tetromino spawns via the `gameupdate` listener as
 * soon as the arena broadcast delivers the seat's king (with the game
 * loop watchdog as backstop).
 */
export function startBattleSession() {
	if (worldEntered) return true;
	try {
		console.log('Starting battle-only session (no world join)');
		gameState.error = null;
		gameState.inProgress = true;
		gameState.gameStarted = true;
		if (gameState.localPlayerId) gameState.currentPlayer = gameState.localPlayerId;
		hideError();
		hideAllLoadingElements();

		// An invite auto-join can start a battle while the welcome
		// modal is still up — clear it out of the way.
		const modal = document.getElementById('tutorial-message');
		if (modal && modal.parentNode) modal.parentNode.removeChild(modal);

		gameState.turnPhase = 'tetris';
		resetTetrisLastFallTime();
		updateGameStatusDisplay(gameState);
		return true;
	} catch (error) {
		console.error('Error starting battle session:', error);
		return false;
	}
}

/**
 * The local identity is switching (battle seat <-> world, or a rematch's
 * new seat): drop the piece in hand, which belongs to the old identity
 * and hovers over its board. The new identity's piece spawns with the
 * next game update (or the game loop's watchdog) once its king is known.
 */
export function dropPieceForIdentitySwitch() {
	return dropPieceInHand(gameState, {
		cleanupCurrentTetromino: tetrominoModule.cleanupCurrentTetromino,
		cleanupGhostPiece: tetrominoModule.cleanupGhostPiece,
		clearChessSelection: () => clearChessSelection(),
		cancelSkipChessTimer: () => cancelSkipChessTimer(),
		cancelSkipDropTimer: () => cancelSkipDropTimer(),
	});
}

/**
 * Return a battle-only player to the arrival experience: overview
 * camera + welcome modal (PLAY / BATTLE choices). No-op once the
 * player has actually entered the shared world.
 */
export function showWelcomeOverview() {
	if (worldEntered) return;
	gameState.inProgress = false;
	gameState._cameraFlownToPlayer = false;
	try { setCameraToOverview(); }
	catch (err) { console.warn('Overview camera reset failed:', err); }
	window.startTetchesGame = window.startTetchesGame || startPlayingGame;
	showTutorialMessage(window.startTetchesGame);
}

function requestGameState() {
	if (typeof dispatchEvent === 'function') {
		dispatchEvent(new CustomEvent('requestgamestate'));
	} else {
		window.dispatchEvent(new CustomEvent('requestgamestate'));
	}
}

export function updateRenderSize() {
	const camera = getCamera();
	const renderer = getRenderer();
	const containerElement = getContainerElement();
	if (!camera || !renderer || !containerElement) return;

	const width = containerElement.clientWidth || window.innerWidth;
	const height = containerElement.clientHeight || window.innerHeight;
	if (height <= 1) {
		containerElement.style.height = '100vh';
		containerElement.style.minHeight = '100vh';
	}
	camera.aspect = width / Math.max(height, 1);
	camera.updateProjectionMatrix();
	renderer.setSize(width, Math.max(height, window.innerHeight * 0.9));
}

// ── Lighting / camera exports ───────────────────────────────────────────────

export function setupLightsInPlace(sceneObj, profile) {
	const s = sceneObj || getScene();
	if (!s) return;
	sceneModule.setupLights(s, { lowQuality: profile === 'cute', renderProfile: profile });
	const renderer = getRenderer();
	if (renderer) {
		const isCute = profile === 'cute';
		renderer.setPixelRatio(isCute ? Math.min(1, window.devicePixelRatio * 0.6) : window.devicePixelRatio);
		renderer.domElement.style.imageRendering = isCute ? 'pixelated' : '';
	}
	updateBoardVisuals();
	const chessPiecesGroup = getChessPiecesGroup();
	const camera = getCamera();
	if (chessPiecesGroup && camera) {
		updateChessPieces(chessPiecesGroup, camera, { ...gameState, _forceUpdate: true });
	}
}

export function forceChessPieceRebuild() {
	const chessPiecesGroup = getChessPiecesGroup();
	if (!chessPiecesGroup) return;

	// Clear all existing piece meshes so updateChessPieces recreates them
	// with the current renderProfile (retro letters vs 3D geometry).
	while (chessPiecesGroup.children.length > 0) {
		const child = chessPiecesGroup.children[0];
		chessPiecesGroup.remove(child);
		if (child.traverse) {
			child.traverse(obj => {
				if (obj.geometry) obj.geometry.dispose();
				if (obj.material) {
					if (Array.isArray(obj.material)) {
						obj.material.forEach(m => m.dispose());
					} else {
						obj.material.dispose();
					}
				}
			});
		}
	}

	const camera = getCamera();
	if (camera) {
		updateChessPieces(chessPiecesGroup, camera, { ...gameState, _forceUpdate: true });
	}
}

export function resetCamera(animate = true) {
	resetCameraForGameplay(getRenderer(), getCamera(), getControls(), gameState, getScene(), animate, !animate);
}

export function flyToCell(boardX, boardZ) {
	const camera = getCamera();
	const controls = getControls();
	const renderer = getRenderer();
	const scene = getScene();
	if (!camera || !controls || !Number.isFinite(boardX) || !Number.isFinite(boardZ)) return false;

	const pos = translatePosition({ x: boardX, z: boardZ }, gameState, true);
	if (!pos) return false;
	const dist = 30;
	const height = dist * Math.sin(Math.PI / 4);
	const targetPosition = { x: pos.x, y: height, z: pos.z - dist };
	const targetLookAt = { x: pos.x, y: 0, z: pos.z };
	flyToPosition(camera, controls, targetPosition, targetLookAt, renderer, scene);
	return true;
}

export function flyToPlayerKing(playerId) {
	const camera = getCamera();
	const controls = getControls();
	const renderer = getRenderer();
	const scene = getScene();
	if (!camera || !controls) {
		console.warn('[flyToPlayerKing] camera/controls not ready');
		return false;
	}
	console.log('[flyToPlayerKing] target playerId:', playerId, {
		hasChessPieces: Array.isArray(gameState.chessPieces),
		piecesForPlayer: Array.isArray(gameState.chessPieces)
			? gameState.chessPieces.filter(p => String(p?.player) === String(playerId)).length
			: 0,
		hasHomeZone: !!(gameState.homeZones && gameState.homeZones[playerId]),
	});
	const moved = moveToPlayerZone(camera, controls, gameState, renderer, scene, true, false, null, playerId);
	console.log('[flyToPlayerKing] moveToPlayerZone returned:', moved);
	return moved;
}

export function exposeHighlightFunctionsGlobally() {
	window.gameCore = window.gameCore || {};
	window.gameCore.highlightPlayerPieces = highlightPlayerPieces;
	window.gameCore.removePlayerPiecesHighlight = removePlayerPiecesHighlight;
	window.gameCore.highlightCurrentPlayerPieces = highlightCurrentPlayerPieces;
	window.gameCore.resetCamera = resetCamera;
	window.gameCore.flyToPlayerKing = flyToPlayerKing;
	window.gameCore.flyToCell = flyToCell;
	// Battle-mode bridge (battleMode.js reaches these via window.gameCore
	// to avoid a circular import with this module).
	window.gameCore.isWorldEntered = isWorldEntered;
	window.gameCore.startBattleSession = startBattleSession;
	window.gameCore.showWelcomeOverview = showWelcomeOverview;
	window.gameCore.dropPieceForIdentitySwitch = dropPieceForIdentitySwitch;
	window.gameState = gameState;

	const resetBtn = document.getElementById('reset-camera-btn');
	if (resetBtn) resetBtn.addEventListener('click', () => resetCamera(true));

	// Keyboard camera shortcuts + the "Controls" help overlay. Without
	// these touchpad users have no way to zoom (the user explicitly hit
	// this; see public/js/cameraControlsHelp.js for details).
	initCameraControlsHelp(getControls, getCamera, resetCamera);

	function wireExitButton() {
		const exitBtn = document.getElementById('exit-game-sidebar-btn');
		if (exitBtn && !exitBtn.dataset.wired) {
			exitBtn.dataset.wired = 'true';
			exitBtn.addEventListener('click', () => {
			const gs = getGameState();
			const hasPieces = Array.isArray(gs.chessPieces) && gs.chessPieces.some(
				p => p && String(p.player) === String(gs.localPlayerId)
			);
			const msg = hasPieces
				? 'You still have pieces and territory on the board!\n\n' +
				  'Exiting will destroy all your pieces and start a fresh game on return.\n\n' +
				  'Are you sure?'
				: 'Are you sure you want to exit?';
			const confirmed = window.confirm(msg);
				if (confirmed) NetworkManager.exitGame().then(() => window.location.reload());
			});
		}
	}
	wireExitButton();
	const observer = new MutationObserver(() => wireExitButton());
	observer.observe(document.body, { childList: true, subtree: true });
}

// ── Animations ──────────────────────────────────────────────────────────────

export function initializeAnimations() {
	window.animationsModule = animationsModule;
	if (!window.TWEEN && typeof animationsModule.updateAnimations === 'function') {
		if (!window._animationCallbacks) window._animationCallbacks = [];
		window._animationCallbacks.push(animationsModule.updateAnimations);
	}
	return Promise.resolve(animationsModule);
}
