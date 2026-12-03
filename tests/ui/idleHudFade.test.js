/**
 * @jest-environment jsdom
 *
 * HUD audit (Dec 2026):
 *   • touch screens: the controls nobody is using fade back after a few
 *     idle seconds, return on any touch, never while a dialog, menu or
 *     important prompt is up, and never stop taking taps;
 *   • the UI theme gives the small touch controls thumb-sized hit areas
 *     and fades only what it should;
 *   • a one-time tip moves out of the way when the HUD grows under it.
 */

const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');

let F;
beforeEach(async () => {
	jest.resetModules();
	document.body.innerHTML = '';
	delete document.documentElement.dataset.hudIdle;
	delete document.documentElement.dataset.hudMenu;
	F = await import('../../public/js/idleHudFade.js');
});
afterEach(() => {
	F.stopIdleHudFade(document);
	jest.useRealTimers();
});

describe('idle HUD fade', () => {
	test('fades after IDLE_MS without activity and wakes on any activity', () => {
		F.noteActivity(document, 1000);
		expect(F.tickIdle(document, 1000 + F.IDLE_MS - 1)).toBe(false);
		expect(F.isHudIdle(document)).toBe(false);
		expect(F.tickIdle(document, 1000 + F.IDLE_MS)).toBe(true);
		expect(document.documentElement.dataset.hudIdle).toBe('1');
		F.noteActivity(document, 1000 + F.IDLE_MS + 5);
		expect(F.isHudIdle(document)).toBe(false);
	});

	test.each([
		['the ☰ menu', () => { document.documentElement.dataset.hudMenu = 'open'; }],
		['the CHECK! alert', () => { document.body.innerHTML = '<div id="check-alert-banner">CHECK!</div>'; }],
		['Cancel Detonation', () => { document.body.innerHTML = '<div id="turn-action-stack"><button id="pawn-detonate-cancel-btn">Cancel</button></div>'; }],
		['the promotion overlay', () => { document.body.innerHTML = '<div id="frozen-pawn-promotion-overlay"></div>'; }],
		['a dialog', () => { document.body.innerHTML = '<div class="tx-scrim"><div class="tx-dialog">Battle</div></div>'; }],
		['a tip', () => { document.body.innerHTML = '<div class="one-time-tip">Tip</div>'; }],
		['the Players drawer', () => { document.body.innerHTML = '<div id="unified-player-bar" style="transform: translateX(0px)"></div>'; }],
		['the activity sheet', () => { document.body.innerHTML = '<div id="activity-log-panel" data-open="1"></div>'; }],
	])('never idle while %s is up', (_name, open) => {
		F.noteActivity(document, 0);
		open();
		expect(F.hudBusy(document)).toBe(true);
		expect(F.tickIdle(document, F.IDLE_MS * 10)).toBe(false);
		expect(F.isHudIdle(document)).toBe(false);
	});

	test('a prompt that comes up while faded brings the controls back', () => {
		F.noteActivity(document, 0);
		F.tickIdle(document, F.IDLE_MS);
		expect(F.isHudIdle(document)).toBe(true);
		document.body.innerHTML = '<div id="check-alert-banner">CHECK!</div>';
		F.tickIdle(document, F.IDLE_MS + 1000);
		expect(F.isHudIdle(document)).toBe(false);
		// and the idle clock starts again once it has gone
		document.body.innerHTML = '';
		expect(F.tickIdle(document, F.IDLE_MS + 2000)).toBe(false);
		expect(F.tickIdle(document, F.IDLE_MS * 2 + 1000)).toBe(true);
	});

	test('a dialog kept in the page but hidden does not block', () => {
		document.body.innerHTML = '<div style="display: none"><div class="tx-dialog">x</div></div><div class="tx-scrim" style="display:none"></div>';
		expect(F.hudBusy(document)).toBe(false);
	});

	test('desktop (fine pointer): never starts', () => {
		window.matchMedia = () => ({ matches: false });
		expect(F.startIdleHudFade(window)).toBe(false);
	});

	test('touch: fades on its own, and the first tap on a faded button wakes the HUD and presses it', () => {
		jest.useFakeTimers();
		window.matchMedia = (q) => ({ matches: q === '(pointer: coarse)' });
		const btn = document.createElement('button');
		btn.id = 'audio-mute-toggle';
		btn.className = 'tx-round-btn';
		const clicked = jest.fn();
		btn.addEventListener('click', clicked);
		document.body.appendChild(btn);
		expect(F.startIdleHudFade(window)).toBe(true);
		expect(F.startIdleHudFade(window)).toBe(false); // idempotent
		jest.advanceTimersByTime(F.IDLE_MS + 1500);
		expect(F.isHudIdle(document)).toBe(true);
		// the tap: pointerdown (capture, on the document) then click
		btn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
		expect(F.isHudIdle(document)).toBe(false);
		btn.click();
		expect(clicked).toHaveBeenCalledTimes(1);
		// a touch anywhere (not only on a control) counts too
		jest.advanceTimersByTime(F.IDLE_MS + 1500);
		expect(F.isHudIdle(document)).toBe(true);
		document.body.dispatchEvent(new Event('touchstart', { bubbles: true }));
		expect(F.isHudIdle(document)).toBe(false);
	});
});

