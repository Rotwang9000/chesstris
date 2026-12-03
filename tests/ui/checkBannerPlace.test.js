/**
 * @jest-environment jsdom
 *
 * The defender's CHECK banner never covers the middle of the screen,
 * where the camera brings the king and the attacker beside it (seen
 * 2026-12-03 at 760x520: the banner covered the pieces to tap).
 */

import { bannerTop } from '../../public/js/checkAlert.js';

test('a tall screen: docked under the top HUD as before', () => {
	expect(bannerTop(150, 70, 900)).toBe(160);
});

test('a short screen: it rides up over the HUD rather than the king', () => {
	const vh = 520;
	const h = 40;
	const top = bannerTop(230, h, vh);
	expect(top + h).toBeLessThanOrEqual(vh / 2 - 60);
	expect(top).toBeGreaterThanOrEqual(8);
});

test('never off the top of the screen', () => {
	expect(bannerTop(0, 300, 400)).toBe(8);
});
