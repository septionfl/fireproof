import { defineConfig } from "vitest/config";

// The tests of the screens show a time as the local one (D-13), in a zone that is not UTC, so that
// a time in UTC does not pass for it. The zone is set here, before a worker is made: in a worker
// thread process.env is a copy, and a TZ set there leaves the zone of its dates as it was (Node
// 24); only the main thread changes it.
process.env.TZ = "Asia/Jakarta";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
