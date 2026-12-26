-- Free months and discounts an admin gives one seller, and the private link to the sellers' plans page.
-- Only adds tables and one empty column; nothing existing changes meaning.

-- The payment page a seller opened last. Opening another one closes it, so nobody pays twice.
ALTER TABLE "VendorSubscription" ADD COLUMN "openCheckoutId" TEXT;

CREATE TABLE "MembershipOffer" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "value" INTEGER NOT NULL,
    "months" INTEGER,
    "currency" TEXT,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "openKey" TEXT,
    "requestKey" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "claimBy" TIMESTAMP(3),
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "stripeCouponId" TEXT,
    "stripeSubscriptionId" TEXT,
    "stoppedAt" TIMESTAMP(3),
    "stoppedById" TEXT,
    "stopReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MembershipOffer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MembershipOffer_openKey_key" ON "MembershipOffer"("openKey");
CREATE UNIQUE INDEX "MembershipOffer_requestKey_key" ON "MembershipOffer"("requestKey");
CREATE INDEX "MembershipOffer_vendorId_createdAt_idx" ON "MembershipOffer"("vendorId", "createdAt");
CREATE INDEX "MembershipOffer_status_idx" ON "MembershipOffer"("status");
CREATE INDEX "MembershipOffer_stripeSubscriptionId_idx" ON "MembershipOffer"("stripeSubscriptionId");
ALTER TABLE "MembershipOffer" ADD CONSTRAINT "MembershipOffer_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PlansPageLink" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "sessionHash" TEXT,
    "sessionExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlansPageLink_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlansPageLink_tokenHash_key" ON "PlansPageLink"("tokenHash");
CREATE UNIQUE INDEX "PlansPageLink_sessionHash_key" ON "PlansPageLink"("sessionHash");
CREATE INDEX "PlansPageLink_vendorId_createdAt_idx" ON "PlansPageLink"("vendorId", "createdAt");
ALTER TABLE "PlansPageLink" ADD CONSTRAINT "PlansPageLink_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
