/**
 * Browser errors, reported to the server log.
 *
 * Players' browsers throw errors nobody sees: the page keeps running (or
 * quietly stops responding) and the server never hears about it. The
 * client (public/js/clientErrorReport.js) beacons uncaught errors and
 * unhandled promise rejections here; each distinct one is logged as a
 * `[ClientError]` line so it turns up next to the server's own lines.
 *
 * Nothing that identifies a player is kept: no ids, names, IPs or user
 * agents, only the error text, where in our code it happened, the build,
 * the viewport and whether the screen is touch. Text is clipped, URLs are
 * cut to their path, and the log is bounded: the same error is written at
 * most once per REPEAT_MS (with a count of the repeats it swallowed), and
 * no more than MAX_PER_HOUR lines are written in all.
 */

'use strict';

const express = require('express');

const LIMITS = Object.freeze({
	MESSAGE: 300,
	STACK_LINES: 8,
	STACK: 1500,
	REPEAT_MS: 10 * 60 * 1000,
	MAX_PER_HOUR: 120,
	MAX_SIGNATURES: 500,
});

/** A string with anything URL-like cut to its path, control chars gone, clipped. */
function clean(value, max) {
	if (value == null) return '';
	let text = String(value)
		// https://host/path?query#hash  ->  /path (a :line:col after it is kept)
		.replace(/\b(?:https?|wss?|blob):\/\/[^\s/)'"]*(\/[^\s?#)'"]*)?(?:\?[^\s#)'":]*)?(?:#[^\s)'":]*)?/gi,
			(_m, p) => p || '/')
		.replace(/[^\n\t\x20-\x7e\u00a0-\uffff]/g, ' ');  // (control characters out; \n kept for stacks)
	if (text.length > max) text = `${text.slice(0, max)}…`;
	return text;
}

function cleanStack(stack) {
	if (!stack) return '';
	const lines = clean(stack, LIMITS.STACK * 2).split('\n').map(l => l.trim()).filter(Boolean);
	return clean(lines.slice(0, LIMITS.STACK_LINES).join(' | '), LIMITS.STACK);
}

function int(value) {
	const n = Number(value);
	return Number.isFinite(n) ? Math.max(0, Math.min(1e7, Math.round(n))) : 0;
}

/** The report a client sent, reduced to what we log. Null when there is nothing to log. */
function sanitizeReport(body) {
	if (!body || typeof body !== 'object') return null;
	const message = clean(body.message, LIMITS.MESSAGE).trim();
	if (!message) return null;
	return {
		kind: body.kind === 'rejection' ? 'rejection' : 'error',
		message,
		source: clean(body.source, 200).trim(),
		line: int(body.line),
		col: int(body.col),
		stack: cleanStack(body.stack),
		build: clean(body.build, 40).replace(/[^\w.-]/g, ''),
		viewport: /^\d{2,5}x\d{2,5}$/.test(String(body.viewport || '')) ? String(body.viewport) : '',
		touch: body.touch === true,
		edition: clean(body.edition, 20).replace(/[^\w-]/g, ''),
	};
}

function createClientErrorLog({ now = () => Date.now(), log = (line) => console.warn(line) } = {}) {
	const seen = new Map();   // signature -> { at, skipped }
	let hourStart = 0;
	let hourCount = 0;

	/** @returns {boolean} whether a line was written */
	function record(report) {
		if (!report) return false;
		const t = now();
		const signature = `${report.kind}|${report.message}|${report.source}:${report.line}:${report.col}`;
		const prior = seen.get(signature);
		if (prior && t - prior.at < LIMITS.REPEAT_MS) {
			prior.skipped++;
			return false;
		}
		if (t - hourStart >= 60 * 60 * 1000) {
			hourStart = t;
			hourCount = 0;
		}
		if (hourCount >= LIMITS.MAX_PER_HOUR) return false;
		hourCount++;

		const repeats = prior && prior.skipped ? ` (+${prior.skipped} more since last logged)` : '';
		seen.delete(signature);
		seen.set(signature, { at: t, skipped: 0 });
		if (seen.size > LIMITS.MAX_SIGNATURES) seen.delete(seen.keys().next().value);

		const where = report.source ? ` at ${report.source}:${report.line}:${report.col}` : '';
		const context = [report.build && `build ${report.build}`, report.edition, report.viewport,
			report.touch ? 'touch' : null].filter(Boolean).join(', ');
		log(`[ClientError] ${report.kind}: ${report.message}${where}${repeats}`
			+ `${context ? ` [${context}]` : ''}${report.stack ? ` stack: ${report.stack}` : ''}`);
		return true;
	}

	return { record };
}

/** POST /client-error (mounted under /api, so behind the API rate limit). */
function createClientErrorRouter(options = {}) {
	const errors = createClientErrorLog(options);
	const router = express.Router();
	// sendBeacon posts the JSON as text/plain (no preflight), so parse both.
	router.post('/client-error', express.text({ type: ['text/plain', 'application/json'], limit: '8kb' }), (req, res) => {
		let body = req.body;
		if (typeof body === 'string') {
			try { body = JSON.parse(body); } catch (_) { body = null; }
		}
		errors.record(sanitizeReport(body));
		res.status(204).end();
	});
	return router;
}

module.exports = { LIMITS, sanitizeReport, createClientErrorLog, createClientErrorRouter };
