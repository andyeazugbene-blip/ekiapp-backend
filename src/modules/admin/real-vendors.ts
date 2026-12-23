import { prisma } from "../../lib/prisma";
import { includeTestRecords } from "../../shared/utils/test-records";

/** For tables that hold a `vendorId` but have no `vendor` relation, so `notTestOf("vendor")` can't be used. */
export async function ofRealVendors(): Promise<{ vendorId?: { notIn: string[] } }> {
  if (includeTestRecords()) return {};
  const demo = await prisma.vendor.findMany({ where: { isTest: true }, select: { id: true } });
  return demo.length > 0 ? { vendorId: { notIn: demo.map((vendor) => vendor.id) } } : {};
}
