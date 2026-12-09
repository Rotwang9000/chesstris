/**
 * Check Alert — client-side UI for the deferred king-capture
 * window (see `server/king/checkService.js`).
 *
 * The defender player gets:
 *   • a full-screen "CHECK!" banner with a live countdown;
 *   • the camera glides to their king;
 *   • their tetris auto-fall is paused (handled in `gameLoop.js` —
 *     it reads `gameState.pendingCheck`);
 *   • any chess move that doesn't escape is rejected client-side
 *     before being sent to the server (the server enforces it too,
 *     but the local check gives instant feedback).
 *
 * The attacker player gets a compact "Threatening their king…"
 * indicator with the same countdown so they know the move is
 * locked in.
 *
 * Spectators see nothing intrusive — `pendingCheck` is in the
 * `game_update` payload so anyone watching can still render their
 * own subtle indicators if they want, but the banner is for the
 * two duelling players only.
 */

import { flyToPosition } from './setupCamera.js';
import { getCamera, getControls, getRenderer, getScene, getGameState, getTHREE } from './gameContext.js';
import { translatePosition } from './centreBoardMarker.js';
import { clearChessSelection, clearStaleChessSelection } from './chessInteraction.js';
import { showToastMessage, topHudBottom } from './showToastMessage.js';
import { updateGameStatusDisplay } from './createLoadingIndicator.js';
import { playSound } from './audio/soundManager.js';
import { onIceThaw } from './ice/iceEvents.js';

function playCheckSound(name) {
	// (the Viking set has an alarm; the standard set stays silent here —
	// the banner pulse is already a strong cue)
	try { playSound(name); } catch (_e) { /* best-effort */ }
}

const BANNER_ID = 'check-alert-banner';
const COUNTDOWN_ID = 'check-alert-countdown';
const STYLE_ID = 'check-alert-style';
const POLL_INTERVAL_MS = 250;

let countdownTimer = null;
let lastCheckSig = '';
let cameraFlown = false;

