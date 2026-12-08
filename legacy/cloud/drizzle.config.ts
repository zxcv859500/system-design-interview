import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./legacy/cloud/drizzle",
  schema: "./legacy/cloud/db/schema.ts",
  dialect: "sqlite",
});
