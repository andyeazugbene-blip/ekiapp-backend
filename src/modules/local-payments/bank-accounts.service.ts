import { sendEmail } from "../../lib/email";
import { emailTemplates } from "../../lib/email-templates";
import { logger } from "../../lib/logger";
import { nomba, type NombaBank } from "../../lib/nomba";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../shared/errors/app-error";
import { allowance } from "../../shared/utils/shared-count";
import { bankProviderFor } from "./local-provider";

const HOUR_MS = 60 * 60_000;
const CHECKS_PER_HOUR = 10;

export interface CheckedAccount { bankCode: string; bankName: string; accountNumber: string; accountName: string }

/** The seller's banks to choose from. Empty where the payment company needs a typed bank code. */
export async function listBanks(userId: string): Promise<NombaBank[]> {
  const vendor = await prisma.vendor.findUnique({ where: { userId }, select: { country: true } });
  if (!vendor) throw new AppError("Vendor profile required", 403);
  if (await bankProviderFor(vendor.country) !== "nomba") return [];
  return nomba.banks().catch((error) => unavailable("Bank list", error));
}

/** Asks the bank whose account this is, so the seller can check the name before saving it. */
export async function checkNigerianAccount(userId: string, input: { bankCode: string; accountNumber: string }): Promise<CheckedAccount> {
  if (!/^\d{10}$/.test(input.accountNumber)) throw new AppError("Enter the 10-digit account number", 400, undefined, "ACCOUNT_NUMBER");
  // Counted, so nobody can use Eki to look up who owns account after account.
  if (!(await allowance(`bank-check:${userId}`, CHECKS_PER_HOUR, HOUR_MS))) {
    throw new AppError("You've checked several accounts. Please try again in an hour.", 429);
  }
  const banks = await nomba.banks().catch((error) => unavailable("Bank list", error));
  const bank = banks.find((one) => one.code === input.bankCode);
  if (!bank) throw new AppError("Choose your bank from the list", 400, undefined, "BANK_CODE");
  const accountName = await nomba.accountName(input.accountNumber, input.bankCode).catch((error) => unavailable("Account check", error));
  if (!accountName) throw new AppError(`${bank.name} has no account with this number. Check the number and the bank.`, 400, undefined, "ACCOUNT_NOT_FOUND");
  return { bankCode: bank.code, bankName: bank.name, accountNumber: input.accountNumber, accountName };
}

async function tellOwner(userId: string, bankName: string, accountNumber: string): Promise<void> {
  try {
    const owner = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
    if (owner?.email) await sendEmail({ to: owner.email, ...emailTemplates.bankAccountChanged({ name: owner.name, bankName, last4: accountNumber.slice(-4) }) });
  } catch (error) {
    logger.error("Bank account email failed", { userId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Whether this seller can add a bank account the bank itself confirms. */
export async function canCheckAccounts(country: string | null | undefined): Promise<boolean> {
  try { return await bankProviderFor(country) === "nomba"; } catch { return false; }
}

function unavailable(what: string, error: unknown): never {
  logger.error(`${what} failed`, { error: error instanceof Error ? error.message : String(error) });
  throw new AppError("We couldn't reach the bank service. Please try again in a few minutes.", 503, undefined, "BANK_SERVICE_DOWN");
}

/** Saves the account under the name the bank gave, never a name the app sent. */
export async function saveNigerianAccount(userId: string, vendorId: string, input: { bankCode: string; accountNumber: string; accountName?: string }) {
  const checked = await checkNigerianAccount(userId, input);
  if (input.accountName !== undefined && input.accountName !== checked.accountName) {
    throw new AppError("The name on this account has changed. Check it again before saving.", 409, undefined, "ACCOUNT_NAME_CHANGED");
  }
  const { saved, changed } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Vendor" WHERE "id" = ${vendorId} FOR UPDATE`;
    const before = await tx.vendorBankAccount.findFirst({ where: { vendorId, isDefault: true }, select: { id: true } });
    await tx.vendorBankAccount.updateMany({ where: { vendorId, isDefault: true }, data: { isDefault: false } });
    const same = await tx.vendorBankAccount.findFirst({ where: { vendorId, bankCode: checked.bankCode, accountNumber: checked.accountNumber, provider: "nomba" } });
    const data = { bankName: checked.bankName, accountName: checked.accountName, isDefault: true, nameCheckedAt: new Date() };
    const saved = same
      ? await tx.vendorBankAccount.update({ where: { id: same.id }, data })
      : await tx.vendorBankAccount.create({ data: { ...data, vendorId, bankCode: checked.bankCode, accountNumber: checked.accountNumber, currency: "NGN", provider: "nomba" } });
    return { saved, changed: before?.id !== saved.id };
  });
  if (changed) await tellOwner(userId, saved.bankName, saved.accountNumber);
  return saved;
}