function ensureStyle() {
	if (document.getElementById(STYLE_ID)) return;
	const style = document.createElement('style');
	style.id = STYLE_ID;
	style.textContent = `
		/* A banner docked just under the top HUD (placeBanner), over
		   the far side of the arena: the camera brings the king to the
		   middle of the screen, where a card used to cover it, the
		   Longship card and the history button. Its look follows the
		   UI theme's tokens (index.html): danger red inside the
		   profile's own frame — gilt wood (Viking), candy (cute),
		   phosphor (retro). */
		#${BANNER_ID} {
			position: fixed;
			top: 18%;
			left: 50%;
			transform: translateX(-50%);
			display: grid;
			grid-template-columns: minmax(0, auto) auto;
			grid-template-areas: "title count" "sub count";
			align-items: center;
			column-gap: 18px;
			width: max-content;
			max-width: min(460px, calc(100vw - 24px));
			box-sizing: border-box;
			padding: 10px 20px 11px 18px;
			background: var(--tx-sheen, none) top center / 100% 1px no-repeat,
				var(--tx-danger-bg, linear-gradient(180deg, rgba(120, 22, 18, 0.95) 0%, rgba(62, 8, 10, 0.97) 100%));
			color: var(--tx-ink, #fff4ea);
			border: 1px solid var(--tx-danger-line, rgba(255, 110, 90, 0.75));
			border-left: 4px solid #ff5a44;
			border-radius: var(--tx-r-lg, 14px);
			box-shadow: var(--tx-edge, 0 0 0 1px rgba(0, 0, 0, 0.55)), 0 10px 26px -8px rgba(0, 0, 0, 0.7), 0 0 26px -4px rgba(255, 70, 50, 0.55);
			text-align: left;
			/* (under the dialogs' scrims, 12000+: a card opened mid-check
			   is on top; over the tips, 11700) */
			z-index: 11900;
			font-family: var(--tx-font-display, 'Playfair Display', 'Times New Roman', serif);
			font-variant-numeric: lining-nums;
			pointer-events: none;
			animation: check-alert-in 260ms cubic-bezier(0.2, 1.3, 0.4, 1) both, check-alert-pulse 1.4s ease-in-out 260ms infinite;
		}
		#${BANNER_ID} .ca-title {
			grid-area: title;
			font-size: 30px;
			font-weight: 700;
			line-height: 1.05;
			letter-spacing: 0.06em;
			color: var(--tx-gold-hi, #ffe27a);
			text-shadow: 0 2px 0 rgba(0, 0, 0, 0.45), 0 0 14px rgba(255, 120, 80, 0.55);
		}
		#${BANNER_ID} .ca-subtitle {
			grid-area: sub;
			margin-top: 3px;
			font-family: var(--tx-font-ui, sans-serif);
			font-size: 13px;
			line-height: 1.35;
			color: var(--tx-ink-2, #f3dcd2);
		}
		#${BANNER_ID} .ca-countdown {
			grid-area: count;
			min-width: 2.3em;
			padding-left: 16px;
			border-left: 1px solid var(--tx-trim-soft, rgba(255, 210, 90, 0.25));
			font-size: 38px;
			font-weight: 700;
			line-height: 1;
			text-align: center;
			color: var(--tx-gold, #ffd24c);
			font-variant-numeric: tabular-nums lining-nums;
			text-shadow: 0 0 12px rgba(255, 190, 60, 0.55);
		}
		#${BANNER_ID}.attacker {
			top: auto;
			bottom: 22%;
			background: var(--tx-sheen, none) top center / 100% 1px no-repeat, var(--tx-hud-bg, rgba(20, 20, 20, 0.92));
			border-color: var(--tx-trim, #999);
			border-left-color: var(--tx-gold, #ffcc00);
			box-shadow: var(--tx-edge, 0 0 0 1px rgba(0, 0, 0, 0.55)), 0 8px 22px -6px rgba(0, 0, 0, 0.6);
			-webkit-backdrop-filter: var(--tx-blur, none);
			backdrop-filter: var(--tx-blur, none);
			animation: check-alert-in 260ms ease-out both;
		}
		#${BANNER_ID}.attacker .ca-title { font-size: 19px; letter-spacing: 0.01em; text-shadow: 0 1px 0 rgba(0, 0, 0, 0.5); }
		#${BANNER_ID}.attacker .ca-countdown { font-size: 26px; color: var(--tx-ink, #fff); text-shadow: none; }
		/* Viking (wood and gilt) and cute (candy): the profile's frame. */
		html[data-edition="viking"]:not([data-render-profile="retro"]) #${BANNER_ID},
		html[data-render-profile="cute"] #${BANNER_ID} {
			border: 3px solid transparent;
			background: var(--tx-danger-bg) padding-box, var(--tx-frame) border-box;
		}
		html[data-edition="viking"]:not([data-render-profile="retro"]) #${BANNER_ID}.attacker,
		html[data-render-profile="cute"] #${BANNER_ID}.attacker {
			background: var(--tx-hud-bg) padding-box, var(--tx-frame) border-box;
		}
		html[data-render-profile="cute"] #${BANNER_ID} .ca-title { letter-spacing: 0.02em; }
		/* Retro: red phosphor on black. */
		html[data-render-profile="retro"] #${BANNER_ID} {
			background: repeating-linear-gradient(0deg, rgba(255, 60, 40, 0.05) 0 1px, transparent 1px 3px), #0d0100;
			border: 1px solid #ff4a3a;
			border-left-width: 1px;
			box-shadow: 0 0 0 1px #000, 0 0 18px rgba(255, 60, 40, 0.35);
		}
		html[data-render-profile="retro"] #${BANNER_ID} .ca-title,
		html[data-render-profile="retro"] #${BANNER_ID} .ca-countdown { color: #ff6b5a; text-shadow: 0 0 8px rgba(255, 70, 50, 0.8); }
		html[data-render-profile="retro"] #${BANNER_ID} .ca-subtitle { color: #ffb0a4; }
		html[data-render-profile="retro"] #${BANNER_ID} .ca-countdown { border-left-color: rgba(255, 74, 58, 0.4); }
		html[data-render-profile="retro"] #${BANNER_ID}.attacker { background: #000; border-color: var(--tx-gold); box-shadow: none; }
		html[data-render-profile="retro"] #${BANNER_ID}.attacker .ca-title,
		html[data-render-profile="retro"] #${BANNER_ID}.attacker .ca-countdown { color: var(--tx-gold); text-shadow: none; }
		@media (max-width: 600px) {
			#${BANNER_ID} { column-gap: 12px; padding: 8px 14px 9px 12px; }
			#${BANNER_ID} .ca-title { font-size: 24px; }
			#${BANNER_ID} .ca-subtitle { font-size: 12px; }
			#${BANNER_ID} .ca-countdown { font-size: 30px; padding-left: 12px; }
		}
		/* Short screens (a phone on its side, a small window): one slim
		   line, so it fits above the king the camera centres. */
		@media (max-height: 640px) {
			#${BANNER_ID} { grid-template-areas: "title count"; padding: 5px 12px 6px 10px; column-gap: 10px; }
			#${BANNER_ID} .ca-title { font-size: 20px; }
			#${BANNER_ID} .ca-subtitle { display: none; }
			#${BANNER_ID} .ca-countdown { font-size: 24px; padding-left: 10px; }
		}
		/* (no fade: a page whose animations are held — a background tab
		   coming back — would keep the banner invisible at its first frame) */
		@keyframes check-alert-in {
			from { transform: translateX(-50%) translateY(-12px) scale(0.94); }
		}
		@keyframes check-alert-pulse {
			0%, 100% { box-shadow: var(--tx-edge, 0 0 0 1px rgba(0, 0, 0, 0.55)), 0 10px 26px -8px rgba(0, 0, 0, 0.7), 0 0 20px -6px rgba(255, 70, 50, 0.45); }
			50% { box-shadow: var(--tx-edge, 0 0 0 1px rgba(0, 0, 0, 0.55)), 0 10px 26px -8px rgba(0, 0, 0, 0.7), 0 0 34px 0 rgba(255, 90, 50, 0.75); }
		}
		@media (prefers-reduced-motion: reduce) {
			#${BANNER_ID} { animation: none; }
		}
	`;
	document.head.appendChild(style);
}

