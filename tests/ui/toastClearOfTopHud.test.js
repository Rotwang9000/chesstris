/**
 * @jest-environment jsdom
 *
 * A toast moved out of the way of a tip or the falling piece must not
 * land on the top HUD (2026-12-03, 360x640 phone: two toasts dodging a
 * tip went above it, over the Longship card).
 */

let T;
const boxes = new Map();
function place(el, [left, top, right, bottom]) { boxes.set(el, { left, top, right, bottom, width: right - left, height: bottom - top }); }

beforeAll(() => {
	Object.defineProperty(window, 'innerHeight', { value: 640, configurable: true });
	Object.defineProperty(window, 'innerWidth', { value: 360, configurable: true });
	Element.prototype.getBoundingClientRect = function () {
		if (this.id === 'toast-container') {
			// the stack of toasts sits `bottom` px up from the screen's foot
			const h = 150;
			const bottom = parseFloat(this.style.bottom) || 20;
			const top = 640 - bottom - h;
			return { left: 12, right: 348, top, bottom: top + h, width: 336, height: h };
		}
		return boxes.get(this) || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
	};
});

beforeEach(async () => {
	jest.resetModules();
	jest.useFakeTimers();
	document.body.innerHTML = '<div id="longship-button"></div><div class="one-time-tip"></div>';
	place(document.getElementById('longship-button'), [214, 193, 352, 235]);
	T = await import('../../public/js/showToastMessage.js');
});
afterEach(() => { T.setToastAvoider(null); T.setToastAvoidExtra(null); jest.useRealTimers(); });

const containerTop = () => document.getElementById('toast-container').getBoundingClientRect().top;
const onLongship = () => { const t = containerTop(); return t < 235 && t + 150 > 193; };

test('no room below a tip: the toast stays off the Longship card rather than going above the tip', () => {
	place(document.querySelector('.one-time-tip'), [12, 388, 348, 508]);
	T.showToastMessage('one', 8000);
	expect(onLongship()).toBe(false);
});

test('dodging the falling piece never puts it on the top HUD', () => {
	document.querySelector('.one-time-tip').remove();
	T.setToastAvoider(() => ({ left: 100, top: 520, right: 260, bottom: 600 }));     // the ship
	T.setToastAvoidExtra(() => [{ left: 0, top: 30, right: 360, bottom: 80 }]);      // the piece, falling high up
	T.showToastMessage('one', 8000);
	expect(onLongship()).toBe(false);
});
