import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluatePriceTimeline } from "../../app/core/engine";
import type { EngineOptions } from "../../app/core/engine";
import { getProfile } from "../../app/core/profiles";
import type {
  EvaluationResult,
  MarketLegalProfile,
  PriceObservation,
  ReasonCode,
} from "../../app/core/types";

interface Expected {
  status?: EvaluationResult["status"];
  severity?: EvaluationResult["severity"];
  legalReferencePriceCents?: number | null;
  maxLegalDiscountPct?: number | null;
  priceGapCents?: number | null;
  effectivePriceCents?: number;
  daysOfHistoryObserved?: number;
  reasonCodesInclude?: ReasonCode[];
  reasonCodesExclude?: ReasonCode[];
  nextSafeDateStartsWith?: string;
}

interface GoldenCase {
  id: string;
  category: string;
  marketCode: string;
  description: string;
  productFirstPublishedAt?: string | null;
  profileOverride?: Partial<MarketLegalProfile>;
  options?: EngineOptions;
  history: PriceObservation[];
  candidate: PriceObservation;
  expected: Expected;
}

const raw = readFileSync(resolve(__dirname, "../../fixtures/omnibus.cases.json"), "utf8");
const cases = (JSON.parse(raw) as { cases: GoldenCase[] }).cases;

describe("golden oracle — fixtures/omnibus.cases.json", () => {
  it("loads all 30 scenarios", () => {
    expect(cases).toHaveLength(30);
  });

  describe.each(cases.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    it(c.description, () => {
      const profile = getProfile(c.marketCode, c.profileOverride ?? {});
      const options: EngineOptions = {
        productFirstPublishedAt: c.productFirstPublishedAt ?? null,
        ...c.options,
      };
      const r = evaluatePriceTimeline(c.history, c.candidate, profile, options);
      const e = c.expected;

      if (e.status !== undefined) expect(r.status).toBe(e.status);
      if (e.severity !== undefined) expect(r.severity).toBe(e.severity);
      if (e.legalReferencePriceCents !== undefined)
        expect(r.legalReferencePriceCents).toBe(e.legalReferencePriceCents);
      if (e.maxLegalDiscountPct !== undefined)
        expect(r.maxLegalDiscountPct).toBe(e.maxLegalDiscountPct);
      if (e.priceGapCents !== undefined) expect(r.priceGapCents).toBe(e.priceGapCents);
      if (e.effectivePriceCents !== undefined)
        expect(r.effectivePriceCents).toBe(e.effectivePriceCents);
      if (e.daysOfHistoryObserved !== undefined)
        expect(r.daysOfHistoryObserved).toBe(e.daysOfHistoryObserved);
      for (const code of e.reasonCodesInclude ?? []) expect(r.reasonCodes).toContain(code);
      for (const code of e.reasonCodesExclude ?? []) expect(r.reasonCodes).not.toContain(code);
      if (e.nextSafeDateStartsWith !== undefined) {
        expect(r.nextSafeDateForTargetCompareAt?.startsWith(e.nextSafeDateStartsWith)).toBe(true);
      }
    });
  });
});