function ensureBanner(role) {
	let el = document.getElementById(BANNER_ID);
	if (!el) {
		ensureStyle();
		el = document.createElement('div');
		el.id = BANNER_ID;
		el.innerHTML = `
			<div class="ca-title"></div>
			<div class="ca-subtitle"></div>
			<div class="ca-countdown" id="${COUNTDOWN_ID}"></div>
		`;
		document.body.appendChild(el);
	}
	el.classList.toggle('attacker', role === 'attacker');
	return el;
}

/**
 * The defender's banner docks just under the top HUD (the title, the
 * button strip and Next piece; on a phone also the round buttons and
 * the Longship card), so it never covers them or the king the camera
 * brings to the middle of the screen.
 */
function placeBanner() {
	const el = document.getElementById(BANNER_ID);
	if (!el || el.classList.contains('attacker')) return;
	let top = 0;
	try {
		const r = el.getBoundingClientRect();
		top = topHudBottom(r.width > 0 ? { left: r.left, right: r.right } : null);
	} catch (_e) { top = 0; }
	const vh = window.innerHeight || 800;
	el.style.top = `${bannerTop(top, el.offsetHeight || 0, vh)}px`;
}

/**
 * Where the defender's banner goes: under the top HUD, but never down
 * over the middle of the screen, where the camera brings the king (and
 * the attacker beside it): on a short screen it overlaps the HUD instead
 * (seen 2026-12-03 at 760x520: it covered the very pieces to tap).
 */
export function bannerTop(hudBottom, height, vh) {
	const under = Math.min(Math.max(hudBottom + 10, 12), vh * 0.4);
	const clearOfKing = vh / 2 - 60 - height;
	return Math.round(Math.max(8, Math.min(under, clearOfKing)));
}

