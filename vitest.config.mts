import { defineConfig } from "vitest/config";

// The tests of the screens show a time as the local one (D-13), in a zone that is not UTC, so that
// a time in UTC does not pass for it. The zone is set here, before a worker is made: a worker that
// is a thread cannot set it for itself (review of Task 19B, finding 4).
process.env.TZ = "Asia/Jakarta";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
