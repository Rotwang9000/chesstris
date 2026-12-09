'use strict';

/**
 * Bundle-aware index.html serving.
 *
 * In dev `public/index.html` loads the client as ~70 separate ES
 * module requests (one per file under `public/js/**`). For production
 * we want to ship one minified bundle instead, but we don't want to
 * maintain a second copy of index.html that drifts.
 *
 * This middleware checks for `public/dist/app.bundle.js` at server
 * boot. If it exists, it rewrites the
 *   `<script type="module" src="js/main-enhanced.js"></script>`
 * tag on the way out the door, so the same `index.html` template
 * works in dev (unbundled) and prod (bundled).
 *
 * It also serves an `index.html` no-cache header so a redeploy
 * always picks up new bundles (the bundle URL carries `?v=<version>`
 * and nginx serves it `Cache-Control: immutable`).
 *
 * The version is a hash of the bundles' CONTENT, not their mtime:
 * scripts/deploy.sh rebuilds and rsyncs with --no-times, so every
 * deploy gives the files a fresh mtime even when nothing in them
 * changed. A version that changed on every deploy would make every
 * page frozen for the restart reload for a "new build" instead of
 * thawing in place (public/js/ice). The hash is cached by size+mtime,
 * so the file is only read again when it was rewritten.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENTRY_TAG = '<script type="module" src="js/main-enhanced.js"></script>';
const BUNDLE_HREF = 'dist/app.bundle.js';
// In <head>, just after the inline script that sets data-edition.
const VIKING_PRELOAD_MARKER = '<!-- viking-chunk-preload -->';
const VIKING_HREF = 'dist/viking.bundle.js';

/**
 * A Viking page wants dist/viking.bundle.js as soon as the app boots
 * (public/js/vikingLazy/runtime.js injects it then). Start fetching it
 * alongside the app bundle instead: a preload, added only when the
 * edition script above has set data-edition="viking", at the very
 * address runtime.js asks for (the app bundle's, renamed), so the
 * standard game fetches nothing more.
 */
function buildVikingPreloadTag(version) {
	const href = `${VIKING_HREF}${version ? `?v=${version}` : ''}`;
	return '<script>(function(){try{if(document.documentElement.dataset.edition!==\'viking\')return;'
		+ "var l=document.createElement('link');l.rel='preload';l.as='script';"
		+ `l.href=${JSON.stringify(href)};document.head.appendChild(l);}catch(e){}})();</script>`;
}

/**
 * The build's version: the first 12 hex chars of a sha1 over the app
 * bundle and, when there is one, the Viking chunk (it shares the
 * `?v=`, so a change to it alone must change the version too).
 * @param {string[]} files existing bundle files, app bundle first
 * @returns {string}
 */
function hashBundles(files) {
	const h = crypto.createHash('sha1');
	for (const file of files) {
		h.update(path.basename(file));
		h.update('\0');
		h.update(fs.readFileSync(file));
		h.update('\0');
	}
	return h.digest('hex').slice(0, 12);
}

function buildBundleScriptTag(version) {
	const v = version ? `?v=${version}` : '';
	// Embed the bundle version on `window.__BUNDLE_VERSION__` so
	// client-side code can compare against the version advertised by
	// the server on socket connect. A stale tab open since before a
	// redeploy will mismatch and prompt the user to refresh.
	const versionPin = version
		? `<script>window.__BUNDLE_VERSION__=${JSON.stringify(String(version))};</script>`
		: '';
	return `${versionPin}<script src="${BUNDLE_HREF}${v}" defer></script>`;
}

/**
 * Whether this process should serve the bundle when one exists on
 * disk. Deployed environments (PM2 sets NODE_ENV=production/staging)
 * want the bundle; dev servers want the raw ES modules so edits are
 * picked up live — a leftover `dist/app.bundle.js` in a dev tree
 * must NOT silently shadow the source. `TETCHES_SERVE_BUNDLE=1`
 * forces bundle serving for local bundle verification.
 */
function defaultPreferBundle() {
	if (process.env.TETCHES_SERVE_BUNDLE === '1') return true;
	const env = String(process.env.NODE_ENV || '').toLowerCase();
	return env === 'production' || env === 'staging';
}

