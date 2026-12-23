import crypto from "crypto";
import { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";

import { prisma } from "../../lib/prisma";

const BCRYPT_ROUNDS = 12;

/**
 * An account nobody can sign in to until its owner resets the password from
 * their email. Returns null when another request took the email first.
 */
export async function createGuestAccount(input: { email: string; name?: string; phone?: string; country?: string; emailProven?: boolean }): Promise<{ id: string; email: string } | null> {
  const password = await bcrypt.hash(crypto.randomBytes(24).toString("hex"), BCRYPT_ROUNDS);
  const phoneTaken = input.phone
    ? await prisma.user.findFirst({ where: { phone: input.phone }, select: { id: true } })
    : null;
  const create = (phone: string | null) => prisma.user.create({
    data: {
      email: input.email,
      name: input.name || input.email.split("@")[0] || "Guest buyer",
      password,
      phone,
      country: input.country || null,
      role: "BUYER",
      ...(input.emailProven ? { emailVerifiedAt: new Date() } : {}),
    },
    select: { id: true, email: true },
  });
  try {
    return await create(phoneTaken ? null : input.phone || null);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    const emailTaken = await prisma.user.count({ where: { email: input.email } });
    // Otherwise the phone was taken in the same moment, and an account works without one.
    return emailTaken > 0 ? null : create(null);
  }
}

/** The account for an email the visitor has just proved is theirs. */
export async function ensureEmailAccount(email: string): Promise<{ id: string; email: string }> {
  const query = { where: { email }, select: { id: true, email: true } };
  return (await prisma.user.findUnique(query))
    ?? (await createGuestAccount({ email, emailProven: true }))
    ?? prisma.user.findUniqueOrThrow(query);
}
