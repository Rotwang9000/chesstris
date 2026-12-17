/**
 * Express app builder.  Pure routing/middleware setup — no game-state
 * dependencies live in here.  See `server/bootstrap.js` for how the
 * world and socket layer are wired up.
 */

const path = require('path');
const fs = require('fs');
const express = require('express');
const bodyParser = require('body-parser');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const apiRoutes = require('../routes/api');
const advertiserRoutes = require('../routes/advertisers');
const { router: walletAuthRouter } = require('../routes/walletAuth');
const { mountAuthRoutes } = require('./auth/routes');
const { parseAllowedOrigins, isOriginAllowed } = require('./security/origins');
const { isDevelopmentEnv } = require('./security/env');
const metrics = require('./observability/metrics');
const funnel = require('./observability/funnel');
const { createClientErrorRouter } = require('./observability/clientErrors');
const sentry = require('./observability/sentry');
const { createIndexHtmlBundleSwap } = require('./bundling/indexHtmlBundleSwap');
const { mountAgentDiscovery } = require('./discovery/agentGopher');
const { createMcpRouter } = require('./mcp/mcpServer');

/**
 * Build the Content-Security-Policy directive set. We're strict but
 * pragmatic — the game pulls THREE.js, OrbitControls, and the
 * Socket.IO client from jsdelivr, plus Google Fonts CSS. The
 * connect-src has to include the wss:// upgrades and any WS origin
 * the same host serves from.
 */
/**
 * Sites allowed to show the game in an iframe: CrazyGames (web and its
 * app's capacitor:// shell, per its sitelock docs) and itch.io, whose
 * game pages frame an uploaded page on its file hosts (itch.zone,
 * hwcdn.net) that frames us. frame-ancestors checks every ancestor, so
 * each layer must be listed. Everywhere else stays unframeable.
 */
const PORTAL_FRAME_ANCESTORS = Object.freeze([
	'https://crazygames.com',
	'https://*.crazygames.com',
	'capacitor://*.crazygames.com',
	'https://itch.io',
	'https://*.itch.io',
	'https://*.itch.zone',
	'https://*.hwcdn.net',
]);

function buildCSPDirectives() {
	return {
		defaultSrc: ["'self'"],
		// Inline + the jsdelivr CDN. `'unsafe-inline'` is needed
		// because index.html embeds bootstrap JS inline — splitting
		// that out is a P2 cleanup. `cdn.auth0.com` serves the Auth0
		// SPA SDK (sign-in is feature-flagged off in the client for
		// now, but the policy is kept ready so re-enabling it Just Works).
		scriptSrc: [
			"'self'",
			"'unsafe-inline'",
			'https://cdn.jsdelivr.net',
			'https://cdn.auth0.com',
		],
		styleSrc: [
			"'self'",
			"'unsafe-inline'",
			'https://fonts.googleapis.com',
		],
		fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
		imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
		// Socket.IO upgrade target (wss://tetches.com / ws://localhost:*)
		// plus the Auth0 tenant API for token/session calls.
		// The service worker (public/sw.js) keeps copies of three.js and
		// the font for the offline app, so it fetches from their CDNs.
		connectSrc: ["'self'", 'ws:', 'wss:', 'https://*.auth0.com',
			'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com', 'https://fonts.gstatic.com'],
		// Auth0 uses a hidden iframe for silent token renewal.
		frameSrc: ["'self'", 'https://*.auth0.com'],
		// Block plugins; no <object> / <embed>.
		objectSrc: ["'none'"],
		// Game portals that embed us in an iframe (see PORTAL_FRAME_ANCESTORS).
		frameAncestors: ["'self'", ...PORTAL_FRAME_ANCESTORS],
		baseUri: ["'self'"],
		formAction: ["'self'"],
	};
}

/**
 * True when a request originates from the same host (loopback). Used to
 * keep `/metrics` reachable by a same-box Prometheus scraper while hiding
 * it from the public internet. With `trust proxy` enabled, a direct
 * localhost scrape has no `X-Forwarded-For`, so `req.ip` falls back to the
 * loopback socket address; a request proxied in by nginx carries the real
 * client IP instead.
 */
