import mongoose from "mongoose";

import { MONGO_URI } from "../config";
import { expr } from "../utils";
import logger from "./logger";

export const connectDB = async () => {
    logger.info("Attempting connection with MongoDB service");
    mongoose.set("strictQuery", true);

    try {
        const { connection } = await mongoose.connect(MONGO_URI);

        logger.info(`Established connection with ${connection.name} MongoDB`);
    } catch (error: unknown) {
        const message = expr(() => {
            if (error instanceof Error) {
                return error.message;
            }

            return String(error);
        });
        logger.error(`Failed to connect to MongoDB: ${message}`);
        process.exit(1);
    }
};

/*
 * Lobbies and games change by optimistic concurrency: a change reads the document, decides
 * what to do from it, and saves only if the document still has the version that it read,
 * adding one to the version. If another change got there first, it reads the document
 * again and decides again. So no change acts on a document that is out of date, whichever
 * server or request makes it.
 */

/** How many times to try a change that other changes keep getting to first. */
export const MAX_ATTEMPTS = 10;

/**
 * A filter for a document that is still at the version that was read. A document saved
 * before documents had versions reads as version 0.
 */
export function atVersion(version: number) {
    return { version: version === 0 ? { $in: [0, null] } : version };
}
