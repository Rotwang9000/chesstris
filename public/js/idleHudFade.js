/**
 * Idle HUD fade (touch screens only).
 *
 * Owner (2026-11): "hide controls when not in use perhaps". After a few
 * seconds without a touch, the controls nobody is using step back: the
 * round buttons (☰, sound, recent activity, view stick), the PLAYERS
 * edge tab and the little tool row of the Next piece panel fade to low
 * opacity. Any touch, pointer or key activity brings them straight back.
 *
 * What stays at full strength, and why:
 *   - the Next piece panel itself: it is the turn indicator ("Tetris
 *     turn", "Tap to start tetris turn"), the one thing on the HUD
 *     that says whose move it is;
 *   - the Longship card: its ring is the ship's readiness, and the
 *     owner turned down a see-through card once already (75% opacity
 *     let the world muddy it: shipControls.js keeps it opaque);
 *   - Skip / Detonate / Cancel Detonation, the piece card, the touch
 *     pad, toasts and tips: actions and messages, never decoration.
 *
 * Only opacity changes: a faded control keeps its place and its hit
 * area, so the first tap on it works (the tap's pointerdown also wakes
 * the HUD, in the capture phase, before the click lands).
 *
 * Never idle while something wants the player's eye: an open dialog or
 * scrim, the ☰ menu, the Players drawer, the activity sheet, the
 * Paintings menu, a tip, the CHECK! alert, Cancel Detonation, the
 * promotion overlay, the welcome card. The fade is a slow transition
 * (none under prefers-reduced-motion): `html[data-hud-idle]` in the UI
 * theme (index.html).
 */

export const IDLE_MS = 6000;
const TICK_MS = 1000;
const ATTR = 'hudIdle'; // html[data-hud-idle="1"]
const TOUCH = '(pointer: coarse)';
const ACTIVITY = ['pointerdown', 'pointermove', 'touchstart', 'keydown', 'wheel'];

// Anything up that must not have faded controls around it.
const BLOCKERS = [
	'html[data-hud-menu="open"]',
	'#check-alert-banner',
	'#pawn-detonate-cancel-btn',
	'#frozen-pawn-promotion-overlay',
	'#tutorial-message',
	'.tx-scrim',
	'.tx-dialog',
	'.one-time-tip',
	'#activity-log-panel[data-open]',
	'#paintings-setting-menu',
	'#unified-player-bar[style*="translateX(0"]',
];

let lastActivity = 0;
let timer = null;
let started = false;
let unlisten = null;

function now() { return Date.now(); }

/** On screen: neither it nor a parent hidden (a dialog kept in the page shut). */
function shown(el) {
	if (!el) return false;
	const doc = el.ownerDocument;
	// (the root itself, for the ☰ menu selector)
	if (el === doc.documentElement) return true;
	const view = doc.defaultView;
	const first = view?.getComputedStyle?.(el);
	if (first && first.visibility === 'hidden') return false;
	for (let p = el; p && p !== doc.body && p !== doc.documentElement; p = p.parentElement) {
		if (p.style && p.style.display === 'none') return false;
		const cs = view?.getComputedStyle?.(p);
		if (cs && cs.display === 'none') return false;
	}
	return true;
}

/** Is a dialog, menu or important prompt up (exported for tests)? */
export function hudBusy(doc = document) {
	for (const sel of BLOCKERS) {
		let els;
		try { els = doc.querySelectorAll(sel); } catch (_e) { continue; }
		for (const el of els) if (shown(el)) return true;
	}
	return false;
}

/** Is the HUD faded right now (exported for tests). */
export function isHudIdle(doc = document) {
	return doc.documentElement.dataset[ATTR] === '1';
}

function setIdle(doc, idle) {
	const root = doc.documentElement;
	if (idle) { if (root.dataset[ATTR] !== '1') root.dataset[ATTR] = '1'; }
	else if (ATTR in root.dataset) delete root.dataset[ATTR];
}

/** Any activity: the controls come back now, and the clock restarts. */
export function noteActivity(doc = document, at = now()) {
	lastActivity = at;
	setIdle(doc, false);
}

/** One look at the clock and the screen (exported for tests). */
export function tickIdle(doc = document, at = now()) {
	if (hudBusy(doc)) { lastActivity = at; setIdle(doc, false); return false; }
	const idle = at - lastActivity >= IDLE_MS;
	setIdle(doc, idle);
	return idle;
}

function touchScreen(win) {
	try { return !!win.matchMedia?.(TOUCH)?.matches; } catch (_e) { return false; }
}

/**
 * Start watching (idempotent). Does nothing on a desktop: a mouse user
 * hovers and the HUD has room there.
 */
export function startIdleHudFade(win = typeof window !== 'undefined' ? window : null) {
	if (started || !win || !win.document) return false;
	if (!touchScreen(win)) return false;
	started = true;
	const doc = win.document;
	lastActivity = now();
	const wake = () => noteActivity(doc);
	for (const type of ACTIVITY) doc.addEventListener(type, wake, { capture: true, passive: true });
	unlisten = () => { for (const type of ACTIVITY) doc.removeEventListener(type, wake, { capture: true }); };
	timer = win.setInterval(() => { try { tickIdle(doc); } catch (_e) { /* best-effort */ } }, TICK_MS);
	return true;
}

/** Stop and bring everything back (tests). */
export function stopIdleHudFade(doc = typeof document !== 'undefined' ? document : null) {
	if (timer) clearInterval(timer);
	timer = null;
	if (unlisten) unlisten();
	unlisten = null;
	started = false;
	if (doc) setIdle(doc, false);
}
