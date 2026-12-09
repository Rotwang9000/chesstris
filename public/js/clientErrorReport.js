/**
 * Tell the server about errors thrown in this page.
 *
 * Uncaught errors and unhandled promise rejections are beaconed to
 * `/api/client-error` (server/observability/clientErrors.js), which logs
 * each distinct one. Only the error itself, the build, the viewport and
 * whether the screen is touch are sent: nothing about the player.
 *
 * Imported first by main-enhanced.js so it is listening before the rest
 * of the game starts. At most MAX_REPORTS distinct errors per page load;
 * errors from browser extensions (by URL, or by their messaging-failure
 * text) and cross-origin "Script error." (no detail to act on) are
 * skipped.
 */

export const CLIENT_ERROR_URL = '/api/client-error';
export const MAX_REPORTS = 5;

const sent = new Set();
let count = 0;

function fromExtension(text) {
	return /\b(?:chrome|moz|safari(?:-web)?|ms-browser)-extension:\/\//i.test(String(text || ''));
}

/**
 * Browser-extension messaging failures (chrome.runtime / browser.runtime,
 * which the game never uses) that surface as rejections with no
 * extension URL in them, e.g. "Failed to send message to background
 * script after 3 attempts: Could not establish connection. Receiving end
 * does not exist." The server drops the same list (clientErrors.js).
 */
const EXTENSION_NOISE = [
	/Receiving end does not exist/i,
	/Could not establish connection/i,
	/Failed to send message to background script/i,
	/Extension context invalidated/i,
	/message port closed before a response was received/i,
];

export function isExtensionNoise(text) {
	const s = String(text || '');
	return EXTENSION_NOISE.some(re => re.test(s));
}

/** The report for an `error` event or a rejection reason, or null when it isn't worth sending. */
export function buildReport(kind, { message, source, line, col, error } = {}, env = globalThis) {
	const stack = error && typeof error.stack === 'string' ? error.stack : '';
	let text = message;
	if (!text && error) text = error.message || String(error);
	text = String(text || '').trim();
	if (!text || text === 'Script error.' || text === 'Script error') return null;
	if (fromExtension(source) || fromExtension(stack)) return null;
	if (isExtensionNoise(text)) return null;
	const win = env || {};
	const w = Math.round(Number(win.innerWidth) || 0);
	const h = Math.round(Number(win.innerHeight) || 0);
	let touch = false;
	try { touch = !!(win.matchMedia && win.matchMedia('(pointer: coarse)').matches); } catch (_) { /* old browser */ }
	return {
		kind,
		message: text.slice(0, 300),
		source: String(source || '').slice(0, 300),
		line: Number(line) || 0,
		col: Number(col) || 0,
		stack: stack.slice(0, 3000),
		build: String(win.__BUNDLE_VERSION__ || ''),
		edition: String(win.document?.documentElement?.dataset?.edition || ''),
		viewport: w && h ? `${w}x${h}` : '',
		touch,
	};
}

function send(report, env) {
	const body = JSON.stringify(report);
	try {
		if (env.navigator && typeof env.navigator.sendBeacon === 'function'
			&& env.navigator.sendBeacon(CLIENT_ERROR_URL, body)) return true;
	} catch (_) { /* fall through */ }
	try {
		if (typeof env.fetch === 'function') {
			env.fetch(CLIENT_ERROR_URL, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain' } })
				.catch(() => {});
			return true;
		}
	} catch (_) { /* nothing more to try */ }
	return false;
}

/** Report once per distinct error, up to MAX_REPORTS a page load. @returns {boolean} sent */
export function reportClientError(kind, detail, env = globalThis) {
	if (count >= MAX_REPORTS) return false;
	const report = buildReport(kind, detail, env);
	if (!report) return false;
	const key = `${report.kind}|${report.message}|${report.source}:${report.line}:${report.col}`;
	if (sent.has(key)) return false;
	sent.add(key);
	count++;
	return send(report, env);
}

/** For tests. */
export function resetClientErrorReports() {
	sent.clear();
	count = 0;
}

export function installClientErrorReport(env = globalThis) {
	if (!env || typeof env.addEventListener !== 'function' || env.__tetchesErrorReport) return false;
	// The offline app has no server to tell.
	try {
		if (env.__TETCHES_OFFLINE__ || /[?&]offline=1\b/.test(String(env.location?.search || ''))) return false;
	} catch (_) { /* no location */ }
	env.__tetchesErrorReport = true;
	env.addEventListener('error', (event) => {
		// Resource load failures (img/script) bubble here without an error object or message.
		if (!event || (event.target && event.target !== env && !event.error && !event.message)) return;
		reportClientError('error', {
			message: event.message,
			source: event.filename,
			line: event.lineno,
			col: event.colno,
			error: event.error,
		}, env);
	});
	env.addEventListener('unhandledrejection', (event) => {
		const reason = event ? event.reason : null;
		const error = reason instanceof Error ? reason : null;
		reportClientError('rejection', {
			message: error ? error.message : (typeof reason === 'string' ? reason : (reason && reason.message) || ''),
			error,
		}, env);
	});
	return true;
}

if (typeof window !== 'undefined') installClientErrorReport(window);
