import { Game } from "@durachok/engine";
import { Action, PlayerMove, StateUpdateMessage } from "@durachok/transport";
import { Lobby } from "@durachok/transport";
import { TRPCError } from "@trpc/server";
import { Logger } from "pino";

import { MAX_ATTEMPTS, atVersion } from "../lib/database";
import Games, { GameDocument } from "../models/game.model";
import { DBGameSchema } from "../schemas/game";
import { CommonService, ConflictError, InvalidMoveError, PlayerNotInLobbyError } from "./common";

/** The result of a move: the game after it, the actions that it caused, and the game's version after it. */
export interface MoveResult {
    game: Game;
    actions: Action[];
    version: number;
}

/** A new game, and its version. */
export interface CreatedGame {
    game: Game;
    version: number;
}

/** Service to orchestrate and manage a game.  */
export class GameService {
    public constructor(
        private readonly lobby: Lobby,
        private readonly logger: Logger,
        private readonly commonService: CommonService,
    ) {}

    /** Get an enriched Lobby object. */
    private async enrich(game: GameDocument): Promise<Game> {
        const result = await DBGameSchema.safeParseAsync(game.toObject());
        if (!result.success) {
            // @@Todo: add logging about why...
            this.logger.error("Failed to parse game:\n" + result.error);
            throw new Error("Could not parse game");
        }

        const history = result.data.history ?? {
            nodes: [],
            state: result.data.state,
        };

        const state = {
            ...result.data.state,
            tableTop: Object.fromEntries(result.data.state.tableTop.entries()),
            players: Object.fromEntries(result.data.state.players.entries()),
        };

        return Game.fromState(state, history, this.lobby);
    }

    /** Get a game state for a specific player, with the version of the game that it shows. */
    public async getGameStateFor(player: string): Promise<StateUpdateMessage> {
        const raw = await this.commonService.getGameDbObject(this.lobby.pin);
        const game = await this.enrich(raw);
        return { update: game.getStateForPlayer(player), version: raw.version };
    }

    /**
     * Create the game for the lobby, with the given players and the lobby's settings,
     * replacing any game that it played before.
     */
    public async create(players: string[]): Promise<CreatedGame> {
        const [first, ...rest] = players;
        if (!first) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "A game needs players" });
        }

        const lobby = await this.commonService.getLobbyDbObject(this.lobby.pin);
        const game = new Game([first, ...rest], null, this.lobby);

        // The version counts on from the last game, so that a player who saw it can
        // tell that the new game's updates are newer.
        const saved = await Games.findByIdAndUpdate(
            lobby.id,
            { $set: game.serialize(), $inc: { version: 1 } },
            { upsert: true, returnDocument: "after" },
        );
        return { game, version: saved.version };
    }

    /**
     * Make a move for a player, and save the game. The move is made on the game as it
     * is, and only saved if nothing else changed the game since it was read, and
     * otherwise made again on the game as it is then, @see atVersion. So moves from
     * several players apply one at a time.
     *
     * @param name The player to make the move for.
     * @param move The move to make.
     *
     * @returns The updated game, the actions that the move caused, and the game's version.
     * */
    public async makeMove(name: string, move: PlayerMove): Promise<MoveResult> {
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            const raw = await this.commonService.getGameDbObject(this.lobby.pin);
            const game = await this.enrich(raw);
            const before = game.history.serialize().nodes.length;

            this.apply(game, name, move);

            const { matchedCount } = await Games.updateOne(
                { _id: raw._id, ...atVersion(raw.version) },
                { $set: game.serialize(), $inc: { version: 1 } },
            );
            if (matchedCount > 0) {
                return { game, actions: game.history.serialize().nodes.slice(before), version: raw.version + 1 };
            }
        }

        this.logger.warn({ pin: this.lobby.pin, name }, "gave up on a move in a game that kept changing");
        throw new ConflictError();
    }

    /** Make a move for a player on a game, which throws if they can't make it. */
    private apply(game: Game, name: string, move: PlayerMove): void {
        if (game.isFinished()) {
            throw new InvalidMoveError("The game has finished");
        }

        if (!game.players.has(name)) {
            throw new PlayerNotInLobbyError();
        }

        const player = game.getPlayer(name);

        switch (player.action) {
            case "attack": {
                switch (move.type) {
                    case "place":
                        game.addCardToTableTop(name, move.card);
                        break;
                    case "forfeit":
                        game.finalisePlayerTurn(name);
                        break;
                    case "cover":
                        throw new InvalidMoveError("Can't cover a card when attacking");
                }
                break;
            }
            case "defend": {
                switch (move.type) {
                    case "forfeit":
                        game.finalisePlayerTurn(name);
                        break;
                    case "place":
                        game.addCardToTableTop(name, move.card);
                        break;
                    case "cover":
                        game.coverCardOnTableTop(move.card, move.position);
                        break;
                }
                break;
            }
            case "none":
                throw new InvalidMoveError("Can't make a move yet");
        }
    }
}
