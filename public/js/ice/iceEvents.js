/**
 * Thaw notices, with no dependencies: a module holding a local clock
 * (the check countdown, the shelter clock) subscribes here without
 * pulling in the network stack. The page's ice controller (index.js)
 * calls `emitIceThaw` on every thaw.
 */

const listeners = new Set();

/** `fn(frozenForMs)` after each thaw. @returns {Function} unsubscribe */
export function onIceThaw(fn) {
	if (typeof fn !== 'function') return () => {};
	listeners.add(fn);
	return () => listeners.delete(fn);
}

export function emitIceThaw(frozenForMs) {
	for (const fn of [...listeners]) {
		try { fn(frozenForMs); } catch (err) { console.warn('[Ice] thaw listener failed:', err); }
	}
}
