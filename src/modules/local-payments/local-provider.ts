import { nomba } from "../../lib/nomba";
import { paystack } from "../../lib/paystack";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";

/** Companies that take payments inside one African country, as opposed to Stripe. */
export type LocalProvider = "paystack" | "nomba";

export const PROVIDER_NAME: Record<LocalProvider, string> = { paystack: "Paystack", nomba: "Nomba" };

export function asLocalProvider(value: string | null | undefined): LocalProvider {
  return value === "nomba" ? "nomba" : "paystack";
}

export function isProviderReady(provider: LocalProvider): boolean {
  return provider === "nomba" ? nomba.isConfigured() : paystack.isConfigured();
}

export function localMarket(country: string | null | undefined): { countryCode: "NG" | "GH"; currency: "NGN" | "GHS" } | null {
  const name = country?.trim().toLowerCase();
  if (name === "nigeria" || name === "ng") return { countryCode: "NG", currency: "NGN" };
  if (name === "ghana" || name === "gh") return { countryCode: "GH", currency: "GHS" };
  return null;
}

/** Who holds sellers' bank details in this country: the company that is switched on, or else the one with keys. */
export async function bankProviderFor(country: string | null | undefined): Promise<LocalProvider> {
  const market = localMarket(country);
  const on = market && await prisma.escrowProviderConfig.findFirst({
    where: { ...market, provider: { in: ["nomba", "paystack"] }, enabled: true }, orderBy: { provider: "asc" }, select: { provider: true },
  });
  const provider = on ? asLocalProvider(on.provider) : market?.countryCode === "NG" && !paystack.isConfigured() && nomba.isConfigured() ? "nomba" : "paystack";
  if (!isProviderReady(provider)) throw new AppError(`${PROVIDER_NAME[provider]} is not configured`, 503);
  return provider;
}
