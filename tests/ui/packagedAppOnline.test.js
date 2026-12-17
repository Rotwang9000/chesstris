/**
 * @jest-environment jsdom
 *
 * The packaged phone app (Capacitor, scripts/build-app.js) serves its
 * pages from the device, so "is the server there?" must ask the live
 * site, and PLAY ONLINE must go there. The website and the installed
 * PWA keep asking their own origin.
 */

import { canReachServer, onlineUrl, privacyUrl, isPackagedApp, LIVE_SITE } from '../../public/js/offline/appShell.js';

const realFetch = global.fetch;

afterEach(() => {
	delete window.__TETCHES_OFFLINE__;
	global.fetch = realFetch;
});

describe('packaged app', () => {
	beforeEach(() => { window.__TETCHES_OFFLINE__ = true; });

	test('is recognised by the build flag', () => {
		expect(isPackagedApp()).toBe(true);
	});

	test('online play goes to the live site', () => {
		expect(onlineUrl()).toBe(`${LIVE_SITE}/?play=battle`);
	});

	test('the privacy link goes to the live page (the app has no copy)', () => {
		expect(privacyUrl()).toBe(`${LIVE_SITE}/privacy`);
	});

	test('the health check asks the live site, and an opaque answer counts as reachable', async () => {
		global.fetch = jest.fn().mockResolvedValue({ ok: false, type: 'opaque', status: 0 });
		await expect(canReachServer()).resolves.toBe(true);
		expect(global.fetch).toHaveBeenCalledWith(`${LIVE_SITE}/api/health`, expect.objectContaining({ mode: 'no-cors' }));
	});

	test('no network means not reachable', async () => {
		global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'));
		await expect(canReachServer()).resolves.toBe(false);
	});
});

describe('website / installed PWA', () => {
	test('asks its own origin and needs a real OK', async () => {
		global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502 });
		await expect(canReachServer()).resolves.toBe(false);
		expect(global.fetch).toHaveBeenCalledWith('/api/health', expect.not.objectContaining({ mode: 'no-cors' }));
	});

	test('online play stays on this site', () => {
		expect(isPackagedApp()).toBe(false);
		expect(onlineUrl()).toBe('/?play=battle');
		expect(privacyUrl()).toBe('/privacy');
	});
});
