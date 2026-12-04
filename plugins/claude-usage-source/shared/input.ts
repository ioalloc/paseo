import { z } from "zod";

export const routeSchema = z.discriminatedUnion("store", [
  z.object({ store: z.enum(["claude", "pi"]), path: z.string().min(1) }).strict(),
  z
    .object({
      store: z.literal("omp"),
      path: z.string().min(1),
      credentialId: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      store: z.literal("keychain"),
      service: z.string().optional(),
      account: z.string().optional(),
    })
    .strict(),
]);
export const inputSchema = z
  .object({
    route: routeSchema,
    accountKey: z.string().min(1).optional(),
    // The Claude Code config directory of a Claude Code login, whose settings.json may set
    // the proxy its requests use. Kept out of `route` so a login keeps its identity.
    configDir: z.string().min(1).optional(),
  })
  .strict();
export type UsageInput = z.infer<typeof inputSchema>;
