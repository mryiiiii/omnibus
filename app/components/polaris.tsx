import type { ReactNode } from "react";

/**
 * Thin wrappers over Polaris web components (loaded by <AppProvider> in routes/app.tsx).
 * Native headings/forms stay inside so pages remain accessible and testable when the web
 * components script is absent (Vitest/Playwright bypass mode).
 */
export function PageShell({ children }: { children: ReactNode }) {
  return (
    <s-page inlineSize="base">
      <main>{children}</main>
    </s-page>
  );
}

export function Card({ children, "aria-label": ariaLabel }: { children: ReactNode; "aria-label"?: string }) {
  return <s-section aria-label={ariaLabel}>{children}</s-section>;
}

export function Banner({ tone = "critical", children }: { tone?: "critical" | "success" | "info" | "warning"; children: ReactNode }) {
  return <s-banner tone={tone}>{children}</s-banner>;
}
