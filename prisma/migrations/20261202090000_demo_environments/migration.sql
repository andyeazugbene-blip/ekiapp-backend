CREATE TABLE "DemoEnvironment" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "seed" INTEGER NOT NULL,
    "historyDays" INTEGER NOT NULL DEFAULT 90,
    "catalogue" JSONB NOT NULL,
    "includeStatusGallery" BOOLEAN NOT NULL DEFAULT false,
    "lastAction" TEXT,
    "lastActionAt" TIMESTAMP(3),
    "lastResult" JSONB,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DemoEnvironment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DemoRecord" (
    "id" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DemoRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DemoEnvironment_ownerUserId_key" ON "DemoEnvironment"("ownerUserId");
CREATE UNIQUE INDEX "DemoRecord_environmentId_key_key" ON "DemoRecord"("environmentId", "key");
CREATE INDEX "DemoRecord_environmentId_model_idx" ON "DemoRecord"("environmentId", "model");

ALTER TABLE "DemoRecord" ADD CONSTRAINT "DemoRecord_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "DemoEnvironment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
