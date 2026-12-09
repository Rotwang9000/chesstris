/**
 * The realm turned to ice while the server restarts.
 *
 * The server says `server_freeze` just before it goes down for a
 * restart (server/world/serverFreeze.js); it comes back with every play
 * clock moved on by the time it was away. So the page:
 *
 *   frozen   — frost on the glass and in the scene, one calm banner, no
 *              input and no auto-fall (`gameState.frozen`), every local
 *              countdown held (check, sea, shelter) and no "Connection
 *              lost — reconnecting…" (the disconnect is expected).
 *              Reconnects are tried twice a second rather than backing off.
 *   holding  — (still frozen) back, but the server holds play a few
 *              seconds more (server/world/serverFreeze.js holdAfterThaw)
 *              so every page catches up first: the banner counts down
 *              ("❄ Thawing in 3…") to its `server_resume`.
 *   thawing  — back, on the same build, and the board re-synced: the
 *              frost cracks and melts (~1 s), the scene's colours are
 *              put back exactly, held countdowns move on by the time
 *              spent frozen. No "Reconnected!": the thaw says it.
 *   live     — as before.
 *
 * Back on a NEW build: reload, still frozen (all state is server-side),
 * rather than a "newer version" banner — straight back into the battle
 * or the world. Not back within FALLBACK_MS: the ice lifts and the
 * ordinary "Connection lost — reconnecting…" takes over.
 *
 * Offline mode (?offline=1 / the app) has no server to restart: ignored.
 */

import { CONNECTION_LOST_TEXT, RECONNECTED_TEXT, noteConnectionLost } from '../utils/reconnectRecovery.js';

export const FALLBACK_MS = 45 * 1000;
/** After reconnecting: how long to wait for the server's build version. */
export const VERSION_WAIT_MS = 1500;
/** …and for the first board snapshot, before thawing anyway. */
export const STATE_WAIT_MS = 2500;
export const THAW_MS = 1000;
/** After a thaw, the reconnect notices stay quiet this long. */
export const QUIET_AFTER_THAW_MS = 2500;
/** New meshes arriving while frozen are iced this often. */
export const REICE_MS = 600;
/** The hold's countdown refreshes this often. */
export const COUNTDOWN_TICK_MS = 250;
/** No `server_resume` this long after the hold should have ended: go on without it. */
export const RESUME_SLACK_MS = 1500;
/** Once the server has said when it resumes, the ice lifts by itself this long after the hold at the latest. */
export const HOLD_FALLBACK_MARGIN_MS = 1000;

const BLOCKED_KEY_EXCEPTIONS = new Set(['F5', 'F11', 'F12']);

/**
 * @param {Object} deps
 * @param {Object} deps.gameState
 * @param {Object} [deps.overlay]    createIceOverlay()
 * @param {Object} [deps.iceScene]   createIceScene(THREE)
 * @param {Function} [deps.getScene]
 * @param {Object} [deps.network]    { isConnected(), setUrgentReconnect(on) }
 * @param {Function} [deps.toast]    showToastMessage
 * @param {Function} [deps.reloadForNewBuild] (serverVersion) => boolean (true: reloading)
 * @param {Function} [deps.isOffline]
 * @param {Function} [deps.now]
 * @param {Function} [deps.perfNow]
 * @param {Object}  [deps.timers]   { setTimeout, clearTimeout, setInterval, clearInterval }
 * @param {Function} [deps.raf]
 * @param {Object}  [deps.keyTarget] where to hold keys back (window)
 */
