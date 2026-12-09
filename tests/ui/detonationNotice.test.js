/**
 * @jest-environment jsdom
 *
 * A battle king the sea took was announced as "Your king has detonated!"
 * — and, to everyone in the world, "An opponent detonated their king!"
 * (the server sends every detonation to the whole world). Now: only the
 * view it belongs to hears it, and a drowned battle king isn't called
 * "detonated" (the battle's own "🌊 The sea took …" says it).
 */

import { detonationNotice } from '../../public/js/enhanced-gameCore/networkEvents.js';

const seat = 'battle-b1-s0';
const rival = 'battle-b1-s1';
const elsewhere = 'battle-b2-s0';
const inBattle = { localPlayerId: seat, activeBattle: { id: 'b1', centre: { x: 2000, z: 2000 } } };
const inWorld = { localPlayerId: 'me', activeBattle: null };
const drowned = reason => ({ playerId: rival, reason });

test('the sea took a king in my battle: in view, but no "detonated" toast (mine or theirs)', () => {
	expect(detonationNotice(inBattle, drowned('lives_exhausted_fell_to_water'))).toEqual({ inView: true, toast: null });
	expect(detonationNotice(inBattle, drowned('ai_lives_exhausted_fell_to_water'))).toEqual({ inView: true, toast: null });
	expect(detonationNotice(inBattle, { playerId: seat, reason: 'lives_exhausted_fell_to_water' }))
		.toEqual({ inView: true, toast: null });
});

test('another arena, or any battle seen from the world: nothing at all', () => {
	expect(detonationNotice(inBattle, { playerId: elsewhere, reason: 'lives_exhausted_fell_to_water' }).inView).toBe(false);
	expect(detonationNotice(inWorld, drowned('lives_exhausted_fell_to_water'))).toEqual({ inView: false, toast: null });
	expect(detonationNotice(inWorld, { playerId: rival, reason: 'captured' }).inView).toBe(false);
});

test('world detonations are still announced in the world', () => {
	expect(detonationNotice(inWorld, { playerId: 'me', reason: 'lone_king' }).toast.text).toBe('Your king has detonated!');
	expect(detonationNotice(inWorld, { playerId: 'bot7', reason: 'ai_lone_king' }).toast.text)
		.toBe('A bot was down to its lone king — its kingdom crumbles.');
	expect(detonationNotice(inWorld, { playerId: 'p2', reason: 'lone_king' }).toast.text).toBe('An opponent detonated their king!');
});
