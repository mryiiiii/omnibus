-- CreateTable
CREATE TABLE "ShopSettings" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "shadowMode" BOOLEAN NOT NULL DEFAULT true,
    "defaultMarketCode" TEXT NOT NULL DEFAULT 'FR',
    "bootstrapCompletedAt" DATETIME,
    "retentionYears" INTEGER NOT NULL DEFAULT 3,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "MarketConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "marketCode" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EUR',
    "includeServices" BOOLEAN NOT NULL DEFAULT true,
    "allowProgressiveFreeze" BOOLEAN NOT NULL DEFAULT false,
    "maxContinuousWaveDays" INTEGER NOT NULL DEFAULT 35,
    "enableSoldesEligibilityCheck" BOOLEAN NOT NULL DEFAULT false,
    "fxMode" TEXT NOT NULL DEFAULT 'FIXED',
    "fxRoundingToleranceCents" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "PriceEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "variantId" TEXT NOT NULL,
    "marketCode" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "compareAtPriceCents" INTEGER,
    "currency" TEXT NOT NULL,
    "productStatus" TEXT NOT NULL,
    "publishedOnOnlineStore" BOOLEAN NOT NULL,
    "availableForSale" BOOLEAN NOT NULL,
    "countsTowardLegalWindow" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL,
    "observedAt" DATETIME NOT NULL,
    "prevHash" TEXT NOT NULL,
    "rowHash" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "DailyAnchor" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "anchorDate" TEXT NOT NULL,
    "merkleRoot" TEXT NOT NULL,
    "eventCount" INTEGER NOT NULL,
    "tsaTokenBase64" TEXT,
    "tsaUrl" TEXT,
    "anchoredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "VariantMarketState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "marketCode" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NORMAL',
    "severity" TEXT NOT NULL DEFAULT 'INFO',
    "reasonCodes" TEXT NOT NULL DEFAULT '[]',
    "legalReferencePriceCents" INTEGER,
    "maxLegalDiscountPct" INTEGER,
    "daysObserved" INTEGER NOT NULL DEFAULT 0,
    "stateHash" TEXT NOT NULL,
    "lastSyncedHash" TEXT,
    "lastSyncedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "ExemptionRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "scopeType" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "exemption" TEXT NOT NULL,
    "rrpDisplayConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AlertAcknowledgement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "marketCode" TEXT NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "acknowledgedBy" TEXT,
    "note" TEXT,
    "acknowledgedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AlignmentBatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" DATETIME,
    "rolledBackAt" DATETIME,
    "rollbackExpiresAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AlignmentBatchItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batchId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "previousPriceCents" INTEGER NOT NULL,
    "previousCompareAtPriceCents" INTEGER,
    "newCompareAtPriceCents" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    CONSTRAINT "AlignmentBatchItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "AlignmentBatch" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SyncHealth" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "lastWebhookAt" DATETIME,
    "lastCronAt" DATETIME,
    "lastMetafieldSyncAt" DATETIME,
    "lastError" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AuditExport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "rangeStart" DATETIME NOT NULL,
    "rangeEnd" DATETIME NOT NULL,
    "format" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "MarketConfig_shop_marketCode_key" ON "MarketConfig"("shop", "marketCode");

-- CreateIndex
CREATE INDEX "PriceEvent_shop_variantId_marketCode_channel_observedAt_idx" ON "PriceEvent"("shop", "variantId", "marketCode", "channel", "observedAt");

-- CreateIndex
CREATE INDEX "PriceEvent_shop_observedAt_idx" ON "PriceEvent"("shop", "observedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PriceEvent_shop_seq_key" ON "PriceEvent"("shop", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "DailyAnchor_shop_anchorDate_key" ON "DailyAnchor"("shop", "anchorDate");

-- CreateIndex
CREATE UNIQUE INDEX "VariantMarketState_shop_variantId_marketCode_channel_key" ON "VariantMarketState"("shop", "variantId", "marketCode", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "ExemptionRule_shop_scopeType_scopeId_key" ON "ExemptionRule"("shop", "scopeType", "scopeId");

-- CreateIndex
CREATE UNIQUE INDEX "AlertAcknowledgement_shop_variantId_marketCode_reasonCode_key" ON "AlertAcknowledgement"("shop", "variantId", "marketCode", "reasonCode");

-- CreateIndex
CREATE INDEX "AlignmentBatch_shop_createdAt_idx" ON "AlignmentBatch"("shop", "createdAt");

-- CreateIndex
CREATE INDEX "AlignmentBatchItem_batchId_idx" ON "AlignmentBatchItem"("batchId");

-- CreateIndex
CREATE INDEX "AuditExport_shop_createdAt_idx" ON "AuditExport"("shop", "createdAt");
