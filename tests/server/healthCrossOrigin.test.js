/**
 * /api/health answers with Cross-Origin-Resource-Policy: cross-origin,
 * even behind helmet's same-origin default, so the packaged phone app
 * (public/js/offline/appShell.js canReachServer) can tell whether the
 * live site is reachable. Nothing else gets that header.
 */

const request = require('supertest');
const express = require('express');
const helmet = require('helmet');
const apiRouter = require('../../routes/api');
const World = require('../../server/world/World');

function buildTestApp() {
	const app = express();
	app.use(helmet({ contentSecurityPolicy: false }));
	app.use('/api', apiRouter);
	return app;
}

beforeEach(() => World.resetWorld());

test('the health check can be fetched cross-origin', async () => {
	const res = await request(buildTestApp()).get('/api/health');
	expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
});

test('other API routes keep helmet\'s same-origin policy', async () => {
	const res = await request(buildTestApp()).get('/api/world');
	expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
});