/**
 * @param {{ projectRoot: string, preferBundle?: boolean }} opts
 * @returns {{ middleware: import('express').RequestHandler, bundleStatus: () => string }}
 */
function createIndexHtmlBundleSwap({ projectRoot, preferBundle } = {}) {
	if (!projectRoot) throw new Error('createIndexHtmlBundleSwap: projectRoot required');

	const bundlePreferred = typeof preferBundle === 'boolean' ? preferBundle : defaultPreferBundle();
	const indexPath = path.join(projectRoot, 'public', 'index.html');
	const bundlePath = path.join(projectRoot, 'public', 'dist', 'app.bundle.js');
	const vikingPath = path.join(projectRoot, 'public', 'dist', 'viking.bundle.js');

	let bundleExists = false;
	let bundleVersion = '';
	let versionKey = '';
	let cachedHtml = null;
	let cachedAt = 0;

	function statOrNull(file) {
		try { return fs.statSync(file); } catch (_e) { return null; }
	}

	function refreshBundleStatus() {
		const stat = statOrNull(bundlePath);
		if (!stat || !(stat.size > 0)) {
			bundleExists = false;
			bundleVersion = '';
			versionKey = '';
			return;
		}
		bundleExists = true;
		const viking = statOrNull(vikingPath);
		// Re-hash only when a file was rewritten (or appeared / went).
		const key = `${stat.size}:${stat.mtimeMs}|${viking ? `${viking.size}:${viking.mtimeMs}` : '-'}`;
		if (key === versionKey && bundleVersion) return;
		try {
			bundleVersion = hashBundles(viking ? [bundlePath, vikingPath] : [bundlePath]);
			versionKey = key;
		} catch (_e) {
			// (mid-rewrite: fall back to the mtime, and hash next time)
			bundleVersion = String(Math.floor(stat.mtimeMs));
			versionKey = '';
		}
	}

	function readAndSwap() {
		if (cachedHtml && Date.now() - cachedAt < 5000) return cachedHtml;
		let html;
		try {
			html = fs.readFileSync(indexPath, 'utf8');
		} catch (err) {
			throw new Error(`Failed to read index.html: ${err.message}`, { cause: err });
		}
		refreshBundleStatus();
		if (bundlePreferred && bundleExists && html.includes(ENTRY_TAG)) {
			html = html.replace(ENTRY_TAG, buildBundleScriptTag(bundleVersion));
			if (html.includes(VIKING_PRELOAD_MARKER) && fs.existsSync(vikingPath)) {
				html = html.replace(VIKING_PRELOAD_MARKER, buildVikingPreloadTag(bundleVersion));
			}
		}
		cachedHtml = html;
		cachedAt = Date.now();
		return html;
	}

	refreshBundleStatus();

	const middleware = (req, res, next) => {
		// Only intercept when the resource being served is the SPA
		// shell. Asset requests still flow through `express.static`.
		if (req.method !== 'GET' && req.method !== 'HEAD') return next();
		const sendIndex = () => {
			try {
				const html = readAndSwap();
				res.set('Cache-Control', 'no-cache');
				res.type('html').send(html);
			} catch (err) {
				next(err);
			}
		};

		if (req.path === '/' || req.path === '/index.html' || req.path === '/2d') {
			return sendIndex();
		}
		next();
	};

	const bundleStatus = () => {
		if (!bundleExists) return 'unbundled (no app.bundle.js)';
		return bundlePreferred
			? `bundled (version ${bundleVersion})`
			: `unbundled (bundle present but dev mode serves source modules)`;
	};

	/**
	 * Expose the live bundle version so the server can advertise it
	 * to clients via the socket handshake. Stale clients use this to
	 * detect that a redeploy has happened and prompt the player to
	 * refresh — important because cheating / older front-ends could
	 * otherwise stay connected indefinitely on logic that's drifted
	 * out of sync with the current server.
	 */
	const getBundleVersion = () => {
		refreshBundleStatus();
		return bundleVersion || '';
	};

	return { middleware, bundleStatus, getBundleVersion };
}

module.exports = { createIndexHtmlBundleSwap };
