import { parseProviderOptions } from "@ai-sdk/provider-utils";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";
import { z } from "zod/v4";

/**
 * What a call can pass under `providerOptions.leap`: more of the model's
 * input than the AI SDK's options cover (any field its schema lists, such
 * as `resolution` or `settings`), a webhook for when the run ends, and an
 * idempotency key so a retry never starts a second run.
 */
export const leapOptionsSchema = z.object({
  input: z.record(z.string(), z.json()).optional(),
  webhook: z.url().optional(),
  idempotencyKey: z.string().min(1).max(255).optional(),
});

export type LeapProviderOptions = z.infer<typeof leapOptionsSchema>;

export function leapOptionsOf(
  providerOptions: SharedV4ProviderOptions | undefined,
): Promise<LeapProviderOptions | undefined> {
  return parseProviderOptions({
    provider: "leap",
    providerOptions,
    schema: leapOptionsSchema,
  });
}

/** The headers a run starts with: the call's own, and a key that makes a retry safe. */
export function startHeaders(
  headers: Record<string, string | undefined> | undefined,
  leap: LeapProviderOptions | undefined,
) {
  const given = Object.entries(headers ?? {}).some(
    ([name, value]) => name.toLowerCase() === "idempotency-key" && value,
  );

  return {
    ...headers,
    ...(!given && {
      "idempotency-key": leap?.idempotencyKey ?? crypto.randomUUID(),
    }),
  };
}