export function createIceController(deps) {
	const {
		gameState,
		overlay = null,
		iceScene = null,
		getScene = () => null,
		network = null,
		toast = null,
		reloadForNewBuild = () => false,
		isOffline = () => false,
		now = () => Date.now(),
		perfNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
		// (called as plain functions: a browser's window.setTimeout called
		// as `timers.setTimeout(…)` throws "Illegal invocation")
		timers = {
			setTimeout: (fn, ms) => setTimeout(fn, ms),
			clearTimeout: (t) => clearTimeout(t),
			setInterval: (fn, ms) => setInterval(fn, ms),
			clearInterval: (t) => clearInterval(t),
		},
		raf = typeof requestAnimationFrame === 'function' ? (fn) => requestAnimationFrame(fn) : null,
		keyTarget = typeof window !== 'undefined' ? window : null,
	} = deps;

	let state = 'live';
	let frozenAt = 0;           // local wall clock at the freeze
	let frozenPerfAt = 0;
	let perfFrozenTotal = 0;    // animation time skipped by all freezes so far
	let lastFrozenForMs = 0;
	let quietUntil = 0;
	let disconnected = false;   // the socket went since the freeze
	let reconnected = false;
	let versionOk = false;
	let reloading = false;      // reloading into the server's new build: stays frozen
	let stateSeen = false;
	let fallbackTimer = null;
	let stateTimer = null;
	let versionTimer = null;
	let reiceTimer = null;
	let thawTimer = null;
	let announceLost = false;   // a fallback thaw: say "Connection lost" once live
	let serverShiftMs = null;   // how far the server moved its clocks (server_thaw)
	let holdUntil = 0;          // local now() when the server's hold ends (0: none)
	let holdTimer = null;
	let countdownTimer = null;
	let fallbackShortened = false;   // the fallback now counts from the hold, not the freeze
	const thawListeners = new Set();

	const clear = (t, kind = 'clearTimeout') => { if (t) timers[kind](t); return null; };

	function holdKeys(e) {
		if (state !== 'frozen') return;
		if (BLOCKED_KEY_EXCEPTIONS.has(e.key) || e.ctrlKey || e.metaKey) return;
		e.preventDefault();
		e.stopImmediatePropagation();
	}
	function listenKeys(on) {
		if (!keyTarget || typeof keyTarget.addEventListener !== 'function') return;
		for (const type of ['keydown', 'keyup', 'keypress']) {
			if (on) keyTarget.addEventListener(type, holdKeys, true);
			else keyTarget.removeEventListener(type, holdKeys, true);
		}
	}

	function iceTheScene() {
		try { iceScene?.freeze(getScene()); } catch (_e) { /* no scene yet */ }
	}

	/** Show the seconds left of the hold on the banner. */
	function showCountdown() {
		const left = holdUntil ? Math.max(0, holdUntil - now()) : 0;
		try { overlay?.setCountdown?.(Math.ceil(left / 1000)); } catch (_e) { /* no document */ }
	}

	/**
	 * The server holds play `ms` more (relative: this page's clock may be
	 * off from the server's). Frozen until its `server_resume`; if that
	 * never comes, a little after the hold should have ended.
	 */
	function startHold(ms) {
		const wait = Number(ms);
		if (!Number.isFinite(wait) || wait <= 0) return false;
		// (relative only: a page that heard it late counts a little late,
		// but never ends the count before the server resumes)
		holdUntil = now() + wait;
		// The server is back and has said when it resumes: the fallback
		// (meant for a server that never comes back) counts from the hold
		// now, not from the freeze — it must not lift the ice mid-hold,
		// however long the restart or the hold took.
		fallbackTimer = clear(fallbackTimer);
		fallbackTimer = timers.setTimeout(fallback,
			wait + RESUME_SLACK_MS + VERSION_WAIT_MS + STATE_WAIT_MS + HOLD_FALLBACK_MARGIN_MS);
		fallbackShortened = true;
		holdTimer = clear(holdTimer);
		holdTimer = timers.setTimeout(() => {
			holdTimer = null;
			// (the resume went missing: carry on if the socket is up)
			const up = (() => { try { return network?.isConnected?.() === true; } catch (_e) { return false; } })();
			endHold();
			if (up && state === 'frozen') noteBackOnline();
			maybeThaw();
		}, wait + RESUME_SLACK_MS);
		countdownTimer = clear(countdownTimer, 'clearInterval');
		countdownTimer = timers.setInterval(showCountdown, COUNTDOWN_TICK_MS);
		showCountdown();
		return true;
	}

	function endHold() {
		holdUntil = 0;
		holdTimer = clear(holdTimer);
		countdownTimer = clear(countdownTimer, 'clearInterval');
	}

	/**
	 * The socket is up (the server said so): a page that loaded during
	 * the hold never saw a disconnect, but is back all the same.
	 */
	function noteBackOnline() {
		reconnected = true;
		if (!versionOk && !versionTimer && !reloading) {
			versionTimer = timers.setTimeout(() => { versionTimer = null; versionOk = true; maybeThaw(); }, VERSION_WAIT_MS);
		}
	}

	/** Back to waiting for a server to come back (the full fallback again). */
	function rearmFallback() {
		fallbackTimer = clear(fallbackTimer);
		fallbackTimer = timers.setTimeout(fallback, FALLBACK_MS);
		fallbackShortened = false;
	}

	function freeze(payload = {}) {
		if (isOffline()) return false;
		if (state === 'frozen') {
			// The hold after a thaw (server_freeze to a page arriving then).
			// Marked by `resumeAt`, which a restart's freeze never carries:
			// with 0 ms left (the resume is on its way) it is still the hold,
			// not the server going down again.
			if (Number(payload?.resumeAt) > 0 || Number(payload?.resumeInMs) > 0) {
				startHold(payload.resumeInMs);
				return true;
			}
			// A plain freeze: the server this page got back to is going
			// down again (a restart during the hold). Nothing it said
			// counts any more: wait for the next one.
			const wasBack = reconnected || holdUntil > 0 || fallbackShortened;
			reconnected = false;
			versionOk = false;
			stateSeen = false;
			serverShiftMs = null;
			versionTimer = clear(versionTimer);
			stateTimer = clear(stateTimer);
			if (holdUntil) {
				endHold();
				try { overlay?.setCountdown?.(null); } catch (_e) { /* no document */ }
			}
			if (wasBack) rearmFallback();
			return true;
		}
		if (state === 'thawing') finishThaw();
		state = 'frozen';
		frozenAt = now();
		frozenPerfAt = perfNow();
		disconnected = false;
		reconnected = false;
		versionOk = false;
		reloading = false;
		stateSeen = false;
		serverShiftMs = null;
		if (gameState) gameState.frozen = true;
		// (the fallback and the held keys first: whatever else fails, the
		// page never stays frozen, and nothing moves under the frost)
		rearmFallback();
		listenKeys(true);
		try { overlay?.show(); } catch (_e) { /* no document */ }
		iceTheScene();
		reiceTimer = timers.setInterval(iceTheScene, REICE_MS);
		try { network?.setUrgentReconnect?.(true); } catch (_e) { /* old manager */ }
		console.log(`[Ice] the realm is frozen (${payload?.reason || 'restart'})`);
		// A page arriving during the hold after a restart.
		if (Number(payload?.resumeInMs) > 0) startHold(payload.resumeInMs);
		return true;
	}

	/** The socket dropped. Expected while frozen: nothing to say. */
	function noteDisconnect() {
		if (state !== 'frozen') return false;
		disconnected = true;
		reconnected = false;
		versionOk = false;
		stateSeen = false;
		versionTimer = clear(versionTimer);
		stateTimer = clear(stateTimer);
		// (gone again mid-hold: the server says afresh when it is back,
		// and until then the fallback is for a server not coming back)
		if (holdUntil) {
			endHold();
			try { overlay?.setCountdown?.(null); } catch (_e) { /* no document */ }
		}
		if (fallbackShortened) rearmFallback();
		return true;
	}

	function noteConnect() {
		if (state !== 'frozen' || !disconnected) return false;
		reconnected = true;
		if (reloading) return true;
		// The server says which build it runs right after the handshake;
		// an old one (or a dev page) may not: thaw without it.
		versionTimer = clear(versionTimer);
		versionTimer = timers.setTimeout(() => { versionTimer = null; versionOk = true; maybeThaw(); }, VERSION_WAIT_MS);
		return true;
	}

	/**
	 * @returns {boolean} true when the ice deals with it (no mismatch banner)
	 */
	function noteServerVersion(serverVersion, clientVersion) {
		if (state !== 'frozen') return false;
		const server = String(serverVersion || '');
		const client = String(clientVersion || '');
		const mismatch = !!(server && client && server !== client);
		if (mismatch) {
			let reloadingNow = false;
			try { reloadingNow = reloadForNewBuild(server) === true; } catch (_e) { reloadingNow = false; }
			if (reloadingNow) {
				// Stay frozen until the page goes: nothing (a resume, a
				// version or board wait) may thaw this old build meanwhile.
				// Only the fallback lifts it, if the reload never happens.
				reloading = true;
				versionTimer = clear(versionTimer);
				stateTimer = clear(stateTimer);
				return true;
			}
		}
		versionTimer = clear(versionTimer);
		versionOk = true;
		maybeThaw();
		// (a new build we could not reload into: the usual banner says so)
		return !mismatch;
	}

	/**
	 * Back from the restart: the server says how far it moved its play
	 * clocks (server/world/worldClock.js thawNotice). Held countdowns move
	 * by that, not by how long this page happened to stay frozen — the
	 * page froze a moment after the server and thaws a moment after it.
	 */
	function noteServerThaw(payload) {
		if (state !== 'frozen') return false;
		const gap = Number(payload?.gapMs);
		if (Number.isFinite(gap) && gap >= 0) serverShiftMs = gap;
		// (an older server says nothing of a hold: thaw as soon as synced)
		if (Number(payload?.resumeInMs) > 0) startHold(payload.resumeInMs);
		return true;
	}

	/** The hold is over (`server_resume`): thaw once synced. */
	function noteServerResume() {
		if (state !== 'frozen') return false;
		endHold();
		noteBackOnline();
		maybeThaw();
		return true;
	}

	/**
	 * A board snapshot / update arrived. Counts once the socket is back —
	 * or during the hold, which only the restarted server announces: a
	 * page that loaded (or reloaded into a new build) then never saw a
	 * disconnect, but the board it got is the current one.
	 */
	function noteServerState() {
		if (state !== 'frozen' || (!reconnected && !holdUntil)) return;
		stateSeen = true;
		maybeThaw();
	}

	function maybeThaw() {
		if (state !== 'frozen' || reloading || !reconnected || !versionOk || holdUntil) return;
		if (stateSeen) { thaw(); return; }
		if (!stateTimer) stateTimer = timers.setTimeout(() => { stateTimer = null; stateSeen = true; maybeThaw(); }, STATE_WAIT_MS);
	}

	function stopFrozenMachinery() {
		fallbackTimer = clear(fallbackTimer);
		stateTimer = clear(stateTimer);
		versionTimer = clear(versionTimer);
		reiceTimer = clear(reiceTimer, 'clearInterval');
		endHold();
		fallbackShortened = false;
		listenKeys(false);
		try { network?.setUrgentReconnect?.(false); } catch (_e) { /* old manager */ }
		lastFrozenForMs = Math.max(0, now() - frozenAt);
		perfFrozenTotal += Math.max(0, perfNow() - frozenPerfAt);
		if (gameState) {
			gameState.frozen = false;
			// The falling piece's clock was held too: no catch-up drop.
			if (gameState.currentTetromino) gameState.currentTetromino.lastFallTime = now();
		}
	}

	function melt() {
		try { overlay?.melt(THAW_MS); } catch (_e) { /* no document */ }
		const start = perfNow();
		const step = () => {
			if (state !== 'thawing') return;
			const t = Math.min(1, (perfNow() - start) / THAW_MS);
			try { iceScene?.setAmount(1 - t); } catch (_e) { /* scene gone */ }
			if (t < 1 && raf) raf(step);
		};
		if (raf) raf(step);
		thawTimer = timers.setTimeout(finishThaw, THAW_MS);
	}

	function beginThaw() {
		stopFrozenMachinery();
		state = 'thawing';
		try { melt(); } catch (err) {
			console.warn('[Ice] melt failed:', err);
			thawTimer = clear(thawTimer);
			thawTimer = timers.setTimeout(finishThaw, 0);
		}
		const frozenFor = lastFrozenForMs;
		// (the server's own gap when it said; else the time spent frozen)
		const info = { frozenForMs: frozenFor, clockShiftMs: serverShiftMs != null ? serverShiftMs : frozenFor };
		serverShiftMs = null;
		for (const fn of thawListeners) {
			try { fn(frozenFor, info); } catch (err) { console.warn('[Ice] thaw listener failed:', err); }
		}
		return frozenFor;
	}

	/** Back, synced: crack, melt, carry on. */
	function thaw() {
		if (state !== 'frozen') return false;
		const frozenFor = beginThaw();
		console.log(`[Ice] thawed after ${(frozenFor / 1000).toFixed(1)}s`);
		return true;
	}

	function finishThaw() {
		thawTimer = clear(thawTimer);
		try { iceScene?.restore(); } catch (_e) { /* scene gone */ }
		try { overlay?.remove(); } catch (_e) { /* no document */ }
		state = 'live';
		quietUntil = announceLost ? 0 : now() + QUIET_AFTER_THAW_MS;
		if (announceLost) {
			announceLost = false;
			const connected = (() => { try { return network?.isConnected?.() === true; } catch (_e) { return false; } })();
			if (!connected && gameState) {
				// (said now: the drop was kept quiet while frozen)
				gameState.connectionLost = false;
				noteConnectionLost(gameState, { toast });
			}
		}
	}

	/** Not back in time: lift the ice and say what is going on. */
	function fallback() {
		fallbackTimer = null;
		if (state !== 'frozen') return;
		announceLost = true;
		beginThaw();
		console.warn('[Ice] the server did not come back in time; lifting the ice');
	}

	return {
		state: () => state,
		/** Frozen or still melting: toasts wait. */
		isIced: () => state !== 'live',
		isFrozen: () => state === 'frozen',
		freeze,
		thaw,
		fallback,
		noteDisconnect,
		noteConnect,
		noteServerVersion,
		noteServerThaw,
		noteServerResume,
		noteServerState,
		/** Is the server holding play after its restart (counting down)? */
		isHolding: () => state === 'frozen' && holdUntil > 0,
		/** @returns {number} how long the last freeze lasted (ms) */
		lastFrozenForMs: () => lastFrozenForMs,
		/**
		 * `fn(frozenForMs, { frozenForMs, clockShiftMs })` on every thaw:
		 * `clockShiftMs` is how far the server moved its play clocks.
		 * @returns {Function} unsubscribe
		 */
		onThaw(fn) {
			if (typeof fn !== 'function') return () => {};
			thawListeners.add(fn);
			return () => thawListeners.delete(fn);
		},
		/** Animation time with every freeze taken out (held while frozen). */
		animTime(t) {
			if (state === 'frozen') return frozenPerfAt - perfFrozenTotal;
			return t - perfFrozenTotal;
		},
		/** May this toast show? */
		allowToast(message) {
			if (state !== 'live') return false;
			if (now() < quietUntil && (message === CONNECTION_LOST_TEXT || message === RECONNECTED_TEXT)) return false;
			return true;
		},
		/** Tests. */
		dispose() {
			if (state === 'frozen') stopFrozenMachinery();
			thawTimer = clear(thawTimer);
			state = 'live';
			thawListeners.clear();
		},
	};
}
