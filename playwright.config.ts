import { defineConfig } from "@playwright/test";

const PORT = 3417;
const DB = "file:./pw-smoke.sqlite";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: /.*\.spec\.ts/,
  timeout: 30_000,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://localhost:${PORT}`, headless: true },
  webServer: {
    command: `rm -f prisma/pw-smoke.sqlite prisma/pw-smoke.sqlite-journal && npx prisma migrate deploy && npm run build && npx react-router-serve ./build/server/index.js`,
    url: `http://localhost:${PORT}/`,
    timeout: 180_000,
    reuseExistingServer: false,
    env: { DATABASE_URL: DB, PORT: String(PORT), NODE_ENV: "production", OMNIBUS_INSECURE_DEV_AUTH: "1", SHOPIFY_API_SECRET: "" },
  },
});
