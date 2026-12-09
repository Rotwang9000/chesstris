/**
 * Network Manager Module - Singleton Implementation
 * This file creates a proper singleton instance of the NetworkManager class
 * and exports its methods to maintain compatibility with existing code.
 */
import NetworkManagerClass from './NetworkManagerClass.js';

// Implement proper singleton pattern
let instance = null;

/**
 * Get singleton instance of NetworkManager
 * @returns {NetworkManagerClass} The singleton instance
 */
function getInstance() {
	if (instance === null) {
		console.log('Creating new NetworkManager instance');
		instance = new NetworkManagerClass();
	}
	return instance;
}

// Get the singleton instance
const networkManagerInstance = getInstance();

/**
 * Prefer a name the user actually chose. The class default is `'Guest'`,
 * which must never overwrite `localStorage` on reconnect.
 */
function resolvePlayerName(explicitName) {
	if (explicitName && String(explicitName).trim() && explicitName !== 'Guest') {
		return String(explicitName).trim();
	}
	try {
		const stored = localStorage.getItem('playerName');
		if (stored && stored.trim()) return stored.trim();
	} catch (_e) { /* private browsing */ }
	if (explicitName && String(explicitName).trim()) return String(explicitName).trim();
	return 'Guest';
}

// Export the instance methods to maintain the same module interface
export function initialize(playerName = 'Guest') {
	return networkManagerInstance.initialize(resolvePlayerName(playerName));
}

export function ensureConnected(playerNameArg = null, maxAttempts = 3) {
	return networkManagerInstance.ensureConnected(resolvePlayerName(playerNameArg), maxAttempts);
}

export function joinGame(gameIdArg) {
	return networkManagerInstance.joinGame(gameIdArg);
}

export function leaveGame() {
	return networkManagerInstance.leaveGame();
}

export function onMessage(messageType, handler) {
	networkManagerInstance.onMessage(messageType, handler);
}

export function addEventListener(eventType, callback) {
	networkManagerInstance.addEventListener(eventType, callback);
}

export function removeEventListener(eventType, callback) {
	networkManagerInstance.removeEventListener(eventType, callback);
}

export function on(eventType, callback) {
	networkManagerInstance.on(eventType, callback);
}

export function sendMessage(eventType, data) {
	return networkManagerInstance.sendMessage(eventType, data);
}

export function submitTetrominoPlacement(tetromino) {
	return networkManagerInstance.submitTetrominoPlacement(tetromino);
}

export function submitChessMove(move) {
	return networkManagerInstance.submitChessMove(move);
}

export function detonatePawn(pieceId) {
	return networkManagerInstance.detonatePawn(pieceId);
}

export function promotePawn(pieceId) {
	return networkManagerInstance.promotePawn(pieceId);
}

export function redeemPromotion(capturedType, creditId, callback) {
	return networkManagerInstance.redeemPromotion(capturedType, creditId, callback);
}

export function deployPromotion(pawnId, capturedType, callback) {
	return networkManagerInstance.deployPromotion(pawnId, capturedType, callback);
}

export function launchPromotionShip(pawnId, callback) {
	return networkManagerInstance.launchPromotionShip(pawnId, callback);
}

export function submitDuelResponse(duelId, placement, guess) {
	return networkManagerInstance.submitDuelResponse(duelId, placement, guess);
}

export function getStatus() {
	if (networkManagerInstance && typeof networkManagerInstance.getStatus === 'function') {
		return networkManagerInstance.getStatus();
	}
	return 'unknown';
}

export function isConnected() {
	if (networkManagerInstance && typeof networkManagerInstance.isConnected === 'function') {
		// Force a status check and return the result
		return networkManagerInstance.isConnected();
	}
	return false;
}

export function getPlayerId() {
	return networkManagerInstance.getPlayerId();
}

export function getGameId() {
	return networkManagerInstance.getGameId();
}

export function adoptSpectatorGameId(gameId) {
	return networkManagerInstance.adoptSpectatorGameId(gameId);
}

export function requestPlayerList() {
	return networkManagerInstance.getGameState({
		includePlayers: true,
		includeBoard: false,
		includeChat: false,
		includePhase: false,
		includeChessPieces: false,
		includeTetrominos: false
	});
}

export function getGameState(options = {}) {
	return networkManagerInstance.getGameState(options);
}

export function getCurrentGameState() {
	return networkManagerInstance.getCurrentGameState();
}

export function reconnect(maxAttempts = 5) {
	return networkManagerInstance.ensureConnected(null, maxAttempts);
}

/** Ask the server for one full state snapshot (after a reconnect). */
export function requestFullState() {
	return networkManagerInstance.requestFullState();
}

/** Reconnect every second while the server restarts (js/ice/iceFreeze.js). */
export function setUrgentReconnect(on) {
	if (typeof networkManagerInstance.setUrgentReconnect === 'function') {
		networkManagerInstance.setUrgentReconnect(on);
	}
}

export function getSocket() {
	return networkManagerInstance.getSocket();
}

export function exitGame() {
	return networkManagerInstance.exitGame();
}

export function startGameStatePolling() {
	if (networkManagerInstance.startGameStatePolling) {
		return networkManagerInstance.startGameStatePolling();
	}
	return false;
}

export function stopGameStatePolling() {
	if (networkManagerInstance.stopGameStatePolling) {
		return networkManagerInstance.stopGameStatePolling();
	}
	return false;
}

// Export the instance as default for modern imports
export default networkManagerInstance; 