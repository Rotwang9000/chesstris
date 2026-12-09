/**
 * @jest-environment jsdom
 *
 * The page tells the server about its uncaught errors (see
 * server/observability/clientErrors.js): once per distinct error, a few
 * per page load, never extension noise or cross-origin "Script error.".
 */

import {
	buildReport, reportClientError, resetClientErrorReports, installClientErrorReport, isExtensionNoise,
	MAX_REPORTS, CLIENT_ERROR_URL,
} from '../../public/js/clientErrorReport.js';

function fakeEnv(extra = {}) {
	const listeners = {};
	const beacons = [];
	return {
		innerWidth: 390, innerHeight: 844,
		matchMedia: () => ({ matches: true }),
		navigator: { sendBeacon: (url, body) => { beacons.push({ url, body: JSON.parse(body) }); return true; } },
		addEventListener: (type, fn) => { listeners[type] = fn; },
		location: { search: '' },
		document: { documentElement: { dataset: { edition: 'viking' } } },
		__BUNDLE_VERSION__: 'b1',
		listeners, beacons, ...extra,
	};
}

beforeEach(() => resetClientErrorReports());

test('an error event becomes one beacon with the build and viewport', () => {
	const env = fakeEnv();
	expect(installClientErrorReport(env)).toBe(true);
	const error = new TypeError('x is undefined');
	env.listeners.error({ message: 'Uncaught TypeError: x is undefined', filename: '/dist/app.bundle.js', lineno: 3, colno: 9, error });
	env.listeners.error({ message: 'Uncaught TypeError: x is undefined', filename: '/dist/app.bundle.js', lineno: 3, colno: 9, error });
	expect(env.beacons).toHaveLength(1);
	expect(env.beacons[0].url).toBe(CLIENT_ERROR_URL);
	expect(env.beacons[0].body).toMatchObject({
		kind: 'error', message: 'Uncaught TypeError: x is undefined', line: 3, col: 9,
		build: 'b1', edition: 'viking', viewport: '390x844', touch: true,
	});
	expect(env.beacons[0].body.stack).toMatch(/x is undefined/);
});

test('unhandled rejections are reported with the reason', () => {
	const env = fakeEnv();
	installClientErrorReport(env);
	env.listeners.unhandledrejection({ reason: new Error('load failed') });
	env.listeners.unhandledrejection({ reason: 'plain string' });
	expect(env.beacons.map(b => [b.body.kind, b.body.message])).toEqual([['rejection', 'load failed'], ['rejection', 'plain string']]);
});

test('skips Script error., extensions, resource load failures and empties', () => {
	const env = fakeEnv();
	installClientErrorReport(env);
	env.listeners.error({ message: 'Script error.', filename: '', lineno: 0, colno: 0 });
	env.listeners.error({ message: 'bad', filename: 'chrome-extension://abc/content.js', lineno: 1, colno: 1 });
	env.listeners.error({ target: { tagName: 'IMG' } });
	env.listeners.unhandledrejection({ reason: undefined });
	expect(env.beacons).toHaveLength(0);
});

test('skips browser-extension messaging failures that carry no extension URL', () => {
	const env = fakeEnv();
	installClientErrorReport(env);
	env.listeners.unhandledrejection({ reason: new Error('Failed to send message to background script after 3 attempts: Could not establish connection. Receiving end does not exist.') });
	env.listeners.unhandledrejection({ reason: 'Could not establish connection. Receiving end does not exist.' });
	env.listeners.error({ message: 'Uncaught Error: Extension context invalidated.', filename: '', lineno: 0, colno: 0 });
	env.listeners.unhandledrejection({ reason: { message: 'The message port closed before a response was received.' } });
	expect(env.beacons).toHaveLength(0);
	expect(isExtensionNoise('Receiving end does not exist')).toBe(true);
	expect(isExtensionNoise('Cannot read properties of undefined')).toBe(false);
	// …and our own errors are still reported.
	env.listeners.unhandledrejection({ reason: new Error('Could not connect to the game server') });
	expect(env.beacons).toHaveLength(1);
});

test(`at most ${MAX_REPORTS} a page load`, () => {
	const env = fakeEnv();
	for (let i = 0; i < MAX_REPORTS + 3; i++) reportClientError('error', { message: `e${i}` }, env);
	expect(env.beacons).toHaveLength(MAX_REPORTS);
});

test('falls back to fetch when sendBeacon refuses; quiet in the offline app', () => {
	const fetched = [];
	const env = fakeEnv({ navigator: { sendBeacon: () => false }, fetch: (url, opts) => { fetched.push({ url, opts }); return Promise.resolve(); } });
	expect(reportClientError('error', { message: 'via fetch' }, env)).toBe(true);
	expect(fetched[0].url).toBe(CLIENT_ERROR_URL);
	expect(fetched[0].opts.keepalive).toBe(true);

	expect(installClientErrorReport(fakeEnv({ __TETCHES_OFFLINE__: true }))).toBe(false);
	expect(installClientErrorReport(fakeEnv({ location: { search: '?offline=1' } }))).toBe(false);
});

test('buildReport ignores an event with nothing in it', () => {
	expect(buildReport('error', {}, fakeEnv())).toBeNull();
});
