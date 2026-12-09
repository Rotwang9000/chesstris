#!/usr/bin/env node
/**
 * Generate the client's battle sea plan mirror.
 *
 *   server/battle/seaPlan.js  (CommonJS, the source of truth)
 *     → public/js/battle/seaPlanClient.js  (ESM, generated)
 *
 * The plan maths is dependency-free, so the mirror is the very same code
 * with its CommonJS wrapper swapped for ESM exports: the client's sink
 * times, warnings and placement refusals equal the server's.
 *
 *   node scripts/gen-sea-plan-client.js          write the mirror
 *   node scripts/gen-sea-plan-client.js --check  exit 1 if it is stale
 *
 * tests/ui/seaPlanParity.test.js runs the same check and compares both
 * modules' answers.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'server', 'battle', 'seaPlan.js');
const TARGET = path.join(ROOT, 'public', 'js', 'battle', 'seaPlanClient.js');

const HEADER = `/*
 * GENERATED FILE: do not edit by hand.
 * Source: server/battle/seaPlan.js
 * Regenerate: npm run gen:sea-plan
 * (tests/ui/seaPlanParity.test.js fails when this file is stale.)
 */
`;

/**
 * Turn the CommonJS plan module into an ES module.
 * @param {string} source
 * @returns {string}
 */
function toEsm(source) {
	if (/\brequire\s*\(/.test(source)) {
		throw new Error('seaPlan.js must stay dependency-free to be mirrored (found require())');
	}
	const exportsMatch = source.match(/module\.exports\s*=\s*\{([\s\S]*?)\};?\s*$/);
	if (!exportsMatch) throw new Error('seaPlan.js: could not find a trailing module.exports = { ... }');
	const names = exportsMatch[1]
		.split(',')
		.map(s => s.replace(/\/\/.*$/gm, '').trim())
		.filter(Boolean);
	for (const name of names) {
		if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
			throw new Error(`seaPlan.js: only shorthand exports can be mirrored (got "${name}")`);
		}
	}
	const body = source
		.slice(0, exportsMatch.index)
		.replace(/^'use strict';\s*\n/m, '')
		.trimEnd();
	return `${HEADER}\n${body}\n\nexport {\n${names.map(n => `\t${n},`).join('\n')}\n};\n`;
}

function generate() {
	return toEsm(fs.readFileSync(SOURCE, 'utf8'));
}

if (require.main === module) {
	const out = generate();
	if (process.argv.includes('--check')) {
		const current = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : '';
		if (current !== out) {
			console.error('public/js/battle/seaPlanClient.js is stale: run npm run gen:sea-plan');
			process.exit(1);
		}
		console.log('seaPlanClient.js is up to date');
	} else {
		fs.writeFileSync(TARGET, out);
		console.log(`wrote ${path.relative(ROOT, TARGET)}`);
	}
}

module.exports = { generate, toEsm, SOURCE, TARGET };
