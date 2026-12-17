/**
 * Sudden death on the page (server/battle/suddenDeath.js decides it).
 *
 * The server puts `suddenDeath: { startedAt, endsAt, seats, outcome }`
 * in the battle's public sea (server clock times). While it runs the sea
 * HUD turns red and counts down ("⚔ Sudden death — first capture wins ·
 * 0:42"); when it starts, a big flash says so once; if it ends level, a
 * toast says the sea rises again. The results card says how it was won.
 *
 * The countdown is the sea HUD's, so it holds while the realm is frozen
 * (seaOverlay's frame loop stops) and takes the server's new times after
 * a restart (a fresher sea).
 */

import { seaTimeAt } from './battleRules.js';

const FLASH_ID = 'tetches-sudden-death-flash';
const FLASH_MS = 3400;
/**
 * Over a painting card (11000, which on a portrait phone first shows
 * nearly full-width over the board) and the activity log (11500), under
 * the check banner (11900) and the dialogs (12000+). A playtest
 * (2026-12-10) had a "Longship lost" painting land in the same instant
 * and hide the whole announcement.
 */
const FLASH_Z = '11700';

export const SUDDEN_DEATH_TITLE = '⚔ Sudden death — first capture wins';
/** The rule, for the short banner on narrow screens. */
export const SUDDEN_DEATH_SHORT = '⚔ First capture wins';
export const SUDDEN_DEATH_LEVEL_TEXT = '⚖ Sudden death: the armies are level — the sea rises again';

/** Is sudden death running at `now` (server clock)? */
export function suddenDeathRunning(sea, now) {
	const sd = sea && sea.suddenDeath;
	if (!sd || sd.outcome) return false;
	return Number.isFinite(sd.endsAt) && now < sd.endsAt;
}

