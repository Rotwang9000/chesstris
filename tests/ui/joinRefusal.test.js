/**
 * @jest-environment jsdom
 *
 * A refused join keeps the server's words (a fallen kingdom's player
 * saw "Failed to enter world: Unknown error").
 */

import { joinRefusal } from '../../public/js/utils/NetworkManagerClass.js';

test('the server\'s message, with its reason as the code', () => {
	const err = joinRefusal({
		success: false, error: 'eliminated', reason: 'eliminated',
		message: 'Your kingdom has fallen. Refresh the page to start a new one.',
	});
	expect(err).toBeInstanceOf(Error);
	expect(err.message).toBe('Your kingdom has fallen. Refresh the page to start a new one.');
	expect(err.code).toBe('eliminated');
});

test('a bare error code still reads as something', () => {
	const err = joinRefusal({ error: 'Player not registered' });
	expect(err.message).toBe('Player not registered');
	expect(err.code).toBe('Player not registered');
	expect(joinRefusal(null).code).toBe('join_failed');
});
