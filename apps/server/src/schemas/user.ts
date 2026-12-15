import { UserNameSchema } from "@durachok/transport";
import { z } from "zod";

import { DocumentIdSchema } from "../lib/database";

/** A raw DB user object */
export const DBUserSchema = z
    .object({
        /** Associated user id, only exists after user is created. */
        _id: DocumentIdSchema,
        /** User name. */
        name: UserNameSchema,
        /** User email. */
        email: z.string().email(),
        /** Optionally encoded base64 user profile image. */
        image: z.boolean(),
    })
    .transform((data) => {
        return {
            id: data._id.toString(),
            name: data.name,
            email: data.email,
            image: data.image,
        };
    });

export type DBUser = z.infer<typeof DBUserSchema>;
