type RequestContext = { get?: () => { waitUntil?: (work: Promise<unknown>) => void } | undefined };

/**
 * Vercel's hook for finishing work after the response has gone. Null when running
 * on Vercel without it, where a paused server could stop the work half way.
 */
export function keepAlive(): ((work: Promise<unknown>) => void) | null {
  const context = (globalThis as Record<symbol, RequestContext | undefined>)[Symbol.for("@vercel/request-context")]?.get?.();
  if (context?.waitUntil) return (work) => context.waitUntil!(work);
  return process.env.VERCEL ? null : () => undefined;
}
