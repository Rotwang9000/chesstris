/**
 * @jest-environment jsdom
 *
 * A new kingdom's shelter shows a countdown in the Next Piece panel
 * (2026-12-03: after the one toast there was no telling how long was
 * left), which goes when the time is up or when the server's
 * `sheltered` flag says the ruler struck first.
 */

import {
	startShelterClock, tickShelterClock, endShelterClock, shelterClockText, announceShelter, SHELTER_CHIP_ID,
} from '../../public/js/shelterNotice.js';

const chip = () => document.getElementById(SHELTER_CHIP_ID);

beforeEach(() => {
	jest.useFakeTimers();
	document.body.innerHTML = '<div id="next-tetromino-display"><div id="next-piece-hint"></div><div id="tetromino-controls-hint"></div></div>';
});
afterEach(() => {
	endShelterClock();
	jest.useRealTimers();
});

test('the clock reads minutes then seconds', () => {
	expect(shelterClockText(90000)).toMatch(/Sheltered 1:30$/);
	expect(shelterClockText(44100)).toMatch(/Sheltered 45s$/);
	expect(shelterClockText(-5)).toMatch(/Sheltered 0s$/);
});

test('sits just under the hint and counts down to nothing', () => {
	const state = { localPlayerId: 'me', players: { me: { sheltered: true } } };
	expect(startShelterClock(90000, { now: 0, getState: () => state })).toBe(true);
	expect(chip().previousElementSibling.id).toBe('next-piece-hint');
	expect(chip().textContent).toMatch(/1:30/);
	expect(tickShelterClock(80000)).toBe(true);
	expect(chip().textContent).toMatch(/10s/);
	expect(chip().dataset.ending).toBe('1');
	expect(tickShelterClock(90000)).toBe(false);
	expect(chip()).toBeNull();
});

test('ends early once the server says the shelter is over, but not on a stale first update', () => {
	const state = { localPlayerId: 'me', players: [{ id: 'me', sheltered: false }] };
	startShelterClock(90000, { now: 0, getState: () => state });
	expect(tickShelterClock(1000)).toBe(true);           // (record not caught up yet)
	expect(chip()).not.toBeNull();
	expect(tickShelterClock(6000)).toBe(false);
	expect(chip()).toBeNull();
});

test('a record without the flag (older server, player_list) leaves the clock to run', () => {
	const state = { localPlayerId: 'me', players: { me: { name: 'x' } } };
	startShelterClock(30000, { now: 0, getState: () => state });
	expect(tickShelterClock(20000)).toBe(true);
});

test('short or missing shelters show nothing; announce starts the clock', () => {
	expect(startShelterClock(4000)).toBe(false);
	expect(chip()).toBeNull();
	const toast = jest.fn();
	expect(announceShelter(45000, { toast })).toBe(true);
	expect(chip()).not.toBeNull();
	jest.advanceTimersByTime(3000);
	expect(toast).toHaveBeenCalledTimes(1);
});
