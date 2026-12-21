import { defineConfig } from "vitest/config";

// The screen tests show a time as local time, in a zone that is not UTC, so a UTC time cannot pass
// for it. The zone is set here, before a worker is made. In a worker thread process.env is a copy,
// and a TZ set there leaves its dates' zone as it was (Node 24). Only the main thread changes it.
process.env.TZ = "Asia/Jakarta";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
