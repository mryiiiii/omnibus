import { describe, expect, it } from "vitest";
import {
  COUNTRY_PROFILES,
  getProfile,
  isWithinFxTolerance,
} from "../../app/core/profiles";
import { toCents, formatCents } from "../../app/core/types";

describe("country legal profiles", () => {
  it("FR includes services, progressive freeze bounded to 35 days, soldes check", () => {
    const fr = getProfile("FR");
    expect(fr.includeServices).toBe(true);
    expect(fr.allowProgressiveFreeze).toBe(true);
    expect(fr.maxContinuousWaveDays).toBe(35);
    expect(fr.enableSoldesEligibilityCheck).toBe(true);
    expect(fr.fxMode).toBe("FIXED");
  });

  it("defines all required markets", () => {
    for (const code of ["FR", "DE", "NL", "BE", "ES", "IT", "PL", "SE", "EU_DEFAULT"] as const) {
      expect(COUNTRY_PROFILES[code].marketCode).toBe(code);
    }
  });

  it("PL and SE are DYNAMIC_FX with a positive tolerance", () => {
    for (const code of ["PL", "SE"] as const) {
      const p = getProfile(code);
      expect(p.fxMode).toBe("DYNAMIC_FX");
      expect(p.fxRoundingToleranceCents).toBeGreaterThan(0);
    }
  });

  it("falls back to EU_DEFAULT for unknown market codes", () => {
    expect(getProfile("XX").marketCode).toBe("EU_DEFAULT");
  });

  it("applies profile overrides without mutating the base", () => {
    const p = getProfile("FR", { includeServices: false });
    expect(p.includeServices).toBe(false);
    expect(getProfile("FR").includeServices).toBe(true);
  });
});

describe("DYNAMIC_FX tolerance", () => {
  it("ignores drift within tolerance on DYNAMIC_FX markets (PLN)", () => {
    const pl = getProfile("PL");
    const tol = pl.fxRoundingToleranceCents;
    expect(isWithinFxTolerance(pl, 10000, 10000 + tol)).toBe(true);
    expect(isWithinFxTolerance(pl, 10000, 10000 - tol)).toBe(true);
    expect(isWithinFxTolerance(pl, 10000, 10000 + tol + 1)).toBe(false);
  });

  it("never tolerates drift on FIXED markets", () => {
    expect(isWithinFxTolerance(getProfile("FR"), 10000, 10001)).toBe(false);
    expect(isWithinFxTolerance(getProfile("FR"), 10000, 10000)).toBe(true);
  });
});

describe("integer-cents helpers", () => {
  it("parses decimal strings to integer cents without floats", () => {
    expect(toCents("70.00")).toBe(7000);
    expect(toCents("19.99")).toBe(1999);
    expect(toCents("0.1")).toBe(10);
    expect(toCents("5")).toBe(500);
    expect(toCents("1234.5")).toBe(123450);
  });

  it("rejects malformed or sub-cent amounts", () => {
    expect(() => toCents("abc")).toThrow();
    expect(() => toCents("1.234")).toThrow();
    expect(() => toCents("-1.00")).toThrow();
    expect(() => toCents("")).toThrow();
  });

  it("formats cents back to a decimal string", () => {
    expect(formatCents(7000)).toBe("70.00");
    expect(formatCents(1999)).toBe("19.99");
    expect(formatCents(5)).toBe("0.05");
  });
});
