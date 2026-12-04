/**
 * @jest-environment jsdom
 *
 * One network status pill (2026-12-04 client hunt): it was created from
 * two places, making two elements with one id, duplicate listeners and
 * two 5 s polls.
 */

jest.mock('../../public/js/utils/networkManager.js', () => ({
	isConnected: jest.fn(() => true), on: jest.fn(), addEventListener: jest.fn(),
}));
jest.mock('../../public/js/createLoadingIndicator.js', () => ({ updateNetworkStatus: jest.fn() }));

import { createNetworkStatusDisplay } from '../../public/js/createNetworkStatusDisplay.js';

test('a second call reuses the pill and starts no second poll', () => {
	jest.useFakeTimers();
	const spy = jest.spyOn(global, 'setInterval');
	createNetworkStatusDisplay();
	const polls = spy.mock.calls.length;
	createNetworkStatusDisplay();
	expect(document.querySelectorAll('#network-status')).toHaveLength(1);
	expect(spy.mock.calls.length).toBe(polls);
	jest.useRealTimers();
});
