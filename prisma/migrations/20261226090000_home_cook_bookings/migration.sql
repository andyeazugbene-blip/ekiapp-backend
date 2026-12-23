-- Home Cook stages 5 and 6: party orders, private chefs and dining experiences. Only adds.
-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('REQUESTED', 'QUOTED', 'BOOKED', 'COMPLETED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'CLOSED');

-- CreateEnum
CREATE TYPE "QuoteStatus" AS ENUM ('SENT', 'REPLACED', 'ACCEPTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "SessionStatus" AS ENUM ('DRAFT', 'OPEN', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "OfferType" ADD VALUE 'SERVICE';
ALTER TYPE "OfferType" ADD VALUE 'EXPERIENCE';

-- AlterEnum
ALTER TYPE "OrderFulfilment" ADD VALUE 'AT_EVENT';

-- AlterTable
ALTER TABLE "CookingDay" ADD COLUMN     "decidedAt" TIMESTAMP(3),
ADD COLUMN     "goAhead" BOOLEAN,
ADD COLUMN     "minPortions" INTEGER;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "bookingId" TEXT,
ADD COLUMN     "bookingPart" TEXT,
ADD COLUMN     "sessionId" TEXT;

-- CreateTable
CREATE TABLE "ServiceBooking" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "kind" "HomeCookMethod" NOT NULL,
    "packageId" TEXT,
    "buyerId" TEXT NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'REQUESTED',
    "occasion" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "fromTime" TEXT NOT NULL,
    "guests" INTEGER NOT NULL,
    "area" TEXT NOT NULL,
    "handover" "OrderFulfilment" NOT NULL,
    "budgetInCents" INTEGER,
    "dietary" TEXT,
    "details" TEXT,
    "replyBy" TIMESTAMP(3) NOT NULL,
    "address" TEXT,
    "phone" TEXT,
    "cancelledBy" TEXT,
    "cancelReason" TEXT,
    "refundPercent" INTEGER,
    "completedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceBooking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingQuote" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "QuoteStatus" NOT NULL DEFAULT 'SENT',
    "lines" JSONB NOT NULL,
    "totalInCents" INTEGER NOT NULL,
    "depositInCents" INTEGER NOT NULL DEFAULT 0,
    "balanceDueOn" DATE,
    "currency" TEXT NOT NULL,
    "terms" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "guests" INTEGER NOT NULL,
    "handover" "OrderFulfilment" NOT NULL,
    "portions" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingQuote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingMessage" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChefProfile" (
    "vendorId" TEXT NOT NULL,
    "headline" TEXT NOT NULL,
    "bio" TEXT,
    "experience" TEXT,
    "languages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "photos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "serviceArea" TEXT NOT NULL,
    "travelFeeInCents" INTEGER NOT NULL DEFAULT 0,
    "leadDays" INTEGER NOT NULL DEFAULT 3,
    "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "maxPartiesPerDay" INTEGER NOT NULL DEFAULT 1,
    "bufferBeforeMinutes" INTEGER NOT NULL DEFAULT 120,
    "bufferAfterMinutes" INTEGER NOT NULL DEFAULT 60,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChefProfile_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "ChefPackage" (
    "productId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "MealStatus" NOT NULL DEFAULT 'DRAFT',
    "menu" TEXT NOT NULL,
    "perPerson" BOOLEAN NOT NULL DEFAULT true,
    "minGuests" INTEGER NOT NULL DEFAULT 2,
    "maxGuests" INTEGER NOT NULL DEFAULT 12,
    "durationMinutes" INTEGER NOT NULL DEFAULT 180,
    "includes" TEXT,
    "ingredientsIncluded" BOOLEAN NOT NULL DEFAULT true,
    "dietary" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allergens" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mayContain" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allergensCheckedAt" TIMESTAMP(3),
    "terms" TEXT NOT NULL DEFAULT 'STANDARD',
    "instantBook" BOOLEAN NOT NULL DEFAULT false,
    "depositPercent" INTEGER NOT NULL DEFAULT 30,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChefPackage_pkey" PRIMARY KEY ("productId")
);

-- CreateTable
CREATE TABLE "DiningVenue" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "capacity" INTEGER NOT NULL,
    "accessNotes" TEXT,
    "evidenceKey" TEXT,
    "status" "HomeCookCheckStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "sellerNote" TEXT,
    "submittedAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),
    "reviewedById" TEXT,
    "expiresOn" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiningVenue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Experience" (
    "productId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "MealStatus" NOT NULL DEFAULT 'DRAFT',
    "kind" TEXT NOT NULL,
    "menu" TEXT NOT NULL,
    "durationMinutes" INTEGER NOT NULL DEFAULT 180,
    "language" TEXT NOT NULL DEFAULT 'English',
    "ageRule" TEXT,
    "accessibility" TEXT,
    "arrivalNote" TEXT,
    "dietary" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allergens" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mayContain" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allergensCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Experience_pkey" PRIMARY KEY ("productId")
);

-- CreateTable
CREATE TABLE "ExperienceSession" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "fromTime" TEXT NOT NULL,
    "toTime" TEXT NOT NULL,
    "capacity" INTEGER NOT NULL,
    "minGuests" INTEGER NOT NULL DEFAULT 1,
    "priceInCents" INTEGER NOT NULL,
    "maxPerOrder" INTEGER NOT NULL DEFAULT 6,
    "bookBy" TIMESTAMP(3) NOT NULL,
    "terms" TEXT NOT NULL DEFAULT 'STANDARD',
    "inviteOnly" BOOLEAN NOT NULL DEFAULT false,
    "status" "SessionStatus" NOT NULL DEFAULT 'DRAFT',
    "movedFrom" DATE,
    "goAheadAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExperienceSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Ticket" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "guestName" TEXT,
    "dietary" TEXT,
    "checkedInAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Ticket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ServiceBooking_reference_key" ON "ServiceBooking"("reference");

-- CreateIndex
CREATE INDEX "ServiceBooking_vendorId_status_date_idx" ON "ServiceBooking"("vendorId", "status", "date");

-- CreateIndex
CREATE INDEX "ServiceBooking_buyerId_createdAt_idx" ON "ServiceBooking"("buyerId", "createdAt");

-- CreateIndex
CREATE INDEX "ServiceBooking_status_replyBy_idx" ON "ServiceBooking"("status", "replyBy");

-- CreateIndex
CREATE UNIQUE INDEX "BookingQuote_bookingId_version_key" ON "BookingQuote"("bookingId", "version");

-- CreateIndex
CREATE INDEX "BookingMessage_bookingId_createdAt_idx" ON "BookingMessage"("bookingId", "createdAt");

-- CreateIndex
CREATE INDEX "ChefPackage_vendorId_status_idx" ON "ChefPackage"("vendorId", "status");

-- CreateIndex
CREATE INDEX "DiningVenue_vendorId_idx" ON "DiningVenue"("vendorId");

-- CreateIndex
CREATE INDEX "DiningVenue_status_submittedAt_idx" ON "DiningVenue"("status", "submittedAt");

-- CreateIndex
CREATE INDEX "Experience_vendorId_status_idx" ON "Experience"("vendorId", "status");

-- CreateIndex
CREATE INDEX "ExperienceSession_vendorId_date_idx" ON "ExperienceSession"("vendorId", "date");

-- CreateIndex
CREATE INDEX "ExperienceSession_status_bookBy_idx" ON "ExperienceSession"("status", "bookBy");

-- CreateIndex
CREATE INDEX "Ticket_orderId_idx" ON "Ticket"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "Ticket_sessionId_code_key" ON "Ticket"("sessionId", "code");

-- CreateIndex
CREATE INDEX "Order_bookingId_idx" ON "Order"("bookingId");

-- CreateIndex
CREATE INDEX "Order_sessionId_idx" ON "Order"("sessionId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "ServiceBooking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ExperienceSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceBooking" ADD CONSTRAINT "ServiceBooking_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceBooking" ADD CONSTRAINT "ServiceBooking_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingQuote" ADD CONSTRAINT "BookingQuote_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "ServiceBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingMessage" ADD CONSTRAINT "BookingMessage_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "ServiceBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChefProfile" ADD CONSTRAINT "ChefProfile_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChefPackage" ADD CONSTRAINT "ChefPackage_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DiningVenue" ADD CONSTRAINT "DiningVenue_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Experience" ADD CONSTRAINT "Experience_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExperienceSession" ADD CONSTRAINT "ExperienceSession_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Experience"("productId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExperienceSession" ADD CONSTRAINT "ExperienceSession_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "DiningVenue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExperienceSession" ADD CONSTRAINT "ExperienceSession_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ExperienceSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

