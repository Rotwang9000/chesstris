/**
 * @jest-environment jsdom
 *
 * The capture toast says how to answer (2026-12-03 staged raid: during
 * the tetris turn a tap on a piece does nothing, so the victim didn't
 * know how to answer while the 25 s ran).
 */

import { answerHint } from '../../public/js/enhanced-gameCore/networkEvents.js';

test('in the chess turn: just whose move it is', () => {
	expect(answerHint({ turnPhase: 'chess' }, true)).toBe('Your move: they must wait for your answer.');
});

test('in the tetris turn: how to get to the chess move', () => {
	expect(answerHint({ turnPhase: 'tetris' }, true)).toMatch(/Tap "Skip to chess move" to answer now\.$/);
	expect(answerHint({ turnPhase: 'tetris' }, false)).toMatch(/Press C to answer now\.$/);
});

describe('a young king fled (captureShield)', () => {
	// (import kept local: same module as answerHint)
	const { kingFledText } = require('../../public/js/enhanced-gameCore/networkEvents.js');
	test('the defender hears how many escapes are left, then that the next is the last', () => {
		expect(kingFledText({ defenderId: 'me', attackerId: 'x', escapesLeft: 1 }, 'me')).toMatch(/1 more time —/);
		expect(kingFledText({ defenderId: 'me', attackerId: 'x', escapesLeft: 0 }, 'me')).toMatch(/last time/);
	});
	test('the attacker is told why the king got away; onlookers get no toast', () => {
		expect(kingFledText({ defenderId: 'd', attackerId: 'me', escapesLeft: 1 }, 'me')).toMatch(/young/);
		expect(kingFledText({ defenderId: 'd', attackerId: 'a', escapesLeft: 1 }, 'me')).toBeNull();
	});
});
