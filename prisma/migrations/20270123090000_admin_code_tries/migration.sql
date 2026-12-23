-- Limits how many wrong 2-step codes can be tried on an admin account. Only adds columns.
ALTER TABLE "AdminTwoFactor" ADD COLUMN "codeTries" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "codeTriesUntil" TIMESTAMP(3);
