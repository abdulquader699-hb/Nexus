import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
  account,
  createWorkspaceWithDefaults,
  session,
  user,
  verification,
  type NexusDatabase,
} from "@nexus/db";
import { resolveAllowedWebOrigins, type ApiEnv } from "./env.js";

export function createAuth(db: NexusDatabase, env: ApiEnv) {
  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user,
        session,
        account,
        verification,
      },
    }),
    basePath: "/api/v1/auth",
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: resolveAllowedWebOrigins(env),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24,
      cookieCache: {
        enabled: false,
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (createdUser) => {
            await createWorkspaceWithDefaults(db, {
              name: `${createdUser.name}'s Workspace`,
              ownerUserId: createdUser.id,
            });
          },
        },
      },
    },
  });
}

export type NexusAuth = ReturnType<typeof createAuth>;
