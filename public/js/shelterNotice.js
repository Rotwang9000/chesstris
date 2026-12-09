/**
 * "Your kingdom is sheltered": the words for captureShield's shelter
 * (server/world/captureShield.js), shown a moment after a kingdom is
 * set down (first join, return after a while away, or a stowed kingdom
 * restored), once the arrival has settled.
 *
 * Besides the one toast, a small countdown line sits in the Next Piece
 * panel for as long as the shelter lasts (a raid playtest, 2026-12-03:
 * after the toast there was no telling how long was left). It goes the
 * moment the server says the shelter is over (the ruler captured or
 * checked someone), from the `sheltered` flag on our player record.
 */

import { showToastMessage } from './showToastMessage.js';

export const SHELTER_CHIP_ID = 'shelter-countdown';
const PANEL_ID = 'next-tetromino-display';
/** The server's flag may lag a fresh shelter by a broadcast: trust a "no" only after this. */
const TRUST_FLAG_AFTER_MS = 4000;

export function shelterText(ms) {
	const secs = Math.round(Number(ms) / 1000);
	return `Your kingdom is sheltered for ${secs}s: no one can take your pieces yet. Capturing or checking a king ends the shelter.`;
}

/** "1:05", or "45s" under a minute. */
export function shelterClockText(ms) {
	const secs = Math.max(0, Math.ceil(Number(ms) / 1000) || 0);
	const t = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
	return `\u{1F6E1} Sheltered ${t}`;
}

const clock = { endsAt: 0, startedAt: 0, timer: null, getState: null };

/**
 * Thawed after a server restart: the shelter clock was held, so it ends
 * that much later (the server moved `shelteredUntil` on by the same).
 */
export function holdShelterClock(frozenForMs, now = Date.now()) {
	if (!clock.endsAt || !(frozenForMs > 0)) return;
	// A clock can't have been held longer than it has existed: one started
	// while frozen (a join during the hold after a restart — the server
	// gives its time from the resume) moves only by its own frozen part.
	const held = Math.min(frozenForMs, Math.max(0, now - clock.startedAt));
	clock.endsAt += held;
	clock.startedAt += held;
}

function localRecord(gameState) {
	const id = gameState?.localPlayerId;
	const players = gameState?.players;
	if (id == null || !players) return null;
	if (Array.isArray(players)) return players.find(p => p && String(p.id) === String(id)) || null;
	return players[String(id)] || null;
}

function chipEl(create) {
	let el = document.getElementById(SHELTER_CHIP_ID);
	if (el || !create) return el;
	const panel = document.getElementById(PANEL_ID);
	if (!panel) return null;
	el = document.createElement('div');
	el.id = SHELTER_CHIP_ID;
	el.title = 'No one can take your pieces until this runs out. Capturing or checking a king ends it early. '
		+ 'For your first 10 minutes, a king caught in check slips away home (twice) instead of the kingdom falling.';
	const hint = document.getElementById('next-piece-hint');
	if (hint && hint.parentNode === panel) hint.after(el);
	else panel.appendChild(el);
	return el;
}

/** Stop the countdown and take the line away. */
export function endShelterClock() {
	if (clock.timer) clearInterval(clock.timer);
	clock.timer = null;
	clock.endsAt = 0;
	const el = chipEl(false);
	if (el) el.remove();
}

/** One tick: redraw, or end when the time is up or the server says it is over. */
export function tickShelterClock(now = Date.now()) {
	if (!clock.endsAt) return false;
	// Frozen for a server restart (js/ice/): the shelter is held too.
	const st = clock.getState ? clock.getState() : null;
	if (st && st.frozen) return true;
	const left = clock.endsAt - now;
	const rec = localRecord(clock.getState ? clock.getState() : null);
	const serverSaysOver = rec && rec.sheltered === false && now - clock.startedAt >= TRUST_FLAG_AFTER_MS;
	if (left <= 0 || serverSaysOver) {
		endShelterClock();
		return false;
	}
	const el = chipEl(true);
	if (el) {
		el.textContent = shelterClockText(left);
		if (left < 15000) el.dataset.ending = '1';
		else delete el.dataset.ending;
	}
	return true;
}

/** Count down `ms` of shelter in the Next Piece panel. */
export function startShelterClock(ms, { now = Date.now(), getState = () => window.gameState } = {}) {
	endShelterClock();
	if (!(Number(ms) > 5000)) return false;
	clock.startedAt = now;
	clock.endsAt = now + Number(ms);
	clock.getState = getState;
	tickShelterClock(now);
	clock.timer = setInterval(() => tickShelterClock(), 1000);
	return true;
}

/** Announce a shelter of `ms` (nothing for 5 s or less). Returns whether it will. */
export function announceShelter(ms, { delayMs = 3000, toast = showToastMessage, countdown = true } = {}) {
	if (!(Number(ms) > 5000)) return false;
	if (countdown) startShelterClock(ms);
	const text = shelterText(Number(ms) - delayMs);
	setTimeout(() => {
		try { toast(text, { duration: 6000, variant: 'success' }); } catch (_e) { /* best-effort */ }
	}, delayMs);
	return true;
}
