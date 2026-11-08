import { CardSuits, shuffleArray } from "@durachok/engine";
import { GameSettings, LobbyInfo } from "@durachok/transport";
import { GameStatus } from "@durachok/transport";
import { Lobby, Message } from "@durachok/transport";
import { Player } from "@durachok/transport";
import { TRPCError } from "@trpc/server";
import { UpdateQuery } from "mongoose";
import { customAlphabet } from "nanoid";
import { Logger } from "pino";

import { MAX_ATTEMPTS, atVersion } from "../lib/database";
import Lobbies, { ILobby, PopulatedLobbyDocument, PopulatedLobbyFields } from "../models/lobby.model";
import { TokenPayload } from "../schemas/auth";
import { DBLobby, DBLobbySchema, DBPlayer } from "../schemas/lobby";
import { expr, isDef } from "../utils";
import {
    CommonService,
    ConflictError,
    InvalidLobbySettingsError,
    InvalidLobbyStateError,
    LobbyFullError,
    LobbyNotFoundError,
    PlayerAlreadyInLobbyError,
    PlayerNotInLobbyError,
} from "./common";
import { ImageService } from "./image";

/** Options for reading a lobby's state. */
interface LobbyStateOptions {
    /** Whether to include the passphrase, which only the owner may see. */
    withPassphrase?: boolean;
}

/** A change to a lobby, @see LobbyService.change. */
interface LobbyChange<T> {
    /** The update to save, or none if the lobby stays as it is. */
    update?: UpdateQuery<ILobby>;
    /** What the change answers with, once it is saved. */
    result: T;
}

export class LobbyService {
    public constructor(
        private readonly logger: Logger,
        private commonService: CommonService,
        private imageService: ImageService,
    ) {}

    /** Generate a new game pin. */
    private async newGamePin(): Promise<string> {
        const alphabet = customAlphabet("1234567890", 6);
        let candidate = alphabet();

        // ##Hack: Very unlikely to happen, but just in case we have a collision.
        while (isDef(await Lobbies.findOne({ pin: candidate }))) {
            candidate = alphabet();
        }

        return candidate;
    }

    /** Generate a new game passphrase */
    private newGamePassphrase(): string {
        const suites = Object.values(CardSuits);
        shuffleArray(suites);
        return suites.join("");
    }

    /** Get an enriched Lobby object. */
    private async enrich(lobby: PopulatedLobbyDocument): Promise<DBLobby> {
        const result = await DBLobbySchema.safeParseAsync(lobby.toObject());

        if (result.success) {
            return result.data;
        }

        this.logger.error("Failed to parse lobby:\n" + result.error);
        throw new Error("Could not parse lobby");
    }

    /** Convert a lobby object into a lobby info object. */
    private lobbyIntoInfo(lobby: DBLobby): LobbyInfo {
        return {
            pin: lobby.pin,
            joinable: lobby.status === "waiting" && lobby.players.length < lobby.maxPlayers,
            passphrase: isDef(lobby.passphrase),
            players: lobby.players.length,
            maxPlayers: lobby.maxPlayers,
            status: lobby.status,
        };
    }

    private async getUserAsPlayer(userId: string): Promise<Player> {
        const user = await this.commonService.getUserDbObject(userId);

        return {
            name: user.name,
            id: user.id,
            image: await this.imageService.getUserImage(user.id),
        };
    }

    /**
     * Convert a lobby into the lobby state object.
     *
     * @@Todo: perhaps unify the `LobbyInfo` and the `LobbyState` objects.
     */
    private async lobbyIntoState(lobby: DBLobby, { withPassphrase = false }: LobbyStateOptions = {}): Promise<Lobby> {
        return {
            pin: lobby.pin,
            /** Settings */
            hasPassphrase: isDef(lobby.passphrase),
            ...(withPassphrase && isDef(lobby.passphrase) ? { passphrase: lobby.passphrase } : {}),
            maxPlayers: lobby.maxPlayers,
            shortGameDeck: lobby.shortGameDeck,
            freeForAll: lobby.freeForAll,
            disableChat: lobby.disableChat,
            randomisePlayerOrder: lobby.randomisePlayerOrder,
            roundTimeout: lobby.roundTimeout,
            mythicMode: lobby.mythicMode,

            /** State */
            version: lobby.version,
            status: lobby.status,
            chat: lobby.chat,
            // The players who confirmed their place: the owner, and everyone who connected.
            players: await Promise.all(
                lobby.players
                    .filter((p) => p.confirmed)
                    .map((p) => {
                        if (p.registered) {
                            return this.getUserAsPlayer(p.registered);
                        }
                        return {
                            name: p.name,
                            registered: null,
                            id: p.name,
                        };
                    }),
            ),
            owner: await this.getUserAsPlayer(lobby.owner.id),
        };
    }