describe('UI theme rules', () => {
	const idleRule = html.match(/html\[data-hud-idle="1"\] :is\(([^)]*)\)\s*\{([^}]*)\}/);

	test('fades the round buttons and the Players tab, by opacity only', () => {
		expect(idleRule).not.toBeNull();
		const [, targets, body] = idleRule;
		for (const id of ['#hud-menu-toggle', '#audio-mute-toggle', '#activity-log-toggle', '#view-stick-toggle', '#player-bar-tab']) {
			expect(targets).toContain(id);
		}
		expect(body).toMatch(/opacity:\s*0\.\d+/);
		// never untappable, never gone
		expect(body).not.toMatch(/pointer-events|visibility|display/);
	});

	test('never fades the turn indicator, the Longship card, the turn buttons or the piece card', () => {
		const targets = idleRule[1];
		for (const id of ['#next-tetromino-display,', '#longship-button', '#turn-action-stack', '#pawn-detonate', '#selected-piece-card', '#touch-control-pad']) {
			expect(targets).not.toContain(id);
		}
		// (the panel's little tool row may fade; the panel itself does not)
		expect(html).toMatch(/html\[data-hud-idle="1"\] #next-tetromino-display \.tx-hud-tools \{/);
		expect(html).not.toMatch(/html\[data-hud-idle="1"\] #next-tetromino-display \{/);
	});

	test('prefers-reduced-motion: no fade transition', () => {
		expect(html).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*html\[data-hud-idle="1"\][^{]*\{ transition: none !important; \}/);
	});

	test('touch screens: the small controls get thumb-sized hit areas', () => {
		const coarse = html.slice(html.indexOf('thumb-sized hit areas for the small controls'));
		const block = coarse.slice(0, coarse.indexOf('/* A phone upright with a piece selected'));
		expect(block).toMatch(/\.tx-hud-tool \{[^}]*width: 38px; height: 30px/);
		expect(block).toMatch(/\.tx-hud-tool::after \{[^}]*inset: -7px -2px/); // 42 x 44
		expect(block).toMatch(/\.tx-hud-tool\[aria-label="View joystick"\] \{ display: none; \}/);
		expect(block).toMatch(/#player-bar-tab::after \{[^}]*right: -14px/); // 30 + 14 = 44
		expect(block).toMatch(/#session-warning::after, \.advertise-link::after \{[^}]*inset: -10px -2px/);
	});

	test('upright phone, piece selected: the round buttons wait under the card', () => {
		expect(html).toMatch(/body:has\(#selected-piece-card\[style\*="display: block"\]\) :is\(\.game-title, #hud-menu-toggle, #audio-mute-toggle, #activity-log-toggle, #view-stick-toggle\) \{ visibility: hidden; \}/);
	});
});

describe('mute button mount', () => {
	test('starts the idle fade with the round buttons', () => {
		const src = fs.readFileSync(path.join(__dirname, '../../public/js/audio/muteButton.js'), 'utf8');
		expect(src).toMatch(/import \{ startIdleHudFade \} from '\.\.\/idleHudFade\.js'/);
		expect(src).toMatch(/startIdleHudFade\(\);/);
	});
});

describe('one-time tip', () => {
	test('moves down out of the way when the stack under Next piece grows (Detonate joins it)', async () => {
		jest.useFakeTimers();
		localStorage.clear();
		Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
		Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
		window.matchMedia = (q) => ({ matches: q === '(pointer: coarse)' });
		document.body.innerHTML = '<div id="next-piece-hint"></div><div id="turn-action-stack"></div>';
		const stack = document.getElementById('turn-action-stack');
		let bottom = 208;
		stack.getBoundingClientRect = () => ({ left: 240, right: 382, top: 166, bottom, width: 142, height: bottom - 166 });
		const { updateNextPieceHint } = await import('../../public/js/tetromino/nextPiece.js');
		updateNextPieceHint({ turnPhase: 'chess' });
		const tip = document.querySelector('.one-time-tip');
		expect(tip).not.toBeNull();
		expect(tip.style.top).toBe('218px');
		bottom = 317; // + DETONATE PAWN
		jest.advanceTimersByTime(450);
		expect(tip.style.top).toBe('327px');
		// dismissed: it stops following
		document.body.click();
		jest.advanceTimersByTime(1000);
		expect(document.querySelector('.one-time-tip')).toBeNull();
	});
});