function clock(ms) {
	const s = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * The moment to draw the sea at. Sudden death halts it by moving every
 * later sink time on by its length (server sea.pauseSea), so the sea's
 * own clock, read at `now`, would replay the last stretch of its path
 * over water that has already gone. While it runs the sea is drawn at
 * the end of sudden death instead: exactly where it stood when it halted,
 * and where it picks up again if the armies are level.
 */
export function seaDrawTime(sea, now) {
	return seaTimeAt(sea, now);
}

/**
 * The HUD line while it runs, or '' (the sea's own line then). `compact`
 * (phones, landscape phones): the short form, so the clock never falls
 * off the end of a narrow banner. It keeps the rule rather than the name:
 * the red banner and the flash already say it is sudden death, and a
 * phone player who missed the flash still needs to know what wins.
 */
export function suddenDeathHudText(sea, now, { compact = false } = {}) {
	if (!suddenDeathRunning(sea, now)) return '';
	const left = clock(sea.suddenDeath.endsAt - now);
	return compact ? `${SUDDEN_DEATH_SHORT} · ${left}` : `${SUDDEN_DEATH_TITLE} · ${left}`;
}

/** Big, brief, centred: sudden death has begun. */
export function flashSuddenDeath(doc = (typeof document !== 'undefined' ? document : null)) {
	if (!doc || !doc.body) return null;
	doc.getElementById(FLASH_ID)?.remove();
	const flash = doc.createElement('div');
	flash.id = FLASH_ID;
	flash.setAttribute('role', 'alert');
	const narrow = typeof window !== 'undefined' && window.innerWidth < 600;
	Object.assign(flash.style, {
		position: 'fixed',
		left: '0',
		right: '0',
		margin: '0 auto',
		width: 'max-content',
		maxWidth: 'calc(100vw - 24px)',
		top: '30%',
		padding: narrow ? '12px 16px' : '16px 28px',
		borderRadius: '14px',
		background: 'rgba(60, 6, 6, 0.9)',
		border: '2px solid rgba(255, 90, 70, 0.9)',
		color: '#ffe3dc',
		fontSize: narrow ? '18px' : '26px',
		fontWeight: '700',
		textAlign: 'center',
		zIndex: FLASH_Z,
		pointerEvents: 'none',
		boxShadow: '0 0 32px rgba(255, 60, 40, 0.45)',
		transition: 'opacity 400ms ease',
	});
	flash.textContent = SUDDEN_DEATH_TITLE;
	const sub = doc.createElement('div');
	Object.assign(sub.style, { fontSize: narrow ? '12px' : '15px', fontWeight: '400', marginTop: '6px', opacity: '0.9' });
	sub.textContent = 'The sea holds still. No capture in time: the bigger army wins.';
	flash.appendChild(sub);
	doc.body.appendChild(flash);
	setTimeout(() => { flash.style.opacity = '0'; }, FLASH_MS - 400);
	setTimeout(() => flash.remove(), FLASH_MS);
	return flash;
}

/**
 * A battle's sea changed (`battle_sea`, a reconnect, a fresher record):
 * say what sudden death just did. A battle has at most one sudden death,
 * so its start is flashed once per battle — kept in sessionStorage too,
 * so a restart (its clock moves) or a reload into a new build mid-way
 * doesn't flash it again.
 * @returns {'started'|'level'|null}
 */
const FLASHED_KEY = 'tetches-sudden-death-flashed:';
const announced = new Set();
function alreadyFlashed(battleId) {
	if (announced.has(battleId)) return true;
	try { return !!globalThis.sessionStorage?.getItem(FLASHED_KEY + battleId); } catch (_e) { return false; }
}
function markFlashed(battleId) {
	announced.add(battleId);
	try { globalThis.sessionStorage?.setItem(FLASHED_KEY + battleId, '1'); } catch (_e) { /* private mode */ }
}
export function noteSuddenDeathChange(battleId, previous, next, { flash = flashSuddenDeath, toast = null } = {}) {
	const was = previous && previous.suddenDeath;
	const sd = next && next.suddenDeath;
	if (!sd) return null;
	const key = String(battleId);
	if (!sd.outcome) {
		if (alreadyFlashed(key)) return null;
		markFlashed(key);
		// (a page arriving with seconds left still gets the HUD countdown)
		try { flash(); } catch (_e) { /* no document */ }
		return 'started';
	}
	if (sd.outcome === 'level' && was && !was.outcome) {
		if (typeof toast === 'function') toast(SUDDEN_DEATH_LEVEL_TEXT, { duration: 6000 });
		return 'level';
	}
	return null;
}

/** "14–11" (or "14–11–9"): the deciding scores, best first. */
function tally(scores) {
	const values = Object.values(scores || {}).map(Number).filter(Number.isFinite).sort((a, b) => b - a);
	return values.length >= 2 ? values.join('–') : '';
}

/**
 * The results card's line for a battle sudden death decided, or null.
 * The server sends `results.suddenDeath = { outcome, scores? }` (scores:
 * { material, captures, moves }, each { seatId: n }) and `tiebreak`.
 * @param {Object} results  `battle_finished` results ({ reason, tiebreak })
 * @param {string} winnerName
 * @param {boolean} isMe     the viewer won
 */
export function suddenDeathOutcomeLine(results, winnerName, isMe) {
	if (results?.reason !== 'sudden_death') return null;
	const who = isMe ? 'You' : (winnerName || 'Someone');
	const scores = results.suddenDeath?.scores || null;
	const by = (key) => {
		const t = tally(scores?.[key] || (key === 'material' ? results.material : null));
		return t ? ` (${t})` : '';
	};
	switch (results.tiebreak) {
		case 'first_capture': return `${who} took the first piece in sudden death.`;
		case 'material': return `${who} won on material after sudden death${by('material')}.`;
		case 'captures': return `${who} won sudden death on captures${by('captures')} — the armies were level.`;
		case 'moves': return `${who} won sudden death on moves${by('moves')} — armies and captures were level.`;
		default: return null;
	}
}

/** The draw card's line when sudden death ended level and the sea took the last kings, or null. */
export function suddenDeathLevelDrawLine(results) {
	const level = results?.suddenDeath?.outcome === 'level'
		|| (!results?.suddenDeath && results?.material && results?.tiebreak === 'drowned_together');
	if (!level) return null;
	const kings = (results?.standings || []).length > 2 ? 'the last kings' : 'both kings';
	return `Sudden death ended level — the sea took ${kings} together.`;
}

/** Tests. */
export function resetSuddenDeathView() {
	announced.clear();
	try {
		const store = globalThis.sessionStorage;
		for (let i = store.length - 1; i >= 0; i--) {
			const k = store.key(i);
			if (k && k.startsWith(FLASHED_KEY)) store.removeItem(k);
		}
	} catch (_e) { /* no storage */ }
}