    /**
     * Find the player that a token belongs to in a lobby: a registered user by their
     * account, and an anonymous player by the name and lobby that their token is for.
     */
    public async findPlayer(token: TokenPayload, pin: string): Promise<DBPlayer | undefined> {
        // @@Todo: There is a potential problem, if a lobby pin is re-used within
        // the expiration time of the token, then the user could join the new
        // lobby without the owner's permission or without going through the standard
        // join process. Mitigation is to parametrise the token over the `id` of the
        // lobby which should be unique.
        if (token.kind === "anonymous" && token.pin !== pin) {
            return undefined;
        }

        const lobby = await this.getRaw(pin);
        return lobby?.players.find((player) => {
            if (token.kind === "registered") {
                return player.registered === token.user.id;
            }
            return !isDef(player.registered) && player.name === token.name;
        });
    }

    /** Check if a user has access to a lobby, i.e. they are one of its players. */
    public async hasAccess(token: TokenPayload, pin: string): Promise<boolean> {
        return isDef(await this.findPlayer(token, pin));
    }

    /**
     * Check if the user has owner right s to a lobby.
     *
     * @param token - The token of the user.
     * @param pin - The pin of the lobby.
     *
     * @returns Whether the user has owner access to the lobby.
     */
    public async hasOwnerAccess(token: TokenPayload, pin: string): Promise<boolean> {
        if (token.kind === "registered") {
            return isDef(await Lobbies.findOne({ pin, owner: token.user.id }));
        }
        return false;
    }

    /**
     * Check whether a user is within a lobby.
     *
     * @param pin - The pin of the lobby.
     * @param name - The name of the user.
     * @param userId - The user's ID, if they are registered.
     *
     * @returns Whether the user is in the lobby.
     * */
    public async isUserInLobby(pin: string, name: string, userId?: string): Promise<boolean> {
        return isDef(
            await Lobbies.findOne({
                pin,
                $or: [{ "players.name": name }, ...(userId ? [{ "players.registered": userId }] : [])],
            }),
        );
    }

    /** Get a lobby in the "DB" format. */
    private async getRaw(pin: string): Promise<DBLobby | undefined> {
        const game = await Lobbies.findOne({ pin }).populate<Pick<PopulatedLobbyFields, "owner">>("owner").exec();

        if (!isDef(game)) {
            this.logger.warn("Failed to find lobby with pin: " + pin);
            return undefined;
        }

        return await this.enrich(game);
    }

    /**
     * Change a lobby, deciding the change from the lobby as it is now. It is only saved if
     * nothing else changed the lobby since it was read, and otherwise decided again from
     * the lobby as it is then, @see atVersion.
     *
     * @param decide - Works out the change from the lobby, and throws if it isn't possible.
     *
     * @returns What the change answered with.
     */
    private async change<T>(pin: string, decide: (lobby: DBLobby) => LobbyChange<T>): Promise<T> {
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            const lobby = await this.getRaw(pin);
            if (!isDef(lobby)) {
                throw new LobbyNotFoundError();
            }

            const { update, result } = decide(lobby);
            if (!isDef(update)) {
                return result;
            }

            const { matchedCount } = await Lobbies.updateOne(
                { pin, ...atVersion(lobby.version) },
                { ...update, $inc: { version: 1 } },
            );
            if (matchedCount > 0) {
                return result;
            }
        }

