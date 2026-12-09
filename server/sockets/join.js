/**
 * `join_game` and `create_game` socket handlers.  In the single-world
 * model both flows end with the socket joined to the global world room
 * and the player record present in `World.players`.
 */

const World = require('../world/World');
const { validatePlayerName } = require('../utils/validation');
const { isWorldAdminAllowed } = require('../security/adminGate');
const funnel = require('../observability/funnel');
const Sessions = require('../world/Sessions');
const captureShield = require('../world/captureShield');
const freeze = require('../world/freeze');

function registerJoinHandlers(socket, ctx) {
	const {
		playerId,
		io,
		broadcaster,
		integrityService,
		lifecycleService,
		persistence,
		gameManager,
		missingKingSweep,
		dormantKingdom,
	} = ctx;

	socket.on('join_game', (data, callback) => {
		try {
			const player = World.getPlayer(playerId);
			if (!player) {
				if (callback) callback({ success: false, error: 'Player not registered' });
				return;
			}

			// An eliminated player starts over by refreshing, which mints a
			// fresh identity (connection.js). Re-joining on the same socket
			// used to respawn them in place with kingLives 0 and their old
			// basket and score.
			if (player.eliminated) {
				if (callback) {
					callback({
						success: false,
						error: 'eliminated',
						reason: 'eliminated',
						message: 'Your kingdom has fallen. Refresh the page to start a new one.',
					});
				}
				return;
			}

			const requestedName = validatePlayerName(data?.playerName);
			// `'Guest'` is the client's connection placeholder — never let it
			// stomp a name the player already chose.
			if (requestedName && requestedName.toLowerCase() !== 'guest') {
				player.name = requestedName;
			}

			const worldId = World.getWorldId();
			const world = World.getWorld();
			const hasHomeZone = !!(world?.homeZones?.[playerId]);

			// Kingdom was stowed after a long idle spell — don't spawn a
			// second kingdom on top. The client must choose relocate vs fresh.
			if (player.stowedKingdom && !hasHomeZone && dormantKingdom) {
				socket.join(worldId);
				const summary = dormantKingdom.stowedSummary(player);
				if (callback) {
					callback({
						success: true,
						gameId: worldId,
						playerId,
						playerName: player.name,
						needsKingdomChoice: true,
						stowedKingdom: summary,
						timestamp: Date.now(),
					});
				}
				return;
			}

			// Funnel: no home zone yet = this is their first entry into the
			// world (registerPlayer creates one below). Reconnects skip this.
			const isFirstWorldEntry = !World.getWorld()?.homeZones?.[playerId];

			// Ensures the player has a home zone + chess pieces.  If they
			// already have both, registerPlayer is a no-op and returns the
			// existing record.
			const registration = gameManager.registerPlayer(worldId, playerId, player.name, false);
			if (!registration.success) {
				console.error(`Failed to register player ${playerId}:`, registration.error);
				if (callback) callback({ success: false, error: registration.error });
				return;
			}
			persistence.markDirty();
			if (isFirstWorldEntry && !player.isComputer) funnel.recordWorldJoin();

			// A fair start (world/captureShield.js): a new kingdom, or one
			// whose ruler has been away a while, can't be captured from
			// for a moment. The return shelter is offered once per coming
			// online (a reload, a second tab or a repeated join_game
			// doesn't renew it), from the saved disconnect time so a
			// restart doesn't hand it to everyone.
			// During the hold after a restart these clocks start when play
			// resumes, not while the realm is still frozen (freeze.playNow).
			const cameOnline = Sessions.takeCameOnline(playerId);
			const playAt = freeze.playNow();
			if (isFirstWorldEntry) captureShield.founded(World.getWorld(), playerId, playAt);
			const shelteredUntil = isFirstWorldEntry
				? captureShield.shelter(World.getWorld(), playerId, captureShield.SHIELD.NEW_KINGDOM_MS, playAt)
				: (cameOnline && captureShield.awayLongEnough(player, playAt)
					? captureShield.shelter(World.getWorld(), playerId, captureShield.SHIELD.RETURN_MS, playAt)
					: 0);

			socket.join(worldId);

			const integrityResult = integrityService.runIslandIntegrityPass({ emitAnimation: false });
			if (integrityResult.changed) {
				persistence.markDirty();
				broadcaster.broadcastGameUpdate();
			}

			// Rescue the player on the spot if their persisted state is
			// missing a king (corruption case — see missingKingSweep
			// docs). Without this the user is locked out: the client's
			// tetromino spawn returns null because there's no king to
			// anchor against. Reloading wouldn't help either — the bad
			// state lives on the server.
			if (missingKingSweep && typeof missingKingSweep.tick === 'function') {
				try { missingKingSweep.tick(); }
				catch (rescueErr) {
					console.warn('[Join] Missing-king rescue failed:', rescueErr.message);
				}
			}

			const playersList = broadcaster.buildPlayersList();

			io.to(worldId).emit('player_joined', {
				playerId,
				playerName: player.name,
				gameId: worldId,
				players: playersList,
			});

			broadcaster.emitFullStateTo(socket);

			// Send the captured-piece basket so reconnects + first
			// joins both see what they already hold. We don't bake
			// this into `game_update` because the basket is per-player
			// private state.
			if (typeof broadcaster.emitCapturedBasket === 'function') {
				try { broadcaster.emitCapturedBasket(playerId); }
				catch (basketErr) { console.warn('[Join] basket emit failed:', basketErr.message); }
			}
			if (typeof broadcaster.emitPromotionCredits === 'function') {
				try { broadcaster.emitPromotionCredits(playerId); }
				catch (creditErr) { console.warn('[Join] credits emit failed:', creditErr.message); }
			}

			if (callback) {
				callback({
					success: true,
					gameId: worldId,
					playerId,
					playerName: player.name,
					gameState: broadcaster.buildGameStatePayload(),
					players: playersList,
					// (the page holds its countdown while iced: the hold is not in it)
					shelteredMs: shelteredUntil ? Math.max(0, shelteredUntil - playAt) : 0,
					timestamp: Date.now(),
				});
			}

			console.log(`Player ${playerId} joined world ${worldId}`);
		} catch (error) {
			console.error('Error joining world:', error);
			if (callback) callback({ success: false, error: 'Server error' });
		}
	});

	// World-admin only: it rewrites shared tunables such as maxPlayers
	// (`{ maxPlayers: 1 }` would lock every new player out).
	socket.on('create_game', (settings, callback) => {
		if (!isWorldAdminAllowed(settings)) {
			if (typeof callback === 'function') callback({ success: false, error: 'not_allowed' });
			return;
		}
		try {
			const worldId = lifecycleService.applyWorldSettings(settings || {});
			if (callback) callback({ success: true, gameId: worldId });
		} catch (error) {
			console.error('Error creating game:', error);
			if (callback) callback({ success: false, error: 'Server error' });
		}
	});

	// Rename without reconnecting. The previous "Change Name" UI
	// destroyed and recreated the socket via a page reload, which
	// produced two server-side bugs at once:
	//   1. Anything mid-flight (in-flight chess move, pending
	//      tetromino) was discarded, and
	//   2. If the client raced the auto-init flow it'd send the
	//      mock `DevPlayer_xxx` name and overwrite the real name.
	// This handler exists so the client can just push a new name to
	// the server and have it broadcast in-place.
	socket.on('change_name', (data, callback) => {
		try {
			const player = World.getPlayer(playerId);
			if (!player) {
				if (callback) callback({ success: false, error: 'Player not registered' });
				return;
			}
			const newName = validatePlayerName(data?.playerName);
			if (!newName) {
				if (callback) callback({ success: false, error: 'Invalid name' });
				return;
			}
			if (player.name === newName) {
				if (callback) callback({ success: true, playerName: newName, unchanged: true });
				return;
			}
			const previousName = player.name;
			player.name = newName;
			player.lastActiveAt = Date.now();
			World.markDirty();
			persistence.markDirty();

			const worldId = World.getWorldId();
			const playersList = broadcaster.buildPlayersList();
			io.to(worldId).emit('player_renamed', {
				playerId,
				previousName,
				playerName: newName,
				players: playersList,
			});
			broadcaster.broadcastGameUpdate();
			if (callback) callback({ success: true, playerName: newName });
		} catch (error) {
			console.error('Error renaming player:', error);
			if (callback) callback({ success: false, error: 'Server error' });
		}
	});
}

module.exports = { registerJoinHandlers };
