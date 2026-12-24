-- Counts of recent tries, shared by every copy of the server. Only adds a table.
-- "key" is a hash, so no email or network address is stored here.
CREATE TABLE "RequestCount" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "resetAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RequestCount_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "RequestCount_resetAt_idx" ON "RequestCount"("resetAt");
