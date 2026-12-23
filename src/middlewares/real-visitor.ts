import { BlockList, isIP } from "node:net";

import type { NextFunction, Request, Response } from "express";

/** Cloudflare's own addresses, from https://api.cloudflare.com/client/v4/ips (list 38f79d05). They change very rarely. */
const RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

const cloudflare = new BlockList();
for (const range of RANGES) {
  const [network, bits] = range.split("/");
  cloudflare.addSubnet(network, Number(bits), network.includes(":") ? "ipv6" : "ipv4");
}

export function isCloudflare(address: string): boolean {
  const plain = address.replace(/^::ffff:/i, "");
  const version = isIP(plain);
  return version !== 0 && cloudflare.check(plain, version === 6 ? "ipv6" : "ipv4");
}

/**
 * When the site sits behind Cloudflare, every request arrives from one of Cloudflare's addresses. Without this,
 * all buyers would share a few addresses, and one person's wrong passwords would lock everyone out of signing in.
 * The visitor's address is believed only when Cloudflare itself is calling: anyone else can write that header.
 */
export function realVisitor(request: Request, _response: Response, next: NextFunction): void {
  const visitor = request.get("cf-connecting-ip")?.trim();
  if (visitor && isIP(visitor) && isCloudflare(request.ip ?? "")) {
    Object.defineProperty(request, "ip", { value: visitor, configurable: true, enumerable: true });
  }
  next();
}
