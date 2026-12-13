import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const SHOP = "pw-test.myshopify.com";
const ROUTES = [
  { path: "/app", heading: /./ },
  { path: "/app/markets", heading: /./ },
  { path: "/app/exceptions", heading: /./ },
  { path: "/app/simulator", heading: /Simulateur/ },
  { path: "/app/cooldown", heading: /./ },
  { path: "/app/audit", heading: /./ },
];

const watch = (page: Page) => {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  return problems;
};

for (const { path, heading } of ROUTES) {
  test(`renders ${path} with zero console/page errors`, async ({ page }) => {
    const problems = watch(page);
    const res = await page.goto(`${path}?shop=${SHOP}`);
    expect(res?.status()).toBe(200);
    await expect(page.locator("h1").first()).toContainText(heading);
    await page.waitForLoadState("networkidle");
    expect(problems).toEqual([]);
  });
}

test("core simulation flow (CSV mode) returns a result table", async ({ page }) => {
  const problems = watch(page);
  await page.goto(`/app/simulator?shop=${SHOP}`);
  await page.getByLabel("Mode").selectOption("csv");
  await page.getByLabel(/^CSV/).fill("variant_id,market_code,price,compare_at_price\ngid://shopify/ProductVariant/1,FR,8000,10000");
  await page.getByRole("button", { name: "Simuler" }).click();
  await expect(page.getByRole("heading", { name: "Résultat" })).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Export Adjusted CSV" })).toBeVisible();
  expect(problems).toEqual([]);
});