        this.logger.warn({ pin }, "gave up on a change to a lobby that kept changing");
        throw new ConflictError();
    }

    /** Get a lobby state. */
    public async get(pin: string, options: LobbyStateOptions = {}): Promise<Lobby> {
        const lobby = await this.getRaw(pin);
        if (!isDef(lobby)) {
            throw new LobbyNotFoundError();
        }

        return this.lobbyIntoState(lobby, options);
    }

    /** Check a passphrase against a lobby's, which is correct if the lobby has none. */
    public async checkPassphrase(pin: string, passphrase: string | undefined): Promise<boolean> {
        const lobby = await this.getRaw(pin);
        if (!isDef(lobby)) {
            throw new LobbyNotFoundError();
        }

        return !isDef(lobby.passphrase) || lobby.passphrase === passphrase;
    }

    /** Get the status of a lobby. */
    public async getStatus(pin: string): Promise<GameStatus> {
        const lobby = await this.getRaw(pin);
        if (!isDef(lobby)) {
            throw new LobbyNotFoundError();
        }

        return lobby.status;
    }

    /** Get basic information about a lobby. */
    public async getInfo(pin: string): Promise<LobbyInfo | undefined> {
        const lobby = await this.getRaw(pin);
        if (!isDef(lobby)) {
            throw new LobbyNotFoundError();
        }

        return this.lobbyIntoInfo(lobby);
    }

    /** Get all of the players that are currently in the lobby */
    public async getPlayers(pin: string): Promise<DBPlayer[]> {
        const lobby = await this.getRaw(pin);
        if (!isDef(lobby)) {
            throw new LobbyNotFoundError();
        }

        return lobby.players;
    }

    /** Get all lobbies by a given user */
    public async getByOwner(userId: string): Promise<LobbyInfo[]> {
        const items = await Lobbies.find({ owner: userId }).populate<Pick<PopulatedLobbyFields, "owner">>("owner");
        const lobbies = await Promise.all(items.map((i) => this.enrich(i)));
        return lobbies.map(this.lobbyIntoInfo);
    }

    /**
     * Add a user to a waiting lobby, if it has a free place, and nobody in it has their
     * name, or their account.
     */
    public async addUserTo(pin: string, player: DBPlayer): Promise<void> {
        await this.change(pin, (lobby) => {
            if (lobby.status !== "waiting" || lobby.players.length >= lobby.maxPlayers) {
                throw new LobbyFullError();
            }

            const taken = lobby.players.some(
                (other) =>
                    other.name === player.name || (isDef(player.registered) && other.registered === player.registered),
            );
            if (taken) {
                throw new PlayerAlreadyInLobbyError();
            }

            return { update: { $push: { players: player } }, result: undefined };
        });
    }

    /** Confirm that the user is playing in the lobby, from the given connection. */
    public async confirmUser(pin: string, name: string, socket: string): Promise<void> {
        await this.change(pin, (lobby) => {
            const index = lobby.players.findIndex((player) => player.name === name);
            if (index < 0) {
                throw new PlayerNotInLobbyError();
            }

            return {
                update: { $set: { [`players.${index}.socket`]: socket, [`players.${index}.confirmed`]: true } },
                result: undefined,
            };
        });
    }

    /**
     * Remove a player from a waiting lobby. The owner can't be removed.
     *
     * @returns The removed player, e.g. to notify their connection.
     */
    public async removePlayer(pin: string, name: string): Promise<DBPlayer> {
        return this.change(pin, (lobby) => {
            if (lobby.status !== "waiting") {
                throw new InvalidLobbyStateError("Players can only leave a lobby before the game starts");
            }

            const player = lobby.players.find((p) => p.name === name);
            if (!isDef(player)) {
                throw new PlayerNotInLobbyError();
            }

            if (player.registered === lobby.owner.id) {
                throw new InvalidLobbyStateError("The owner can't leave their lobby");
            }

            return { update: { $pull: { players: { name } } }, result: player };
        });
    }

    /**
     * Handle a connection closing. A player in a waiting lobby gives up their place,
     * except the owner, but a player in a game keeps it, so that they can rejoin.
     *
     * @returns The pin of the lobby that the connection was in, if it changed the lobby.
     */
    public async disconnect(socket: string): Promise<string | undefined> {
        const found = await Lobbies.findOne({ "players.socket": socket }).select("pin");
        if (!isDef(found)) {
            return undefined;
        }

        try {
            return await this.change(found.pin, (lobby) => {
                // The player may have left, or connected again from elsewhere, since.
                const index = lobby.players.findIndex((p) => p.socket === socket);
                if (index < 0) {
                    return { result: undefined };
                }

                const isOwner = lobby.players[index]!.registered === lobby.owner.id;
                if (lobby.status === "waiting" && !isOwner) {
                    return { update: { $pull: { players: { socket } } }, result: lobby.pin };
                }
                return { update: { $set: { [`players.${index}.socket`]: null } }, result: lobby.pin };
            });
        } catch (e: unknown) {
            // The lobby was deleted since.
            if (e instanceof LobbyNotFoundError) {
                return undefined;
            }
            throw e;
        }
    }

    /**
     * Mark a waiting lobby as playing. Only the players who are connected take part,
     * so everyone else loses their place.
     *
     * @returns The names of the players in the game.
     */
    public async startGame(pin: string): Promise<string[]> {
        return this.change(pin, (lobby) => {
            if (lobby.status !== "waiting") {
                throw new InvalidLobbyStateError("The game has already started");
            }

            const players = lobby.players.filter((p) => p.confirmed && isDef(p.socket));
            if (players.length < 2) {
                throw new InvalidLobbyStateError("A game needs at least two connected players");
            }

            return { update: { $set: { status: "playing", players } }, result: players.map((p) => p.name) };
        });
    }

    /** Mark a lobby as waiting again, after its game finished, so that its players can play another. */
    public async finishGame(pin: string): Promise<void> {
        await this.change(pin, (lobby) =>
            lobby.status === "playing"
                ? { update: { $set: { status: "waiting" } }, result: undefined }
                : { result: undefined },
        );
    }

    /**
     * Send a message from a player to the lobby chat.
     *
     * @param pin - The pin of the lobby.
     * @param socket - The socket of the player.
     * @param message - The message to send.
     */
    public async sendMessage(pin: string, socket: string, message: string): Promise<Message> {
        return this.change(pin, (lobby) => {
            if (lobby.disableChat) {
                throw new InvalidLobbyStateError("Chat is disabled in this lobby");
            }

            const player = lobby.players.find((p) => p.socket === socket);
            if (!isDef(player)) {
                throw new PlayerNotInLobbyError();
            }

            const payload: Message = {
                message,
                time: Date.now(),
                name: player.name,
                owner: expr(() => {
                    if (player.registered) {
                        return player.registered;
                    }
                }),
            };

            return { update: { $push: { chat: payload } }, result: payload };
        });
    }

    /**
     * Create a new lobby with the given `user` as the owner and the provided game settings.
     * */
    public async create(userId: string, settings: GameSettings): Promise<{ pin: string }> {
        const {
            maxPlayers,
            passphrase,
            shortGameDeck,
            freeForAll,
            disableChat,
            randomisePlayerOrder,
            roundTimeout,
            mythicMode,
        } = settings;

        const pin = await this.newGamePin();
        const owner = await this.commonService.getUserDbObject(userId);

        try {
            const ownerAsPlayer = {
                name: owner.name,
                socket: null,
                confirmed: true,
                registered: userId,
            };
            const lobby = new Lobbies({
                pin,
                maxPlayers,
                ...(passphrase ? { passphrase: this.newGamePassphrase() } : {}),
                shortGameDeck,
                freeForAll,
                disableChat,
                randomisePlayerOrder,
                roundTimeout,
                mythicMode,
                status: "waiting",
                // Automatically add the owner to the lobby.
                players: [ownerAsPlayer],
                owner: userId,
                chat: [],
            });

            await lobby.save();

            return {
                pin,
            };
        } catch (e: unknown) {
            this.logger.error(e, "Failed to create lobby");
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        }
    }

    /** Delete a lobby by PIN. */
    public async delete(pin: string): Promise<void> {
        try {
            await Lobbies.deleteOne({ pin });

            // @@Todo: socket events!
            // kick everyone from the lobby if any connections are present.
            // emitLobbyEvent(pin, ClientEvents.CLOSE, { reason: "lobby_closed" });
        } catch (e: unknown) {
            this.logger.error(e, "Failed to delete lobby");
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        }
    }

    /**
     * Change the settings of a lobby that is waiting for its game. Turning the passphrase on
     * gives the lobby one, or keeps the one it has, and turning it off removes it.
     */
    public async updateSettings(pin: string, settings: GameSettings): Promise<void> {
        await this.change(pin, (lobby) => {
            if (lobby.status !== "waiting") {
                throw new InvalidLobbyStateError("The settings can only change before the game starts");
            }

            if (lobby.players.length > settings.maxPlayers) {
                throw new InvalidLobbySettingsError("The lobby already has more players than that");
            }

            const { passphrase, ...rest } = settings;
            return {
                update: passphrase
                    ? { $set: { ...rest, passphrase: lobby.passphrase ?? this.newGamePassphrase() } }
                    : { $set: rest, $unset: { passphrase: 1 } },
                result: undefined,
            };
        });
    }

    /** Give a lobby a new passphrase, if it has one and is waiting for its game. */
    public async rotatePassphrase(pin: string): Promise<void> {
        await this.change(pin, (lobby) => {
            if (lobby.status !== "waiting" || !isDef(lobby.passphrase)) {
                throw new InvalidLobbyStateError("The lobby has no passphrase, or its game has started");
            }

            return { update: { $set: { passphrase: this.newGamePassphrase() } }, result: undefined };
        });
    }
}
