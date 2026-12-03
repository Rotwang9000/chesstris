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
