/**
 * The page's one ice controller (iceFreeze.js), wired to the real game:
 * the scene, the network, the toasts, the reload into a new build.
 * Network events reach it from enhanced-gameCore/networkEvents.js.
 */

import gameState from '../utils/gameState.js';
import { getScene, getTHREE } from '../gameContext.js';
import * as NetworkManager from '../utils/networkManager.js';
import { showToastMessage, setToastFilter } from '../showToastMessage.js';
import { isOffline } from '../offline/offlineMode.js';
import { createIceController } from './iceFreeze.js';
import { createIceOverlay } from './iceOverlay.js';
import { createIceScene } from './iceScene.js';
import { emitIceThaw } from './iceEvents.js';
import { holdShelterClock } from '../shelterNotice.js';

const RELOAD_KEY = 'tetches_ice_reload';

let controller = null;

/** The scene's ice, made once THREE is about. */
function lazyIceScene() {
	let inner = null;
	const get = () => {
		if (inner) return inner;
		const THREE = getTHREE?.() || (typeof window !== 'undefined' ? window.THREE : null);
		if (THREE && THREE.Color) inner = createIceScene(THREE);
		return inner;
	};
	return {
		freeze: (scene, t) => get()?.freeze(scene, t),
		setAmount: (t) => inner?.setAmount(t),
		restore: () => inner?.restore(),
		size: () => (inner ? inner.size() : 0),
	};
}

/**
 * Back on a new build while frozen: reload into the same place (all the
 * state is on the server). Once per build, so a page that keeps meeting
 * a mismatch never loops.
 * @returns {boolean} true if the page is going
 */
export function reloadForNewBuild(serverVersion, env = {}) {
	const win = env.window || (typeof window !== 'undefined' ? window : null);
	const state = env.gameState || gameState;
	if (!win) return false;
	try {
		const store = win.sessionStorage;
		if (store.getItem(RELOAD_KEY) === String(serverVersion)) return false;
		store.setItem(RELOAD_KEY, String(serverVersion));
		const url = new URL(win.location.href);
		const battle = state && state.activeBattle;
		if (battle && battle.code) {
			url.searchParams.set('battle', battle.code);
			url.searchParams.delete('gameId');
			win.location.replace(url.toString());
			return true;
		}
		if (win.gameCore?.isWorldEntered?.() === true) {
			// main-enhanced.js resumes straight into the world from this.
			let playerName = '';
			try { playerName = win.localStorage.getItem('playerName') || ''; } catch (_e) { /* private */ }
			const gameId = (env.getGameId || NetworkManager.getGameId)?.() || 'global_game';
			store.setItem('tetches_mode_switch_state', JSON.stringify({ gameId, playerName, timestamp: Date.now() }));
		}
		win.location.reload();
		return true;
	} catch (_e) {
		return false;
	}
}

/** @returns {ReturnType<typeof createIceController>} */
export function ice() {
	if (controller) return controller;
	controller = createIceController({
		gameState,
		overlay: createIceOverlay(),
		iceScene: lazyIceScene(),
		getScene,
		network: {
			isConnected: () => NetworkManager.isConnected(),
			setUrgentReconnect: (on) => NetworkManager.setUrgentReconnect(on),
		},
		toast: showToastMessage,
		reloadForNewBuild: (v) => reloadForNewBuild(v),
		isOffline,
	});
	setToastFilter((message) => controller.allowToast(message));
	// The ripples carry on from where they stopped, not with a jump.
	controller.onThaw((frozenForMs) => {
		try {
			const water = getScene()?.getObjectByName?.('tetches-water');
			if (water && water.userData && Number.isFinite(water.userData.startedAt)) {
				water.userData.startedAt += frozenForMs;
			}
		} catch (_e) { /* no scene */ }
	});
	// Countdowns of server clocks move by as much as the server moved them.
	controller.onThaw((ms, info) => holdShelterClock(info ? info.clockShiftMs : ms));
	controller.onThaw((ms, info) => emitIceThaw(info ? info.clockShiftMs : ms));
	if (typeof window !== 'undefined') window.__tetchesIce = controller;
	return controller;
}

export { onIceThaw } from './iceEvents.js';
