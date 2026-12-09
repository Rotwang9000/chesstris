/**
 * Game Loop Module
 *
 * Manages the requestAnimationFrame loop, performance monitoring,
 * scene validation, and periodic update scheduling.
 */

import {
	getGameState, getScene, getCamera, getRenderer, getControls,
	getClouds, getAnimationQueue, getAnimationFrameId, setAnimationFrameId,
	getChessPiecesGroup, getBoardGroup
} from './gameContext.js';
import * as sceneModule from './scene.js';
import * as tetrominoModule from './tetromino.js';
import { animateClouds } from './textures.js';
import { updateUnifiedPlayerBar } from './unifiedPlayerBar.js';
import { updateChessPieces } from './updateChessPieces.js';
import { handleMouseHover } from './chessInteraction.js';
import { syncPowerUps, animatePowerUps } from './powerUpRenderer.js';
import { syncNameplates, animateNameplates } from './nameplateRenderer.js';
import { updateAwaitingPromotionHalos } from './updateChessPieces.js';
import { applyDistanceCulling } from './distanceCulling.js';
import { animateShips } from './viking/shipRenderer.js';
import { updateVikingTheme } from './viking/theme.js';
import { ice } from './ice/index.js';
import { adaptNearPlane } from './cameraNear.js';
import { updateThreatBeacons } from './threatBeacon.js';

// ── Timing state ────────────────────────────────────────────────────────────

let tetrisLastFallTime = Date.now();
const perfNow = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

let lastTime = perfNow();
let lastLODUpdate = 0;
let lastGameLogicUpdate = 0;
let lastUiUpdate = 0;
let lastControlsUpdate = 0;
let lastCullUpdate = 0;

// How often the view-distance cull re-evaluates. The camera moves smoothly,
// so a few times a second is ample and keeps the per-frame cost negligible.
const CULL_UPDATE_INTERVAL = 250;

let frameCount = 0;
let lastFpsUpdate = perfNow();
let frameSkip = 0;

let lastSceneValidation = null;
let lastGroupCheck = null;

let LOD_UPDATE_INTERVAL = 2000;
let GAME_LOGIC_INTERVAL = 500;
const HEAVY_OPERATION_FRAME_MOD = 3;

const PERFORMANCE_FPS_LOW = 24;
const PERFORMANCE_FPS_HIGH = 45;
const TETROMINO_FALL_INTERVAL_MS = 1000;
const SCENE_VALIDATION_INTERVAL = 5000;
const UI_UPDATE_INTERVAL = 2000;

// Per-frame budget governor.
//
// `LATE_FRAME_BUDGET_MS` is the wall-clock spend (since the previous
// frame started) we treat as "we're falling behind". When the last
// frame went over budget we skip non-essential per-frame work this
// frame so we don't compound the deficit — that's the "miss frames if
// things are taking too long" behaviour the user asked for. After
// `RECOVERY_FRAMES` consecutive on-budget frames we drop back into
// normal mode and resume everything.
const LATE_FRAME_BUDGET_MS = 33; // 30 FPS threshold
const RECOVERY_FRAMES = 6;
let consecutiveOnBudgetFrames = RECOVERY_FRAMES;
let skipNonEssentialThisFrame = false;

export function resetTetrisLastFallTime() {
	tetrisLastFallTime = Date.now();
}

// ── Game loop entry point ───────────────────────────────────────────────────

export function startGameLoop() {
	const gameState = getGameState();
	const controls = getControls();

	console.log('Starting enhanced game loop...');

	tetrisLastFallTime = Date.now();
	lastTime = perfNow();
	lastLODUpdate = 0;
	lastGameLogicUpdate = 0;
	lastUiUpdate = 0;
	lastControlsUpdate = 0;
	lastCullUpdate = 0;
	frameCount = 0;
	lastFpsUpdate = perfNow();
	frameSkip = 0;

	const performanceMode = !!gameState.performanceMode;
	LOD_UPDATE_INTERVAL = performanceMode ? 3000 : 2000;
	GAME_LOGIC_INTERVAL = performanceMode ? 1000 : 500;

	if (controls) {
		controls.enableDamping = true;
		controls.dampingFactor = 0.1;
		try { controls.update(); } catch (_) { /* best-effort */ }
	}

	setAnimationFrameId(requestAnimationFrame(animate));
}

// ── Animation queue ─────────────────────────────────────────────────────────