function destroyBanner() {
	const el = document.getElementById(BANNER_ID);
	if (el && el.parentNode) el.parentNode.removeChild(el);
	if (countdownTimer) {
		clearInterval(countdownTimer);
		countdownTimer = null;
	}
}

function formatCountdown(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return '0.0';
	const seconds = ms / 1000;
	return seconds >= 10 ? Math.ceil(seconds).toString() : seconds.toFixed(1);
}

// The deadline the countdown runs to. Held while the realm is frozen for
// a server restart (js/ice/), then moved on by the time spent frozen —
// the server moves the check's own deadline by the same (worldClock.js).
let countdownDeadline = 0;

function startCountdown(deadlineAt) {
	if (countdownTimer) clearInterval(countdownTimer);
	countdownDeadline = Number(deadlineAt) || 0;
	let ticks = 0;
	const render = () => {
		if (getGameState()?.frozen) return;
		const remaining = countdownDeadline - Date.now();
		const el = document.getElementById(COUNTDOWN_ID);
		if (!el) return;
		// (the HUD reflows as the turn changes: Skip move, the stack)
		if (ticks++ % 5 === 0) placeBanner();
		el.textContent = formatCountdown(Math.max(0, remaining));
		if (remaining <= 0 && countdownTimer) {
			clearInterval(countdownTimer);
			countdownTimer = null;
		}
	};
	render();
	countdownTimer = setInterval(render, 100);
}

function flyCameraToKing(pendingCheck) {
	if (cameraFlown) return;
	cameraFlown = true;
	try {
		const camera = getCamera();
		const controls = getControls();
		const renderer = getRenderer();
		const scene = getScene();
		const gameState = getGameState();
		if (!camera || !controls || !renderer || !scene) return;
		const kingPos = pendingCheck && pendingCheck.kingPos;
		if (!kingPos) return;
		const abs = translatePosition({ x: kingPos.x, z: kingPos.z }, gameState, true);
		const lookAt = { x: abs.x, y: 0.5, z: abs.z };
		// (high enough to show the attacker too; a closer dive filled
		// a phone with the king's name label)
		const cameraPos = {
			x: abs.x,
			y: 10.5,
			z: abs.z + 9,
		};
		flyToPosition(camera, controls, cameraPos, lookAt, renderer, scene);
	} catch (e) {
		console.warn('[Check] camera fly failed:', e);
	}
}

// ── Defender's escape window ────────────────────────────────────────────────
//
// The check gives the defender ONE move to save their king — but the
// client's turn phase is local state, and a check almost always lands
// while they're mid-drop in the tetris phase. In that phase
// `selectChessPiece` refuses to select anything and `performRaycast`
// returns early, so the defender watched the countdown run out unable
// to touch their king ("I was put in check but I couldn't seem to do
// anything about it"). The server has no notion of turn phase and
// accepts the escape move whenever it arrives, so the fix is purely
// client-side: open the chess phase for the duration of the check and
// put them back afterwards.
//
// Their tetromino is already frozen in place while the check is live
// (`gameLoop.tickTetrominoAutoFall` pauses auto-fall for the defender),
// so nothing is lost by pausing the drop — it resumes on resolution.

/** Phase the defender was in when we forced the chess phase (or null). */
let phaseBeforeCheck = null;

function unlockChessForDefender() {
	const gameState = getGameState();
	if (!gameState) return;
	// Already in chess phase — nothing to force, and nothing to restore.
	if (gameState.turnPhase === 'chess') {
		clearStaleChessSelection();
		return;
	}

	phaseBeforeCheck = gameState.turnPhase || 'tetris';
	// Any selection carried in from an earlier turn would make a piece
	// look "already selected" and swallow the taps meant to select the
	// king, so start the escape window with a clean slate.
	try { clearChessSelection(); } catch (_e) { /* best-effort */ }
	gameState.processingMove = false;
	gameState.turnPhase = 'chess';
	try { updateGameStatusDisplay(gameState); } catch (_e) { /* display is non-critical */ }
	showToastMessage('Check! Your drop is paused — pick your king (or the attacker) and move.', 5000);
}

