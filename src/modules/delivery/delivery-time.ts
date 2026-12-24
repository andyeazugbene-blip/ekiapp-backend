type TimedZone = { estimatedDays: string | null; deliveryMethods: { minDays: number; maxDays: number }[] };

/**
 * How long a seller says delivery takes, as "3-5 days" across every place they
 * deliver to. Null when they haven't said, so a page never promises a time.
 */
export function deliveryTimeText(zones: TimedZone[]): string | null {
  const ranges = zones.flatMap((zone) => {
    const said = zone.estimatedDays?.match(/^(\d{1,3})\s*[-–]\s*(\d{1,3}) days?$/);
    return said ? [{ minDays: Number(said[1]), maxDays: Number(said[2]) }] : zone.deliveryMethods;
  });
  if (ranges.length === 0) return zones.find((zone) => zone.estimatedDays)?.estimatedDays ?? null;
  const from = Math.min(...ranges.map((range) => range.minDays));
  const to = Math.max(...ranges.map((range) => range.maxDays));
  return from === to ? `${to} ${to === 1 ? "day" : "days"}` : `${from}-${to} days`;
}