function processAnimationQueue() {
	const animationQueue = getAnimationQueue();
	if (!animationQueue || animationQueue.length === 0) return;

	const next = animationQueue[0];
	if (!next) { animationQueue.shift(); return; }

	if (typeof next === 'function') {
		try { next(); } catch (error) { console.warn('Error running queued animation callback:', error); }
		animationQueue.shift();
		return;
	}

	if (typeof next.update === 'function') {
		let done = false;
		try { done = next.update(); } catch (error) {
			console.warn('Error updating queued animation object:', error);
			done = true;
		}
		if (done) animationQueue.shift();
		return;
	}

	animationQueue.shift();
}

// ── Camera debug display ────────────────────────────────────────────────────

function updateCameraInfoDisplay() {
	try {
		if (!window.cameraInfoDisplay) return;
		const camera = getCamera();
		const controls = getControls();
		const gameState = getGameState();

		const element = window.cameraInfoDisplay.element || window.cameraInfoDisplay.domElement || window.cameraInfoDisplay;
		if (!element || !element.style) return;

		const fmt = (v) => {
			if (!v) return "(0, 0, 0)";
			return `(${Number(v.x || 0).toFixed(2)}, ${Number(v.y || 0).toFixed(2)}, ${Number(v.z || 0).toFixed(2)})`;
		};

		let displayText = `Position: ${fmt(camera?.position)}<br>Looking at: ${fmt(controls?.target)}`;
		if (gameState.debugMode && window.cameraInfoDisplay.fps) {
			displayText += `<br>FPS: ${window.cameraInfoDisplay.fps}`;
		}
		element.innerHTML = displayText;
	} catch (_) { /* silent in production */ }
}

// ── Performance governor ────────────────────────────────────────────────────

function monitorPerformance(fps) {
	if (typeof fps !== 'number' || Number.isNaN(fps)) return;
	const gameState = getGameState();

	const wasPerfMode = !!gameState.performanceMode;
	let perfMode = wasPerfMode;

	if (!wasPerfMode && fps < PERFORMANCE_FPS_LOW) perfMode = true;
	else if (wasPerfMode && fps > PERFORMANCE_FPS_HIGH) perfMode = false;

	if (perfMode !== wasPerfMode) {
		gameState.performanceMode = perfMode;
		LOD_UPDATE_INTERVAL = perfMode ? 3000 : 2000;
		GAME_LOGIC_INTERVAL = perfMode ? 1000 : 500;
		console.log(`Performance mode ${perfMode ? 'enabled' : 'disabled'} (fps=${fps})`);
	}

	// Reconcile render-side perf state EVERY tick, not just on the
	// transition. Switching render profile rebuilds the renderer and
	// re-enables shadows with `autoUpdate` defaulting back to true, without
	// flipping perfMode — so a transition-only hook would leave a player who
	// entered normal mode while already under load with live (expensive)
	// shadows. The call is cheap and idempotent.
	applyPerformanceMode(perfMode);
}

/**
 * Apply the render-side consequences of performance mode.
 *
 * The only profile that casts real-time shadows is NORMAL (cute/retro turn
 * shadow casting off at setup), and the stress test pinned the per-frame
 * shadow pass — re-rendering the 2048² shadow map over a crowded board every
 * frame — as a significant normal-mode cost. So under load we FREEZE the
 * shadow map (`autoUpdate = false`) instead of toggling `shadowMap.enabled`,
 * which would force every material to recompile its shaders and cause a
 * visible hitch. Frozen shadows just go slightly stale as pieces move; they
 * stay present and correctly placed for the static majority. On recovery,
 * re-enabling `autoUpdate` re-renders the map on the very next frame, so no
 * explicit `needsUpdate` is required. The "normal auto-adjusts under load"
 * lever — fully reversible, no popping, no recompile.
 *
 * @param {boolean} perfMode true when we are in performance mode
 */
let _shadowsFrozenForPerf = null; // last freeze state we logged (null = unset)