function restorePhaseAfterCheck() {
	const previous = phaseBeforeCheck;
	phaseBeforeCheck = null;
	if (!previous) return;
	const gameState = getGameState();
	if (!gameState) return;
	// A successful escape already advanced the player to the tetris phase
	// itself; only restore if we're still sitting in the phase we forced.
	if (gameState.turnPhase !== 'chess') return;
	if (previous === 'tetris' && !gameState.currentTetromino) return;
	gameState.turnPhase = previous;
	try { updateGameStatusDisplay(gameState); } catch (_e) { /* display is non-critical */ }
}

// ── On-board "battle" markers ───────────────────────────────────────────────
// A banner alone wasn't enough: the user wants it obvious on the board
// that the attacker and the threatened king are locked in combat (the
// attacking piece itself doesn't move during the check). We draw a
// pulsing ring under each combatant, a glowing tension beam between
// them, and a bobbing crossed-swords marker at the midpoint. Visible to
// every player (attacker, defender, spectator) so the clash reads at a
// glance. Cleaned up the instant the check resolves.

let battleGroup = null;
const battleTweens = [];

function makeSwordsTexture(THREE) {
	try {
		const canvas = document.createElement('canvas');
		canvas.width = 128;
		canvas.height = 128;
		const cx = canvas.getContext('2d');
		if (!cx) return null;
		cx.clearRect(0, 0, 128, 128);
		cx.font = '92px serif';
		cx.textAlign = 'center';
		cx.textBaseline = 'middle';
		cx.shadowColor = 'rgba(255, 200, 80, 0.9)';
		cx.shadowBlur = 12;
		cx.fillText('⚔️', 64, 70);
		const tex = new THREE.CanvasTexture(canvas);
		tex.needsUpdate = true;
		return tex;
	} catch (_e) {
		return null;
	}
}

function startPulse(target, prop, from, to, duration) {
	if (!window.TWEEN) return null;
	const data = { v: from };
	const tween = new window.TWEEN.Tween(data)
		.to({ v: to }, duration)
		.easing(window.TWEEN.Easing.Quadratic.InOut)
		.yoyo(true)
		.repeat(Infinity)
		.onUpdate(() => { try { prop(target, data.v); } catch (_e) { /* ignore */ } })
		.start();
	battleTweens.push(tween);
	return tween;
}

function buildBattleRing(THREE, abs, colour) {
	const ring = new THREE.Mesh(
		new THREE.RingGeometry(0.32, 0.6, 36),
		new THREE.MeshBasicMaterial({
			color: colour, transparent: true, opacity: 0.85,
			side: THREE.DoubleSide, depthTest: false, depthWrite: false,
		}),
	);
	ring.rotation.x = -Math.PI / 2;
	ring.position.set(abs.x, 0.5, abs.z);
	ring.renderOrder = 1000;
	startPulse(ring, (t, v) => t.scale.set(v, v, 1), 0.85, 1.25, 620);
	return ring;
}

function destroyBattleVisual() {
	while (battleTweens.length) {
		const t = battleTweens.pop();
		try { if (t && typeof t.stop === 'function') t.stop(); } catch (_e) { /* ignore */ }
	}
	if (!battleGroup) return;
	const scene = getScene();
	try {
		battleGroup.traverse((obj) => {
			if (obj.geometry && typeof obj.geometry.dispose === 'function') obj.geometry.dispose();
			if (obj.material) {
				if (obj.material.map && typeof obj.material.map.dispose === 'function') obj.material.map.dispose();
				if (typeof obj.material.dispose === 'function') obj.material.dispose();
			}
		});
		if (scene) scene.remove(battleGroup);
	} catch (_e) { /* best-effort teardown */ }
	battleGroup = null;
}