function isLoopbackRequest(req) {
	const ip = String((req && (req.ip || (req.socket && req.socket.remoteAddress))) || '')
		.replace('::ffff:', '');
	return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function createApp({ projectRoot = process.cwd() } = {}) {
	const app = express();
	const isDevelopment = isDevelopmentEnv();
	const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGIN);

	// trust proxy — we're behind nginx, so X-Forwarded-* is what
	// `express-rate-limit` needs to identify a unique client.
	if (!isDevelopment) app.set('trust proxy', 1);

	// Sentry request handler must come BEFORE any other middleware
	// so it can wrap the entire chain (including helmet errors).
	sentry.wireSentryRequestHandler(app);

	// Helmet first: CSP, HSTS, XFO etc. CSP is only enforced in
	// production — in development we get a more permissive policy
	// so devtools / inline scripts don't break iteration.
	app.use(helmet({
		contentSecurityPolicy: isDevelopment ? false : {
			directives: buildCSPDirectives(),
		},
		// Cross-Origin-Embedder-Policy: 'require-corp' breaks
		// jsdelivr loads. Disable it; the rest of helmet is fine.
		crossOriginEmbedderPolicy: false,
		// X-Frame-Options can only say SAMEORIGIN, which would block the
		// game portals; CSP frame-ancestors (above) supersedes it in every
		// current browser and lists exactly who may frame us.
		frameguard: false,
	}));

	// Agent discovery (Gopher-over-HTTPS at /.well-known/agent.gopher).
	// Mounted BEFORE the CORS allowlist: the directory must be readable
	// cross-origin by anyone (in-browser Gopher clients included) —
	// each route sets Access-Control-Allow-Origin: * itself.
	mountAgentDiscovery(app);

	// CORS allowlist — only same-origin in development, only the
	// configured production hosts in production. Socket.IO has its
	// own CORS layer (set in bootstrap.js).
	//
	// A foreign origin used to raise an Error, which answered every such
	// request (scanners, link previews) with a 500 and a stack trace in
	// the log. Now: reads are served without CORS headers (the browser
	// keeps the response from the foreign page), and anything that could
	// change state is refused with a 403 — a cross-site form POST is a
	// "simple" request that never gets a preflight, so this check is
	// what stops it.
	app.use((req, res, next) => {
		const origin = req.get('origin');
		if (!origin || isOriginAllowed(origin, allowedOrigins, { allowLocalhost: isDevelopment })) {
			return next();
		}
		if (req.method === 'GET' || req.method === 'HEAD') return next();
		return res.status(403).json({ success: false, error: 'origin_not_allowed' });
	});
	app.use(cors({
		origin(origin, callback) {
			if (!origin) return callback(null, true);  // curl / server-to-server
			callback(null, isOriginAllowed(origin, allowedOrigins, { allowLocalhost: isDevelopment }));
		},
		credentials: true,
	}));

	app.use(bodyParser.json({ limit: '64kb' }));
	app.use(bodyParser.urlencoded({ extended: true, limit: '64kb' }));

	// Generic API rate limit: 120 requests / minute / IP. Auth
	// endpoints (which can spend real money via SendGrid) get a
	// tighter limit applied inside `server/auth/routes.js`.
	const apiLimiter = rateLimit({
		windowMs: 60 * 1000,
		max: 120,
		standardHeaders: true,
		legacyHeaders: false,
		message: { success: false, error: 'rate_limited' },
	});
	app.use('/api', apiLimiter);

	// Visitor-funnel: count game page loads (PII-free — the UA is only
	// inspected to skip crawlers, never stored). Mounted before the
	// bundle-swap middleware so every index serve passes through it.
	app.use((req, res, next) => {
		if (req.method === 'GET'
			&& (req.path === '/' || req.path === '/index.html' || req.path === '/2d')) {
			funnel.recordPageView(req.get('user-agent'));
		}
		next();
	});

	// Bundle-aware index.html serving (rewrites the entrypoint
	// script tag to `dist/app.bundle.js` when one exists). Mounted
	// BEFORE express.static so it claims `/` and `/index.html`
	// before the static handler serves the raw template.
	const indexSwap = createIndexHtmlBundleSwap({ projectRoot });
	app.use(indexSwap.middleware);
	app._indexBundleStatus = indexSwap.bundleStatus;
	app._getBundleVersion = indexSwap.getBundleVersion;

	// `/node_modules` is only needed by the unbundled dev client (raw ES
	// modules). Production serves the esbuild bundle (deps inlined, THREE
	// & socket.io from CDN), so exposing the dependency tree there is
	// needless attack surface.
	if (isDevelopment) {
		app.use('/node_modules', express.static(path.join(projectRoot, 'node_modules')));
	}
	app.use(express.static(path.join(projectRoot, 'public')));

	if (!isDevelopment) {
		app.use(express.static(path.join(projectRoot, 'client/build')));
	}

	app.get('/js/*', (req, res, next) => {
		const rel = String(req.path || '').replace(/^\/js\//, '');
		if (!rel || rel.includes('..')) {
			res.status(400).end();
			return;
		}
		const file = path.join(projectRoot, 'public', 'js', rel);
		if (!fs.existsSync(file) && fs.existsSync(`${file}.js`)) {
			res.redirect(`${req.path}.js`);
			return;
		}
		next();
	});

	// Counts every REST hit by route + status. The listener runs
	// after the route resolves so `req.route?.path` is populated.
	app.use((req, res, next) => {
		res.on('finish', () => {
			const route = (req.route && req.route.path) || req.path || 'unknown';
			metrics.incApiRequest(req.method, route, res.statusCode);
		});
		next();
	});

	// Browser errors from players' pages, written to the log (PII-free).
	app.use('/api', createClientErrorRouter());
	app.use('/api', apiRoutes);
	app.use('/api/advertisers', advertiserRoutes);
	app.use('/api/wallet-auth', walletAuthRouter);
	mountAuthRoutes(app);

	// MCP endpoint — agents play the game over Model Context Protocol
	// (Streamable HTTP). The port resolver is installed by bootstrap
	// once the HTTP server is listening (the bridge dials loopback).
	app.use('/mcp', createMcpRouter({
		getSelfPort: () => (typeof app.locals.getSelfPort === 'function'
			? app.locals.getSelfPort()
			: null),
	}));

	// Prometheus scrape target. In production it's restricted to same-host
	// scrapers (loopback) or callers presenting the admin token, so the
	// internal gauges aren't exposed on the public internet. Unknown
	// callers get a 404 (hides its existence). Open in development.
	app.get('/metrics', async (req, res) => {
		if (!isDevelopment) {
			const adminToken = process.env.ADMIN_TOKEN;
			const provided = req.get('x-admin-token') || req.query.adminToken;
			const tokenOk = !!adminToken && provided === adminToken;
			if (!isLoopbackRequest(req) && !tokenOk) {
				return res.status(404).end();
			}
		}
		try {
			res.set('Content-Type', metrics.register.contentType);
			res.end(await metrics.renderMetrics());
		} catch (err) {
			res.status(500).end(err.message);
		}
	});

	// Visitor-funnel snapshot (page loads → new visitors → world joins →
	// first placements). Same gating as /metrics: loopback or admin token.
	app.get('/api/admin/funnel', (req, res) => {
		if (!isDevelopment) {
			const adminToken = process.env.ADMIN_TOKEN;
			const provided = req.get('x-admin-token') || req.query.adminToken;
			const tokenOk = !!adminToken && provided === adminToken;
			if (!isLoopbackRequest(req) && !tokenOk) {
				return res.status(404).end();
			}
		}
		const days = Math.min(60, Math.max(1, parseInt(req.query.days, 10) || 14));
		res.json({ success: true, funnel: funnel.getSnapshot(days) });
	});

	// `/2d` and `/` both go through `indexSwap.middleware` so they
	// receive the bundle-swapped HTML automatically. We only need
	// explicit handlers here for the *other* HTML entry points.
	app.get('/advertise', (_req, res) => {
		res.sendFile(path.join(projectRoot, 'public', 'advertise.html'));
	});
	// The privacy policy (Google Play links here for the Android app).
	app.get('/privacy', (_req, res) => {
		res.sendFile(path.join(projectRoot, 'public', 'privacy.html'));
	});
	app.get('/admin/advertisers', (req, res) => {
		// Outside local dev (production AND staging) the admin panel is
		// gated behind ADMIN_TOKEN.
		// Browser-friendly: token via `?adminToken=…` query string.
		if (!isDevelopment) {
			const expected = process.env.ADMIN_TOKEN;
			if (!expected) {
				return res.status(503).send('Admin panel disabled (ADMIN_TOKEN not configured).');
			}
			const provided = req.query.adminToken;
			if (!provided || provided !== expected) {
				return res.status(401).send('Admin token required.');
			}
		}
		res.sendFile(path.join(projectRoot, 'public', 'admin', 'advertisers.html'));
	});

	// Unknown URLs. The client only ever lives at `/` and `/2d` (state
	// rides in the query string), so nothing here is a real page:
	//  - unknown API paths get a JSON 404, not the game HTML;
	//  - a missing file (`/foo.js`, `/robots.txt`-style probes) gets a
	//    real 404 instead of HTML with a 200, which both confused module
	//    loaders and showed up to crawlers as duplicate "soft 404" pages;
	//  - any other path 301s to `/`, keeping the query, so old or
	//    mistyped links still land in the game.
	app.all('/api/*', (_req, res) => {
		res.status(404).json({ success: false, error: 'not_found' });
	});
	app.get('*', (req, res) => {
		if (path.extname(req.path)) {
			return res.status(404).type('text').send('Not found');
		}
		const qs = req.originalUrl.indexOf('?');
		return res.redirect(301, qs === -1 ? '/' : `/${req.originalUrl.slice(qs)}`);
	});

	// Sentry's error handler must be the LAST middleware before any
	// other error handlers. Without it Express swallows the error
	// before the SDK gets a look.
	sentry.wireSentryErrorHandler(app);

	// Client mistakes from the body parsers (body over the 64kb limit,
	// malformed JSON) used to fall through to Express's default handler,
	// which answers with an HTML page and writes a full stack trace to
	// err.log for every request. Answer in JSON with one log line.
	app.use((err, req, res, next) => {
		const status = Number(err?.status || err?.statusCode);
		// Malformed URL escapes from scanners (`/%c0`) arrive as a 400
		// URIError without `expose`; they're the same kind of noise.
		const clientError = err?.expose || err instanceof URIError;
		if (!clientError || !(status >= 400 && status < 500)) return next(err);
		const code = err.type === 'entity.too.large' ? 'payload_too_large'
			: err.type === 'entity.parse.failed' ? 'invalid_json'
				: 'bad_request';
		// req.path would re-throw on a bad escape; log the raw URL instead.
		console.warn(`[HTTP] ${status} ${code}: ${req.method} ${String(req.originalUrl).slice(0, 120)}`);
		if (res.headersSent) return next(err);
		return res.status(status).json({ success: false, error: code });
	});

	return app;
}

module.exports = { createApp };
