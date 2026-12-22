import { prisma } from "../../lib/prisma";
import { sizeText } from "./kit-stock";

export interface KitContents {
  serves: number;
  parts: { title: string; quantity: number; size: string | null; about: string | null }[];
}

/** What a buyer reads before they buy a kit: how many it serves, and each part with its own food information. */
export async function kitContents(kitId: string): Promise<KitContents | null> {
  const kit = await prisma.kit.findUnique({
    where: { productId: kitId },
    include: { parts: { include: { product: { select: { title: true, description: true, weightGrams: true, weightUnit: true } } } } },
  });
  if (!kit) return null;
  return {
    serves: kit.serves,
    parts: kit.parts.map((part) => ({ title: part.product.title, quantity: part.quantity, size: sizeText(part.product), about: part.product.description }))
      .sort((a, b) => a.title.localeCompare(b.title)),
  };
}

export const partLine = (part: { title: string; quantity: number; size: string | null }): string => `${part.quantity} × ${part.title}${part.size ? ` (${part.size})` : ""}`;

export async function describeKit(kitId: string, own: string | null): Promise<string | null> {
  const contents = await kitContents(kitId);
  if (!contents) return own;
  return [own, `Serves ${contents.serves}. In this kit:`, ...contents.parts.map((part) => `• ${partLine(part)}${part.about ? `\n  ${part.about}` : ""}`)].filter(Boolean).join("\n");
}