function createBattleVisual(pendingCheck) {
	destroyBattleVisual();
	try {
		const THREE = getTHREE();
		const scene = getScene();
		const gameState = getGameState();
		if (!THREE || !scene || !pendingCheck) return;

		const from = pendingCheck.attackerFrom || pendingCheck.attackerTo;
		const king = pendingCheck.kingPos || pendingCheck.attackerTo;
		if (!from || !king) return;

		const aAbs = translatePosition({ x: from.x, z: from.z }, gameState, true);
		const kAbs = translatePosition({ x: king.x, z: king.z }, gameState, true);
		if (!aAbs || !kAbs) return;

		const group = new THREE.Group();
		group.name = 'checkBattleVisual';

		// Combatant rings: amber under the attacker, red under the king.
		group.add(buildBattleRing(THREE, aAbs, 0xFFB300));
		group.add(buildBattleRing(THREE, kAbs, 0xFF3344));

		// Tension beam between them — a thin glowing bar aligned along the
		// attacker→king vector. A box reads more reliably than a 1px line.
		const dx = kAbs.x - aAbs.x;
		const dz = kAbs.z - aAbs.z;
		const length = Math.max(0.001, Math.hypot(dx, dz));
		const beam = new THREE.Mesh(
			new THREE.BoxGeometry(length, 0.06, 0.06),
			new THREE.MeshBasicMaterial({
				color: 0xFF8844, transparent: true, opacity: 0.6,
				depthTest: false, depthWrite: false,
			}),
		);
		beam.position.set((aAbs.x + kAbs.x) / 2, 0.72, (aAbs.z + kAbs.z) / 2);
		beam.rotation.y = -Math.atan2(dz, dx);
		beam.renderOrder = 1000;
		startPulse(beam, (t, v) => { t.material.opacity = v; }, 0.25, 0.85, 480);
		group.add(beam);

		// Crossed-swords marker bobbing over the midpoint.
		const tex = makeSwordsTexture(THREE);
		if (tex) {
			const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
				map: tex, transparent: true, depthTest: false, depthWrite: false,
			}));
			sprite.scale.set(1.3, 1.3, 1.3);
			const midX = (aAbs.x + kAbs.x) / 2;
			const midZ = (aAbs.z + kAbs.z) / 2;
			sprite.position.set(midX, 1.5, midZ);
			sprite.renderOrder = 1001;
			startPulse(sprite, (t, v) => { t.position.y = v; }, 1.4, 1.75, 700);
			group.add(sprite);
		}

		scene.add(group);
		battleGroup = group;
	} catch (e) {
		console.warn('[Check] battle visual failed:', e);
	}
}

function describePieceType(type) {
	if (!type) return 'piece';
	const t = String(type).toLowerCase();
	return t.charAt(0).toUpperCase() + t.slice(1);
}

function renderBanner(role, pendingCheck) {
	const banner = ensureBanner(role);
	const titleEl = banner.querySelector('.ca-title');
	const subEl = banner.querySelector('.ca-subtitle');
	if (role === 'defender') {
		titleEl.textContent = 'CHECK!';
		subEl.textContent = 'Move your king to safety, or take the attacker';
		playCheckSound('alert');
	} else {
		titleEl.textContent = 'Threatening their king…';
		const attackType = describePieceType(pendingCheck.attackerPieceType);
		subEl.textContent = `Your ${attackType} is committed — wait for them to react`;
	}
	startCountdown(pendingCheck.deadlineAt);
}

/**
 * Reconcile UI with the server's current `pendingCheck`. Called
 * from the game-update event AND from a slow polling loop so a
 * dropped `chess_check` socket event still surfaces in the UI.
 */