function applyPerformanceMode(perfMode) {
	try {
		// The live renderer is mirrored on gameState and exposed via the
		// context getter; prefer gameState and fall back to the getter.
		const gs = getGameState();
		const renderer = (gs && gs.renderer) || getRenderer();
		const shadowMap = renderer && renderer.shadowMap;
		// Only meaningful when shadows are actually on (normal mode).
		if (!shadowMap || !shadowMap.enabled) return;
		shadowMap.autoUpdate = !perfMode;
		// Log only on an actual state change so the stress test has a clear
		// signal without spamming the console every tick.
		if (_shadowsFrozenForPerf !== perfMode) {
			_shadowsFrozenForPerf = perfMode;
			console.log(`Shadow map ${perfMode ? 'FROZEN under load' : 'live'} (perf governor).`);
		}
	} catch (e) {
		console.error('applyPerformanceMode failed:', e);
	}
}

// ── Tetromino auto-fall ─────────────────────────────────────────────────────

// Watchdog: when the game sits in `tetris` phase with no
// `currentTetromino` for this long, we try to re-spawn one locally
// and, failing that, ask the server for a fresh piece (which will
// also rescue a missing king if that's what's holding us up).
//
// User: "Tetraminos have appeared to stop falling on their own!" —
// this is the self-heal that catches it. Without the watchdog, an
// edge case where the spawn-on-chess-complete path drops the ball
// would silently freeze tetris mode forever.
const TETROMINO_RESPAWN_WATCHDOG_MS = 5000;
let _missingTetrominoSince = 0;
let _lastWatchdogAction = 0;
const WATCHDOG_COOLDOWN_MS = 4000;

// Pause after a manual move/rotate. Concurrent with the regular
// fall interval — the next fall is at MAX(lastFall + interval,
// lastMove + pause). The user wants a brief breathing room so they
// can slide a piece a long distance without it falling away under
// them, but rapid keypresses must NOT compound into multi-second
// stalls.
const TETROMINO_POST_MOVE_PAUSE_MS = 500;

/**
 * Drive the tetromino's auto-fall. Lives outside `updateGameLogic`
 * so the animate() loop can call it EVERY frame regardless of the
 * non-essential frame-budget gate — the auto-fall is core gameplay
 * and was previously stalling out whenever a single heavy frame
 * tripped the budget for the rest of the session.
 *
 * Returns true if this frame produced an auto-drop (so the watchdog
 * branch can know we're alive).
 */
function tickTetrominoAutoFall() {
	const gameState = getGameState();
	if (!gameState) return false;
	if (gameState.paused) return false;
	if (gameState.turnPhase !== 'tetris') return false;
	const tetro = gameState.currentTetromino;
	if (!tetro) return false;
	if (!tetro.fallStarted) return false;
	// Offline: a drop can't reach the server, so the piece waits in the
	// air instead of falling into a refusal (and a new piece, and
	// another refusal…) every few seconds until the connection is back.
	// Frozen for a server restart (js/ice/): the same, until the thaw.
	if (gameState.connectionLost || gameState.frozen) return false;
	// Freeze auto-fall while the local player is the defender in a
	// pending Check — they need their attention on the chess board,
	// not on a piece dropping out from under them. The attacker and
	// any onlookers keep falling normally.
	if (gameState.pendingCheck) {
		const selfId = gameState.localPlayerId
			|| gameState.currentPlayer
			|| gameState.playerId
			|| null;
		if (selfId && String(gameState.pendingCheck.defenderId) === String(selfId)) {
			return false;
		}
	}

	const now = Date.now();
	// First tick after the player commits: prime the clock so the
	// first drop lands one interval later, not all at once from a
	// stale value.
	if (!tetro.lastFallTime) {
		tetro.lastFallTime = now;
		return false;
	}

	const sinceFall = now - tetro.lastFallTime;
	const lastMove = Number.isFinite(tetro.lastMoveTime) ? tetro.lastMoveTime : 0;
	const sinceMove = now - lastMove;
	if (sinceFall <= TETROMINO_FALL_INTERVAL_MS) return false;
	if (sinceMove <= TETROMINO_POST_MOVE_PAUSE_MS) return false;
	tetrominoModule.moveTetrominoY(-1, true);
	tetro.lastFallTime = now;
	tetrisLastFallTime = now;
	return true;
}

