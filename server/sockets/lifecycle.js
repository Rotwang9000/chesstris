/**
 * Game-lifecycle socket handlers (restart, start, exit, disconnect-game).
 * The disconnect grace timer logic lives in connection.js — these
 * handlers cover the explicit user actions.
 */

const World = require('../world/World');
const Sessions = require('../world/Sessions');
const captureShield = require('../world/captureShield');
const { isWorldAdminAllowed } = require('../security/adminGate');
const { isDevelopmentEnv } = require('../security/env');

function registerLifecycleHandlers(socket, ctx) {
	const {
		playerId,
		io,
		broadcaster,
		lifecycleService,
		aiRunner,
		spectatorRegistry,
		pauseService,
		dormantKingdom,
	} = ctx;

	// ── Dev-only stress spawner ──────────────────────────────────────
	// Lets a tester pile on AI players to gauge how the renderer copes
	// (and whether we need distance fading). Guarded to development
	// so it can never be abused on production or staging. `{ count }` adds
	// that many bots (cycling difficulties) with the duplicate-trim
	// suspended; `{ cleanup: true }` re-enables the trim and collapses
	// the roster back to normal.
	socket.on('dev_add_ai', (data = {}, callback) => {
		const done = (r) => { if (typeof callback === 'function') callback(r); };
		if (!isDevelopmentEnv()) {
			return done({ success: false, error: 'disabled outside development' });
		}
		try {
			if (data && data.cleanup) {
				if (typeof aiRunner.setTrimSuspended === 'function') aiRunner.setTrimSuspended(false);
				const removed = typeof aiRunner.trimDuplicateAis === 'function'
					? aiRunner.trimDuplicateAis() : 0;
				broadcaster.broadcastGameUpdate({ forceFullUpdate: true });
				return done({ success: true, cleanup: true, removed });
			}
			const count = Math.max(1, Math.min(60, Number(data && data.count) || 1));
			const difficulties = ['easy', 'medium', 'hard'];
			if (typeof aiRunner.setTrimSuspended === 'function') aiRunner.setTrimSuspended(true);
			let added = 0;
			for (let i = 0; i < count; i++) {
				aiRunner.addComputerPlayer(difficulties[i % difficulties.length]);
				added++;
			}
			broadcaster.broadcastGameUpdate({ forceFullUpdate: true });
			const total = World.listComputerPlayers().length;
			console.log(`[DevStress] Added ${added} AI players (total AI now ${total}).`);
			return done({ success: true, added, totalAi: total });
		} catch (err) {
			console.error('[DevStress] dev_add_ai failed:', err);
			return done({ success: false, error: err.message });
		}
	});

	// World-admin only: this wipes every board, piece and home zone for
	// all players. The client never emits it.
	socket.on('restart_game', (data) => {
		if (!isWorldAdminAllowed(data)) {
			socket.emit('error', { message: 'Not allowed' });
			return;
		}
		try {
			lifecycleService.restartWorld({ requestedBy: playerId });
		} catch (error) {
			console.error('Error handling restart_game request:', error);
			socket.emit('error', { message: 'Error restarting game' });
		}
	});

	socket.on('startGame', (options = {}, callback) => {
		if (!isWorldAdminAllowed(options)) {
			if (typeof callback === 'function') callback({ success: false, error: 'not_allowed' });
			return;
		}
		try {
			const world = World.getWorld();
			if (!world) {
				if (callback) callback({ success: false, error: 'World not initialised' });
				return;
			}

			socket.join(world.id);
			world.status = 'playing';
			world.startTime = Date.now();
			World.markDirty();

			const humans = World.listHumanPlayers();
			if (humans.length === 1 && !options.noComputer && World.listComputerPlayers().length === 0) {
				aiRunner.addComputerPlayer();
			}

			io.to(world.id).emit('game_started', {
				gameId: world.id,
				players: broadcaster.buildPlayersList(world),
				state: broadcaster.buildGameStatePayload(world),
			});

			if (callback) callback({ success: true, gameId: world.id });
			console.log(`Game ${world.id} started by player ${playerId}`);
		} catch (error) {
			console.error('Error starting game:', error);
			if (callback) callback({ success: false, error: 'Server error' });
		}
	});

	socket.on('disconnect_game', (_data, callback) => {
		try {
			const world = World.getWorld();
			if (!world) {
				if (callback) callback({ success: true });
				return;
			}

			try { socket.leave(world.id); } catch (_ignore) {}

			spectatorRegistry.stop(playerId);
			if (callback) callback({ success: true });
		} catch (error) {
			console.error('Error handling disconnect_game:', error);
			if (callback) callback({ success: false, error: 'Error leaving game' });
		}
	});

	socket.on('exit_game', (_data, callback) => {
		console.log(`Player ${playerId} explicitly exiting game`);
		try {
			lifecycleService.removePlayerCompletely(playerId);
			Sessions.unbind(socket.id);
			if (callback) callback({ success: true });
		} catch (error) {
			console.error('Error handling exit_game:', error);
			if (callback) callback({ success: false, error: 'Server error' });
		}
	});

	socket.on('pause_player', (_data, callback) => {
		try {
			if (!pauseService) {
				if (callback) callback({ success: false, error: 'pause_unavailable' });
				return;
			}
			const result = pauseService.pause(playerId);
			if (callback) {
				callback({
					success: !!result.ok,
					error: result.ok ? undefined : result.error,
					status: result.status || null,
				});
			}
		} catch (err) {
			console.error('Error handling pause_player:', err);
			if (callback) callback({ success: false, error: 'server_error' });
		}
	});

	socket.on('resume_player', (_data, callback) => {
		try {
			if (!pauseService) {
				if (callback) callback({ success: false, error: 'pause_unavailable' });
				return;
			}
			const result = pauseService.resume(playerId, { reason: 'manual' });
			if (callback) {
				callback({
					success: !!result.ok,
					error: result.ok ? undefined : result.error,
					status: result.status || null,
				});
			}
		} catch (err) {
			console.error('Error handling resume_player:', err);
			if (callback) callback({ success: false, error: 'server_error' });
		}
	});

	socket.on('pause_status', (_data, callback) => {
		try {
			if (!pauseService) {
				if (callback) callback({ success: false, error: 'pause_unavailable' });
				return;
			}
			const status = pauseService.getStatus(playerId);
			if (callback) callback({ success: true, status: status || null });
		} catch (err) {
			if (callback) callback({ success: false, error: 'server_error' });
		}
	});

	socket.on('restore_kingdom', (data, callback) => {
		try {
			if (!dormantKingdom) {
				if (callback) callback({ success: false, error: 'restore_unavailable' });
				return;
			}
			const mode = data?.mode === 'fresh' ? 'fresh' : 'relocate';
			const player = World.getPlayer(playerId);
			if (!player?.stowedKingdom) {
				if (callback) callback({ success: false, error: 'no_stowed_kingdom' });
				return;
			}
			const result = dormantKingdom.restorePlayer(playerId, mode, player.name);
			if (!result || !result.success) {
				if (callback) callback({ success: false, error: result?.error || 'restore_failed' });
				return;
			}
			// A kingdom set down again (relocated or fresh) is as new as a
			// first one: the same shelter (world/captureShield.js).
			const shelteredUntil = captureShield.shelter(
				World.getWorld(), playerId, captureShield.SHIELD.NEW_KINGDOM_MS,
			);
			const worldId = World.getWorldId();
			socket.join(worldId);
			broadcaster.emitFullStateTo(socket);
			broadcaster.broadcastGameUpdate({ forceFullUpdate: true });
			if (callback) {
				callback({
					success: true,
					mode,
					relocateFallback: !!result.relocateFallback,
					relocated: result.relocated || null,
					homeZone: result.homeZone || null,
					shelteredMs: shelteredUntil ? Math.max(0, shelteredUntil - Date.now()) : 0,
					gameState: broadcaster.buildGameStatePayload(),
				});
			}
		} catch (err) {
			console.error('Error handling restore_kingdom:', err);
			if (callback) callback({ success: false, error: 'server_error' });
		}
	});
}

module.exports = { registerLifecycleHandlers };
