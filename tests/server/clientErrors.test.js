/**
 * Browser errors reach the server log (2026-12-03: nothing a player's
 * browser threw was ever seen), cleaned of anything about the player and
 * bounded so a broken page can't flood the log.
 */

const request = require('supertest');
const { sanitizeReport, createClientErrorLog, LIMITS } = require('../../server/observability/clientErrors');

const report = (over = {}) => sanitizeReport({
	kind: 'error', message: 'boom', source: 'https://tetches.com/dist/app.bundle.js?v=abc', line: 10, col: 4,
	stack: 'TypeError: boom\n    at f (https://tetches.com/dist/app.bundle.js?v=abc:10:4)', build: 'abc123',
	viewport: '390x844', touch: true, edition: 'viking', ...over,
});

describe('sanitizeReport', () => {
	test('keeps the error and cuts URLs to their path', () => {
		const r = report();
		expect(r.message).toBe('boom');
		expect(r.source).toBe('/dist/app.bundle.js');
		expect(r.stack).toBe('TypeError: boom | at f (/dist/app.bundle.js:10:4)');
		expect(r).toMatchObject({ line: 10, col: 4, build: 'abc123', viewport: '390x844', touch: true, edition: 'viking' });
	});

	test('drops what it can\'t trust and clips long text', () => {
		const r = report({ viewport: '<script>', build: 'a b/c', message: 'x'.repeat(1000), line: 'NaN', kind: 'weird' });
		expect(r.viewport).toBe('');
		expect(r.build).toBe('abc');
		expect(r.message.length).toBeLessThanOrEqual(LIMITS.MESSAGE + 1);
		expect(r.line).toBe(0);
		expect(r.kind).toBe('error');
	});

	test('nothing to log without a message', () => {
		expect(sanitizeReport(null)).toBeNull();
		expect(sanitizeReport({ message: '   ' })).toBeNull();
		expect(sanitizeReport('boom')).toBeNull();
	});

	test('browser-extension noise is dropped (2026-12-09: "Receiving end does not exist" in the live log)', () => {
		expect(report({
			kind: 'rejection', source: '', stack: '',
			message: 'Failed to send message to background script after 3 attempts: Could not establish connection. Receiving end does not exist.',
		})).toBeNull();
		expect(report({ message: 'Could not establish connection. Receiving end does not exist.' })).toBeNull();
		expect(report({ message: 'Extension context invalidated.' })).toBeNull();
		expect(report({ message: 'The message port closed before a response was received.' })).toBeNull();
		expect(report({ message: 'boom', source: 'chrome-extension://abcdef/content.js' })).toBeNull();
		expect(report({ message: 'boom', stack: 'Error: boom\n    at x (moz-extension://abc/inject.js:1:2)' })).toBeNull();
		// Our own errors still get through, even ones that mention a connection.
		expect(report({ message: 'Could not connect to the game server' })).not.toBeNull();
	});

	test('no query strings (they can carry tokens)', () => {
		const r = report({ message: 'failed https://tetches.com/api/x?token=secret#frag' });
		expect(r.message).toBe('failed /api/x');
	});
});

describe('the log', () => {
	test('one line per distinct error, repeats counted, at most once per window', () => {
		let t = 1000;
		const lines = [];
		const log = createClientErrorLog({ now: () => t, log: l => lines.push(l) });
		expect(log.record(report())).toBe(true);
		expect(log.record(report())).toBe(false);
		expect(log.record(report())).toBe(false);
		expect(log.record(report({ message: 'other' }))).toBe(true);
		t += LIMITS.REPEAT_MS;
		expect(log.record(report())).toBe(true);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(/^\[ClientError\] error: boom at \/dist\/app\.bundle\.js:10:4 \[build abc123, viking, 390x844, touch\] stack: /);
		expect(lines[2]).toMatch(/\(\+2 more since last logged\)/);
	});

	test('no more than MAX_PER_HOUR lines an hour', () => {
		let t = 0;
		const lines = [];
		const log = createClientErrorLog({ now: () => t, log: l => lines.push(l) });
		for (let i = 0; i < LIMITS.MAX_PER_HOUR + 30; i++) log.record(report({ message: `e${i}` }));
		expect(lines).toHaveLength(LIMITS.MAX_PER_HOUR);
		t += 60 * 60 * 1000;
		expect(log.record(report({ message: 'later' }))).toBe(true);
	});
});

describe('POST /api/client-error', () => {
	const { createApp } = require('../../server/app');
	const app = createApp({ projectRoot: process.cwd() });
	let warn;
	beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
	afterEach(() => warn.mockRestore());

	test('a beacon (text/plain JSON) is logged and answered with 204', async () => {
		const res = await request(app).post('/api/client-error').set('Content-Type', 'text/plain;charset=UTF-8')
			.send(JSON.stringify({ kind: 'rejection', message: 'beacon-test-1' }));
		expect(res.status).toBe(204);
		expect(warn.mock.calls.flat().join('\n')).toMatch(/\[ClientError\] rejection: beacon-test-1/);
	});

	test('application/json works too; junk is ignored quietly', async () => {
		const ok = await request(app).post('/api/client-error').send({ message: 'json-test-1' });
		expect(ok.status).toBe(204);
		const junk = await request(app).post('/api/client-error').set('Content-Type', 'text/plain').send('not json');
		expect(junk.status).toBe(204);
		const lines = warn.mock.calls.flat().join('\n');
		expect(lines).toMatch(/json-test-1/);
		expect(lines).not.toMatch(/not json/);
	});
});
