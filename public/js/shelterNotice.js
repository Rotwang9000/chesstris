/**
 * "Your kingdom is sheltered": the words for captureShield's shelter
 * (server/world/captureShield.js), shown a moment after a kingdom is
 * set down (first join, return after a while away, or a stowed kingdom
 * restored), once the arrival has settled.
 */

import { showToastMessage } from './showToastMessage.js';

export function shelterText(ms) {
	const secs = Math.round(Number(ms) / 1000);
	return `Your kingdom is sheltered for ${secs}s: no one can take your pieces yet. Capturing or checking a king ends the shelter.`;
}

/** Announce a shelter of `ms` (nothing for 5 s or less). Returns whether it will. */
export function announceShelter(ms, { delayMs = 3000, toast = showToastMessage } = {}) {
	if (!(Number(ms) > 5000)) return false;
	const text = shelterText(Number(ms) - delayMs);
	setTimeout(() => {
		try { toast(text, { duration: 6000, variant: 'success' }); } catch (_e) { /* best-effort */ }
	}, delayMs);
	return true;
}
