-- AlterTable
ALTER TABLE "DailyAnchor" ADD COLUMN "maxSeq" INTEGER;

-- CreateTable
CREATE TABLE "VariantMeta" (
    "shop" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "productId" TEXT,
    "productFirstPublishedAt" DATETIME,
    "requiresShipping" BOOLEAN NOT NULL DEFAULT true,
    "tags" TEXT NOT NULL DEFAULT '[]',
    "collectionIds" TEXT NOT NULL DEFAULT '[]',
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("shop", "variantId")
);
