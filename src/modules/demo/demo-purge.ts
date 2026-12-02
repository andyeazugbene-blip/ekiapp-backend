import { Prisma } from "@prisma/client";

import { AppError } from "../../shared/errors/app-error";

/**
 * Removes everything that hangs off a set of demo accounts, by following the
 * schema's own relations. Nothing is listed by hand, so a model added later is
 * covered without changing this file.
 *
 * Only rows that point at the demo accounts are ever reached. The accounts
 * themselves, their stores and their settings stay, so the demo login keeps
 * working. A caller must check every root is a demo record first.
 */

/** Rows that make up the account, kept so the login, store and settings survive a reset. */
const KEEP = new Set([
  "User", "Vendor", "SupplierAccount", "SupplierProfile", "OrganiserProfile", "OAuthIdentity", "PushToken",
  "NotificationPreference", "AdminRoleAssignment", "AdminTwoFactor", "VendorSubscription", "VendorMarketAssignment",
  "PayoutMethod", "VendorBankAccount", "DeliveryZone", "DeliveryMethod", "VendorAutomationSetting", "BusinessMember",
  "CapabilityGrant", "PhoneVerification", "DemoEnvironment", "DemoRecord",
]);

/** Records about demo accounts that staff made. Never deleted: a link to a removed row is cleared instead. */
const PRESERVE = new Set(["AuditLog", "AdminNote", "AdminApproval", "ContentDecision", "CommunityBuyDataAccessLog"]);

/** Models whose own children are cleared while the row itself stays. */
export const DEMO_ROOT_MODELS = ["User", "Vendor", "SupplierAccount", "SupplierProfile", "OrganiserProfile"] as const;
export type DemoRootModel = (typeof DEMO_ROOT_MODELS)[number];

interface Relation { child: string; fromField: string; toField: string; optional: boolean }

type Delegate = {
  findMany(args: unknown): Promise<Array<Record<string, unknown>>>;
  deleteMany(args: unknown): Promise<{ count: number }>;
  updateMany(args: unknown): Promise<{ count: number }>;
  count(args: unknown): Promise<number>;
};

let cache: { relations: Map<string, Relation[]>; idField: Map<string, string | null> } | null = null;

function schemaMap() {
  if (cache) return cache;
  const relations = new Map<string, Relation[]>();
  const idField = new Map<string, string | null>();
  for (const model of Prisma.dmmf.datamodel.models) {
    idField.set(model.name, model.fields.find((field) => field.isId)?.name ?? null);
    for (const field of model.fields) {
      if (field.kind !== "object" || !field.relationFromFields?.length) continue;
      if (field.relationFromFields.length !== 1) continue;
      const fromField = field.relationFromFields[0];
      const scalar = model.fields.find((candidate) => candidate.name === fromField);
      const list = relations.get(field.type) ?? [];
      list.push({ child: model.name, fromField, toField: field.relationToFields?.[0] ?? "id", optional: !scalar?.isRequired });
      relations.set(field.type, list);
    }
  }
  cache = { relations, idField };
  return cache;
}

const delegateOf = (client: Prisma.TransactionClient, model: string) =>
  (client as unknown as Record<string, Delegate>)[model.charAt(0).toLowerCase() + model.slice(1)];

function selectFor(model: string): Record<string, true> {
  const { relations, idField } = schemaMap();
  const select: Record<string, true> = {};
  const id = idField.get(model);
  if (id) select[id] = true;
  for (const relation of relations.get(model) ?? []) select[relation.toField] = true;
  return select;
}

export interface PurgeResult { deleted: Record<string, number>; unlinked: Record<string, number> }

export async function purgeDemoActivity(client: Prisma.TransactionClient, roots: Partial<Record<DemoRootModel, string[]>>): Promise<PurgeResult> {
  const { relations, idField } = schemaMap();
  const result: PurgeResult = { deleted: {}, unlinked: {} };
  const visited = new Set<string>();

  async function clearChildren(parent: string, rows: Array<Record<string, unknown>>): Promise<void> {
    for (const relation of relations.get(parent) ?? []) {
      const values = [...new Set(rows.map((row) => row[relation.toField]).filter((value): value is string => typeof value === "string"))];
      if (values.length === 0) continue;
      const where = { [relation.fromField]: { in: values } };
      const delegate = delegateOf(client, relation.child);

      if (PRESERVE.has(relation.child)) {
        if (!relation.optional) {
          const blocking = await delegate.count({ where });
          if (blocking > 0) {
            throw new AppError(`Can't reset this demo: ${blocking} ${relation.child} record(s) must be kept and point at it.`, 409, undefined, "DEMO_RESET_BLOCKED");
          }
          continue;
        }
        const { count } = await delegate.updateMany({ where, data: { [relation.fromField]: null } });
        if (count) result.unlinked[relation.child] = (result.unlinked[relation.child] ?? 0) + count;
        continue;
      }
      if (KEEP.has(relation.child)) continue;

      const id = idField.get(relation.child);
      if (!id) {
        const { count } = await delegate.deleteMany({ where });
        if (count) result.deleted[relation.child] = (result.deleted[relation.child] ?? 0) + count;
        continue;
      }
      const found = await delegate.findMany({ where, select: selectFor(relation.child) });
      const fresh = found.filter((row) => !visited.has(`${relation.child}:${row[id]}`));
      if (fresh.length === 0) continue;
      fresh.forEach((row) => visited.add(`${relation.child}:${row[id]}`));
      await clearChildren(relation.child, fresh);
      const { count } = await delegate.deleteMany({ where: { [id]: { in: fresh.map((row) => row[id]) } } });
      if (count) result.deleted[relation.child] = (result.deleted[relation.child] ?? 0) + count;
    }
  }

  for (const model of DEMO_ROOT_MODELS) {
    const ids = roots[model] ?? [];
    if (ids.length === 0) continue;
    const rows = await delegateOf(client, model).findMany({ where: { id: { in: ids } }, select: selectFor(model) });
    await clearChildren(model, rows);
  }
  return result;
}
