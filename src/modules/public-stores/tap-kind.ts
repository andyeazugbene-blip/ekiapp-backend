/** A card tapped on the cook's phone at a stall. Its order waits for Stripe like any other. */
export const TAP_KIND = "stall_tap";
export const isTap = (metadata: unknown): boolean => (metadata as { kind?: unknown } | null)?.kind === TAP_KIND;

/** People who tap a card and walk away share one stand-in buyer per kitchen. Nobody can sign in as it, and email never sends to .invalid. */
export const WALK_IN_DOMAIN = "@stall.eki.invalid";
