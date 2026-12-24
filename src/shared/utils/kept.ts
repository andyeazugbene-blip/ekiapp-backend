/**
 * Remembers what `load` returned for a short while, on this server only, so
 * many people opening the same list at once ask the database one time.
 * Only for results that are the same for everyone holding the same key and may
 * be a few seconds old. Never for money, stock at checkout or permissions.
 */
export function kept<T>(seconds: number, load: (key: string) => Promise<T>, maxKeys = 20): (key?: string) => Promise<T> {
  const entries = new Map<string, { until: number; value: Promise<T> }>();
  return (key = "") => {
    const found = entries.get(key);
    if (found && found.until > Date.now()) return found.value;
    const value = load(key);
    entries.delete(key);
    entries.set(key, { until: Date.now() + seconds * 1000, value });
    if (entries.size > maxKeys) entries.delete(entries.keys().next().value as string);
    // A failed answer is not kept, so the next person tries again.
    value.catch(() => { if (entries.get(key)?.value === value) entries.delete(key); });
    return value;
  };
}

/** Tests change data and look again straight away, so nothing is kept there. */
export const keepSeconds = (seconds: number): number => (process.env.NODE_ENV === "test" ? 0 : seconds);