function updateGameLogic(_deltaTime) {
	try {
		const gameState = getGameState();
		const now = Date.now();

		if (gameState.turnPhase === 'tetris' && gameState.currentTetromino) {
			// Auto-fall now runs every animate() frame via
			// `tickTetrominoAutoFall`. We only reach this branch
			// from the budget-gated path, so do nothing extra here
			// beyond clearing the watchdog counter.
			_missingTetrominoSince = 0;
			return;
		}

		if (gameState.turnPhase !== 'tetris' || gameState.currentTetromino) {
			_missingTetrominoSince = 0;
			return;
		}

		if (!_missingTetrominoSince) {
			_missingTetrominoSince = now;
			return;
		}
		if ((now - _missingTetrominoSince) < TETROMINO_RESPAWN_WATCHDOG_MS) return;
		if ((now - _lastWatchdogAction) < WATCHDOG_COOLDOWN_MS) return;
		_lastWatchdogAction = now;
		console.warn('[Tetromino] Watchdog: tetris phase has no currentTetromino — attempting respawn.');

		try {
			const spawned = tetrominoModule.initializeNextTetromino(gameState);
			if (spawned) {
				gameState.currentTetromino = spawned;
				gameState.currentTetromino.heightAboveBoard = gameState.TETROMINO_START_HEIGHT || 20;
				if (typeof tetrominoModule.renderTetromino === 'function') {
					tetrominoModule.renderTetromino(gameState);
				}
				_missingTetrominoSince = 0;
				return;
			}
		} catch (spawnErr) {
			console.warn('[Tetromino] Watchdog respawn failed:', spawnErr);
		}

		// Local spawn failed — fall back to a server-side recovery
		// (which also runs the missing-king sweep).
		try {
			const nm = window.NetworkManager;
			if (nm && typeof nm.sendMessage === 'function') {
				nm.sendMessage('request_tetromino', {})
					.then((response) => {
						if (response && response.success && response.tetromino) {
							gameState.currentTetromino = response.tetromino;
							gameState.currentTetromino.heightAboveBoard = gameState.TETROMINO_START_HEIGHT || 20;
							if (typeof tetrominoModule.renderTetromino === 'function') {
								tetrominoModule.renderTetromino(gameState);
							}
						}
					})
					.catch(err => console.warn('[Tetromino] Watchdog request_tetromino failed:', err));
			}
		} catch (netErr) {
			console.warn('[Tetromino] Watchdog network call failed:', netErr);
		}
	} catch (error) {
		console.error('Error in updateGameLogic:', error);
	}
}

// ── Scene validation ────────────────────────────────────────────────────────

function validateSceneGraph(object) {
	if (!object) return;
	const gs = getGameState();
	if (!gs?.debugMode) return;
	try {
		if (object.children) {
			for (let i = object.children.length - 1; i >= 0; i--) {
				if (!object.children[i]) {
					object.children.splice(i, 1);
				}
			}
		}
	} catch (err) {
		console.error('Error validating scene graph:', err);
	}
}

// ── Board visual refresh (delegated) ────────────────────────────────────────

let _updateBoardVisuals = null;
export function setUpdateBoardVisuals(fn) { _updateBoardVisuals = fn; }

// ── Main animation loop ────────────────────────────────────────────────────

