import { defineConfig } from "vitest/config";

// The suite spawns real `node index.js` processes and talks to them over stdio.
// On a loaded machine a cold start can take several seconds, so give hooks and
// tests more room than the helper's 20 s per-request timeout in
// test/server.test.js (which then fails first, naming the stuck method).
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