function reconcile(pendingCheck) {
	const gameState = getGameState();
	if (!gameState) return;
	const selfId = gameState.localPlayerId
		|| gameState.currentPlayer
		|| gameState.playerId
		|| null;

	if (!pendingCheck) {
		if (lastCheckSig) {
			destroyBanner();
			destroyBattleVisual();
			restorePhaseAfterCheck();
			cameraFlown = false;
			lastCheckSig = '';
		}
		gameState.pendingCheck = null;
		return;
	}

	gameState.pendingCheck = pendingCheck;
	// (keyed by when it began, before any restart moved its clocks on:
	// a thawed check is the same check, not a new one to announce)
	const began = Number(pendingCheck.startedAt) - (Number(pendingCheck.clockShiftMs) || 0);
	const sig = `${pendingCheck.defenderId}:${pendingCheck.attackerId}:${began}`;
	if (sig === lastCheckSig) {
		const deadline = Number(pendingCheck.deadlineAt);
		if (countdownTimer && Number.isFinite(deadline) && deadline !== countdownDeadline) countdownDeadline = deadline;
		return;
	}
	lastCheckSig = sig;
	cameraFlown = false;

	// The on-board clash markers are for everyone watching the board —
	// attacker, defender and spectators — so build them regardless of role.
	createBattleVisual(pendingCheck);

	let role = null;
	if (selfId && String(selfId) === String(pendingCheck.defenderId)) role = 'defender';
	else if (selfId && String(selfId) === String(pendingCheck.attackerId)) role = 'attacker';

	if (role) {
		renderBanner(role, pendingCheck);
		if (role === 'defender') {
			flyCameraToKing(pendingCheck);
			// Must come after the banner so the toast sits on top of it.
			unlockChessForDefender();
		}
	}
}

function selfIdOf(gameState) {
	return (gameState && (gameState.localPlayerId || gameState.currentPlayer || gameState.playerId)) || null;
}

/**
 * The server can hold several checks at once (one per defending king).
 * Show the one that involves us — as defender first, then attacker.
 */
function pickRelevantCheck(checks) {
	const self = selfIdOf(getGameState());
	if (!self || !checks) return null;
	const list = Object.values(checks).filter(Boolean);
	return list.find(c => String(c.defenderId) === String(self))
		|| list.find(c => String(c.attackerId) === String(self))
		|| null;
}

function involvesSelf(check) {
	const self = selfIdOf(getGameState());
	return !!(self && check
		&& (String(check.defenderId) === String(self) || String(check.attackerId) === String(self)));
}

export function onCheckGameUpdate(payload) {
	if (!payload) return;
	if (payload.pendingChecks !== undefined) {
		reconcile(pickRelevantCheck(payload.pendingChecks));
	} else if (payload.pendingCheck !== undefined) {
		// Older server build.
		reconcile(payload.pendingCheck);
	}
}

export function onCheckStart(payload) {
	// Someone else's check mustn't replace ours.
	const current = getGameState()?.pendingCheck;
	if (current && !involvesSelf(payload)) return;
	reconcile(payload);
}

function clearIfOurs(payload) {
	const current = getGameState()?.pendingCheck;
	if (!current) return;
	if (payload && payload.defenderId != null
		&& String(payload.defenderId) !== String(current.defenderId)) return;
	reconcile(null);
}

export function onCheckClear(payload) {
	clearIfOurs(payload);
}

export function onCheckExpired(payload) {
	clearIfOurs(payload);
}

export function isDefenderInCheck() {
	const gameState = getGameState();
	if (!gameState || !gameState.pendingCheck) return false;
	const selfId = gameState.localPlayerId
		|| gameState.currentPlayer
		|| gameState.playerId
		|| null;
	return selfId && String(gameState.pendingCheck.defenderId) === String(selfId);
}

let pollHandle = null;
export function initCheckAlert() {
	if (pollHandle) return;
	// Thawed after a server restart: the clock was held, so it moves on
	// by as much as the server moved the check's deadline (its snapshot
	// then confirms it).
	try {
		onIceThaw((shiftMs) => {
			if (countdownTimer && countdownDeadline) countdownDeadline += shiftMs;
		});
	} catch (_e) { /* no ice in this build */ }
	pollHandle = setInterval(() => {
		const gameState = getGameState();
		if (!gameState) return;
		// Server-side `pendingCheck` is the source of truth; the
		// game_update payload writes it onto gameState, and we just
		// re-render to catch any banner DOM that got torn down by
		// the page (e.g. someone closed the toast wrapper).
		reconcile(gameState.pendingCheck || null);
	}, POLL_INTERVAL_MS);
}