function animate(time) {
	setAnimationFrameId(requestAnimationFrame(animate));
	const frameStart = perfNow();

	try {
		const scene = getScene();
		const camera = getCamera();
		const renderer = getRenderer();
		const controls = getControls();
		const gameState = getGameState();
		const clouds = getClouds();
		const animationQueue = getAnimationQueue();
		const chessPiecesGroup = getChessPiecesGroup();

		const delta = (time - lastTime) / 1000;
		const sinceLastFrameMs = time - lastTime;
		lastTime = time;

		frameSkip = (frameSkip + 1) % HEAVY_OPERATION_FRAME_MOD;
		const isHeavyFrame = frameSkip === 0;

		// Per-frame budget governor — if the prior frame took longer
		// than LATE_FRAME_BUDGET_MS we're falling behind, so we drop
		// the "look pretty" updates this frame to give the next one
		// a chance to catch up. We *never* skip controls.update or
		// the renderer call — interaction must stay responsive.
		if (sinceLastFrameMs > LATE_FRAME_BUDGET_MS) {
			skipNonEssentialThisFrame = true;
			consecutiveOnBudgetFrames = 0;
		} else if (consecutiveOnBudgetFrames < RECOVERY_FRAMES) {
			consecutiveOnBudgetFrames++;
			if (consecutiveOnBudgetFrames >= RECOVERY_FRAMES) {
				skipNonEssentialThisFrame = false;
			}
		}

		if (delta > 1) return;

		if (!gameState.paused) {
			if (controls) controls.update();

			if (time - lastControlsUpdate > 16) {
				lastControlsUpdate = time;
			}

			if (!skipNonEssentialThisFrame) handleMouseHover();

			if (window.cameraInfoDisplay && time - window.cameraInfoDisplay.lastUpdate > window.cameraInfoDisplay.updateInterval) {
				try { updateCameraInfoDisplay(); window.cameraInfoDisplay.lastUpdate = time; } catch (_) {}
			}

			// Heavy decorative updates only when the budget says it's safe.
			if (!skipNonEssentialThisFrame && isHeavyFrame && clouds && Array.isArray(clouds)) {
				for (let i = 0; i < clouds.length; i++) {
					if (clouds[i]) clouds[i].rotation.y += 0.001 * delta * 3;
				}
				if (typeof sceneModule.animateFloatingIslands === 'function') {
					sceneModule.animateFloatingIslands(scene);
				}
			}

			// The sea must sit under the camera even on frames that skip
			// the decorative updates below (see followWaterPlane).
			if (gameState.renderProfile !== 'cute' && gameState.renderProfile !== 'retro'
				&& typeof sceneModule.followWaterPlane === 'function') {
				sceneModule.followWaterPlane(scene, getControls()?.target);
			}

			if (!skipNonEssentialThisFrame) {
				if (gameState.renderProfile === 'cute') {
					if (typeof sceneModule.animateCuteElements === 'function') sceneModule.animateCuteElements(scene, delta);
				} else if (gameState.renderProfile !== 'retro') {
					if (typeof sceneModule.animateAmbientParticles === 'function') sceneModule.animateAmbientParticles(scene, delta);
					if (typeof sceneModule.animateSkyDecorations === 'function') sceneModule.animateSkyDecorations(scene);
					// The sea follows the camera target so remote battle
					// arenas (thousands of cells out) still sit on water.
					if (typeof sceneModule.updateWaterPlane === 'function' && !gameState.frozen) {
						sceneModule.updateWaterPlane(scene, getControls()?.target);
					}
				}
			}

			if (animationQueue && animationQueue.length > 0) processAnimationQueue();

			if (time - lastUiUpdate > UI_UPDATE_INTERVAL) {
				if (typeof updateUnifiedPlayerBar === 'function') {
					try { updateUnifiedPlayerBar(gameState); } catch (e) { console.error('Error updating player bar:', e); }
				}
				if (typeof updateChessPieces === 'function' && chessPiecesGroup) {
					try { if (_updateBoardVisuals) _updateBoardVisuals(); } catch (e) { console.error('Error updating chess pieces:', e); }
				}
				lastUiUpdate = time;
			}

			// Power-ups: reconcile each frame (cheap O(n) of active
			// orbs which is at most a handful) so newly-spawned /
			// expired orbs appear without waiting for the heavier
			// `updateChessPieces` pulse.
			try {
				syncPowerUps(Array.isArray(gameState.powerUps) ? gameState.powerUps : []);
			} catch (e) {
				console.error('Error syncing power-ups:', e);
			}
			try {
				animatePowerUps(time * 0.001);
			} catch (e) {
				console.error('Error animating power-ups:', e);
			}

			// Player nameplates above each king. Captures-strip
			// shows only when the local player is observing — the
			// HUD already displays it for active players.
			try {
				const pieces = Array.isArray(gameState.chessPieces) ? gameState.chessPieces : [];
				const players = gameState.players || {};
				const isSpectator = !!(gameState.isObserver || gameState.spectator || gameState.spectatingPlayer);
				syncNameplates(pieces, players, {
					showCaptures: isSpectator,
					gameState,
				});
				animateNameplates(time * 0.001);
			} catch (e) {
				console.error('Error syncing nameplates:', e);
			}

			// Glow halo on any frozen pawn awaiting promotion. Skips the
			// loop entirely when nobody has one queued.
			try {
				const piecesGroup = gameState.chessPiecesGroup
					|| (typeof window !== 'undefined' && window.chessPiecesGroup);
				if (piecesGroup) updateAwaitingPromotionHalos(piecesGroup);
			} catch (e) {
				console.error('Error animating awaiting-promotion halos:', e);
			}
		}

		// TWEENs MUST run every frame — they drive piece moves and
		// camera glides. Skipping them would make controls feel
		// frozen which is worse than a slow frame.
		if (window.TWEEN) window.TWEEN.update();

		// Viking edition: longships ride the sea and carry their
		// passengers (no-op without ships), and the fjord dresses the
		// scene for a Viking battle (no-op otherwise).
		// (frozen for a server restart, js/ice/: the ships and the
		// Viking sea hold still; their clock skips the frozen time)
		try { if (!gameState.frozen) animateShips(scene, gameState, sinceLastFrameMs); }
		catch (e) { console.error('Ship animation failed:', e); }
		try { updateVikingTheme(scene, gameState, ice().animTime(time)); }
		catch (e) { console.error('Viking theme failed:', e); }

		if (!skipNonEssentialThisFrame
			&& window.animationsModule && typeof window.animationsModule.updateAnimations === 'function') {
			window.animationsModule.updateAnimations();
		}

		if (window._animationCallbacks && Array.isArray(window._animationCallbacks)) {
			for (let i = 0; i < window._animationCallbacks.length; i++) {
				if (typeof window._animationCallbacks[i] === 'function') {
					try { window._animationCallbacks[i](); } catch (_) {}
				}
			}
		}

		frameCount++;
		if (time - lastFpsUpdate > 1000) {
			const fps = Math.round((frameCount * 1000) / (time - lastFpsUpdate));
			frameCount = 0;
			lastFpsUpdate = time;
			if (window.cameraInfoDisplay) window.cameraInfoDisplay.fps = fps;
			if (time > 10000) monitorPerformance(fps);
		}

		// Tetromino auto-fall runs EVERY frame, regardless of the
		// "non-essential frame budget" gating below. The fall used
		// to live inside `updateGameLogic` which is gated by
		// `!skipNonEssentialThisFrame && isHeavyFrame` — a single
		// heavy frame would trip the budget, and recovering needed
		// 6 consecutive on-budget frames. On real hardware that
		// recovery never reliably happened, so the piece would just
		// hover indefinitely and players reported "no downwards
		// motion until you press space". The function early-outs
		// in O(1) when not in tetris phase or while hovering, so
		// running it every frame is cheap.
		try { tickTetrominoAutoFall(); }
		catch (e) { console.error('Auto-fall tick failed:', e); }

		if (!skipNonEssentialThisFrame && isHeavyFrame) {
			if (time - lastLODUpdate > LOD_UPDATE_INTERVAL) {
				lastLODUpdate = time;
				if (typeof animateClouds === 'function') animateClouds(scene);
				if (typeof sceneModule.animateFloatingIslands === 'function') sceneModule.animateFloatingIslands(scene);
				if (typeof sceneModule.updateWaterPlane === 'function' && !gameState.frozen) {
					sceneModule.updateWaterPlane(scene, getControls()?.target);
				}
			}
			if (time - lastGameLogicUpdate > GAME_LOGIC_INTERVAL) {
				lastGameLogicUpdate = time;
				updateGameLogic(delta);
			}
		}

		// View-distance cull runs regardless of the frame-budget skip —
		// it's the thing that RELIEVES a heavy scene, so gating it behind
		// "we're not behind" would be self-defeating. Throttled by wall
		// clock; the per-pass cost is a few thousand cheap distance checks.
		if (time - lastCullUpdate > CULL_UPDATE_INTERVAL) {
			lastCullUpdate = time;
			try { applyDistanceCulling(gameState); }
			catch (e) { console.error('Distance cull failed:', e); }
		}

		if (renderer && scene && camera) {
			const now = Date.now();
			if (!lastSceneValidation || now - lastSceneValidation > SCENE_VALIDATION_INTERVAL) {
				if (scene) validateSceneGraph(scene);
				lastSceneValidation = now;
			}

			if (!lastGroupCheck || now - lastGroupCheck > SCENE_VALIDATION_INTERVAL) {
				lastGroupCheck = now;
			}

			adaptNearPlane(camera, controls);
			try { updateThreatBeacons(getChessPiecesGroup()); } catch (_e) { /* best-effort */ }
			try { renderer.render(scene, camera); } catch (renderError) {
				console.error('Error during render:', renderError);
			}
		}

		// If THIS frame ran long, propagate the signal so the next
		// frame also throttles itself. Without this, a single heavy
		// frame would only skip non-essentials once.
		const frameElapsed = perfNow() - frameStart;
		if (frameElapsed > LATE_FRAME_BUDGET_MS) {
			skipNonEssentialThisFrame = true;
			consecutiveOnBudgetFrames = 0;
		}
	} catch (error) {
		console.error('Error in animation loop:', error);
	}
}
