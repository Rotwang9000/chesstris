'use strict';

/**
 * Bundle-swap middleware: the production deploy ships a single
 * `dist/app.bundle.js` instead of ~70 separate ES modules. The
 * middleware checks for the bundle's presence on disk and rewrites
 * the entry `<script>` tag in `index.html` accordingly, so the same
 * HTML template works in dev (unbundled) and prod (bundled).
 *
 * This test plants a fake project tree in a tmp dir so we can flip
 * the bundle file in and out and confirm both paths.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('express');
const request = require('supertest');

const { createIndexHtmlBundleSwap } = require('../../server/bundling/indexHtmlBundleSwap');

const ENTRY_TAG = '<script type="module" src="js/main-enhanced.js"></script>';

function makeTmpProject(opts = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tetches-bundle-test-'));
	const publicDir = path.join(root, 'public');
	const distDir = path.join(publicDir, 'dist');
	fs.mkdirSync(publicDir, { recursive: true });
	if (opts.withBundle) fs.mkdirSync(distDir, { recursive: true });
	const html = `<!doctype html><html><head><!-- viking-chunk-preload --><title>Tetches</title></head><body>${ENTRY_TAG}</body></html>`;
	fs.writeFileSync(path.join(publicDir, 'index.html'), html);
	if (opts.withBundle) {
		fs.writeFileSync(path.join(distDir, 'app.bundle.js'), 'console.log("test bundle");');
	}
	if (opts.withViking) fs.writeFileSync(path.join(distDir, 'viking.bundle.js'), 'void 0;');
	return root;
}

function makeApp(root, opts = {}) {
	const app = express();
	const { middleware } = createIndexHtmlBundleSwap({ projectRoot: root, preferBundle: true, ...opts });
	app.use(middleware);
	app.use((_req, res) => res.status(404).send('not found'));
	return app;
}

describe('indexHtmlBundleSwap', () => {
	test('leaves the entrypoint tag alone when no bundle exists', async () => {
		const root = makeTmpProject({ withBundle: false });
		const app = makeApp(root);
		const res = await request(app).get('/').expect(200);
		expect(res.text).toContain(ENTRY_TAG);
		expect(res.text).not.toContain('dist/app.bundle.js');
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('rewrites the entrypoint tag to the bundle when present', async () => {
		const root = makeTmpProject({ withBundle: true });
		const app = makeApp(root);
		const res = await request(app).get('/').expect(200);
		expect(res.text).not.toContain(ENTRY_TAG);
		expect(res.text).toMatch(/<script src="dist\/app\.bundle\.js\?v=[0-9a-f]{12}" defer><\/script>/);
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('a Viking page preloads the chunk at the address the app bundle will ask for', async () => {
		const root = makeTmpProject({ withBundle: true, withViking: true });
		const res = await request(makeApp(root)).get('/').expect(200);
		const version = res.text.match(/dist\/app\.bundle\.js\?v=([0-9a-f]{12})/)[1];
		expect(res.text).not.toContain('viking-chunk-preload');
		const head = res.text.slice(0, res.text.indexOf('</head>'));
		expect(head).toContain(`"dist/viking.bundle.js?v=${version}"`);
		// Only for data-edition="viking", run in a page: standard adds nothing.
		const script = head.match(/<script>([\s\S]*?)<\/script>/)[1];
		const run = (edition) => {
			const added = [];
			const document = {
				documentElement: { dataset: edition ? { edition } : {} },
				createElement: () => ({}),
				head: { appendChild: el => added.push(el) },
			};
			new Function('document', script)(document);
			return added;
		};
		expect(run(undefined)).toEqual([]);
		expect(run('standard')).toEqual([]);
		expect(run('viking')).toEqual([{ rel: 'preload', as: 'script', href: `dist/viking.bundle.js?v=${version}` }]);
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('no chunk built, or dev mode: the preload marker is left as a comment', async () => {
		const root = makeTmpProject({ withBundle: true });
		expect((await request(makeApp(root)).get('/')).text).toContain('<!-- viking-chunk-preload -->');
		fs.rmSync(root, { recursive: true, force: true });
		const root2 = makeTmpProject({ withBundle: true, withViking: true });
		const dev = (await request(makeApp(root2, { preferBundle: false })).get('/')).text;
		expect(dev).toContain('<!-- viking-chunk-preload -->');
		expect(dev).not.toContain('viking.bundle.js');
		fs.rmSync(root2, { recursive: true, force: true });
	});

	test('serves bundle-swapped HTML on /2d', async () => {
		const root = makeTmpProject({ withBundle: true });
		const app = makeApp(root);
		const res = await request(app).get('/2d').expect(200);
		expect(res.text).toContain('dist/app.bundle.js');
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('passes non-HTML routes through to next handler', async () => {
		const root = makeTmpProject({ withBundle: true });
		const app = makeApp(root);
		const res = await request(app).get('/some/asset.png').expect(404);
		expect(res.text).toBe('not found');
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('reports bundle status string', () => {
		const root = makeTmpProject({ withBundle: false });
		const { bundleStatus } = createIndexHtmlBundleSwap({ projectRoot: root, preferBundle: true });
		expect(bundleStatus()).toMatch(/unbundled/);
		fs.rmSync(root, { recursive: true, force: true });

		const root2 = makeTmpProject({ withBundle: true });
		const { bundleStatus: status2 } = createIndexHtmlBundleSwap({ projectRoot: root2, preferBundle: true });
		expect(status2()).toMatch(/bundled \(version [0-9a-f]{12}\)/);
		fs.rmSync(root2, { recursive: true, force: true });
	});

	describe('the build version is the bundles\' content, not their mtime', () => {
		const distOf = (root) => path.join(root, 'public', 'dist');
		const touch = (file, secondsAhead) => {
			const t = new Date(Date.now() + secondsAhead * 1000);
			fs.utimesSync(file, t, t);
		};

		test('a deploy that rewrites the same bundle (fresh mtime) keeps the version', () => {
			const root = makeTmpProject({ withBundle: true, withViking: true });
			const { getBundleVersion } = createIndexHtmlBundleSwap({ projectRoot: root, preferBundle: true });
			const before = getBundleVersion();
			expect(before).toMatch(/^[0-9a-f]{12}$/);
			// deploy.sh: rebuild + rsync --no-times → same bytes, new mtime.
			const app = path.join(distOf(root), 'app.bundle.js');
			fs.writeFileSync(app, fs.readFileSync(app));
			touch(app, 120);
			touch(path.join(distOf(root), 'viking.bundle.js'), 120);
			expect(getBundleVersion()).toBe(before);
			fs.rmSync(root, { recursive: true, force: true });
		});

		test('two trees with the same bundle bytes agree on the version', () => {
			const a = makeTmpProject({ withBundle: true });
			const b = makeTmpProject({ withBundle: true });
			touch(path.join(distOf(b), 'app.bundle.js'), 3600);
			const va = createIndexHtmlBundleSwap({ projectRoot: a, preferBundle: true }).getBundleVersion();
			const vb = createIndexHtmlBundleSwap({ projectRoot: b, preferBundle: true }).getBundleVersion();
			expect(va).toBe(vb);
			fs.rmSync(a, { recursive: true, force: true });
			fs.rmSync(b, { recursive: true, force: true });
		});

		test('a changed app bundle changes the version', () => {
			const root = makeTmpProject({ withBundle: true });
			const { getBundleVersion } = createIndexHtmlBundleSwap({ projectRoot: root, preferBundle: true });
			const before = getBundleVersion();
			const app = path.join(distOf(root), 'app.bundle.js');
			fs.writeFileSync(app, 'console.log("a new build");');
			touch(app, 60);
			expect(getBundleVersion()).not.toBe(before);
			fs.rmSync(root, { recursive: true, force: true });
		});

		test('a change to the Viking chunk alone changes the version (it shares the ?v=)', () => {
			const root = makeTmpProject({ withBundle: true, withViking: true });
			const { getBundleVersion } = createIndexHtmlBundleSwap({ projectRoot: root, preferBundle: true });
			const before = getBundleVersion();
			const viking = path.join(distOf(root), 'viking.bundle.js');
			fs.writeFileSync(viking, 'void 1;');
			touch(viking, 60);
			expect(getBundleVersion()).not.toBe(before);
			fs.rmSync(root, { recursive: true, force: true });
		});

		test('an unchanged bundle is not read again', () => {
			const root = makeTmpProject({ withBundle: true });
			const { getBundleVersion } = createIndexHtmlBundleSwap({ projectRoot: root, preferBundle: true });
			getBundleVersion();
			const spy = jest.spyOn(fs, 'readFileSync');
			try {
				getBundleVersion();
				getBundleVersion();
				expect(spy.mock.calls.filter(c => String(c[0]).endsWith('app.bundle.js'))).toHaveLength(0);
			} finally {
				spy.mockRestore();
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
	});

	test('dev mode (preferBundle=false) serves source modules even when a bundle exists', async () => {
		const root = makeTmpProject({ withBundle: true });
		const app = makeApp(root, { preferBundle: false });
		const res = await request(app).get('/').expect(200);
		expect(res.text).toContain(ENTRY_TAG);
		expect(res.text).not.toContain('dist/app.bundle.js');
		fs.rmSync(root, { recursive: true, force: true });
	});

	test('defaults to bundle serving under NODE_ENV=production', async () => {
		const prevEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'production';
		try {
			const root = makeTmpProject({ withBundle: true });
			const app = express();
			const { middleware } = createIndexHtmlBundleSwap({ projectRoot: root });
			app.use(middleware);
			const res = await request(app).get('/').expect(200);
			expect(res.text).toContain('dist/app.bundle.js');
			fs.rmSync(root, { recursive: true, force: true });
		} finally {
			process.env.NODE_ENV = prevEnv;
		}
	});
});
