// Test-only preload for index.js (`node --require ./test/redirect-dev-api.cjs index.js`).
//
// Some defaults depend on the API host (post_paid_task picks Ethereum Sepolia
// when CC_API_URL is the dev API). To test that without any real network call,
// the server runs with CC_API_URL=https://api-dev.complete.codes and this
// preload sends its requests for that origin to the local mock API in
// MOCK_API_URL instead. Requests to any other origin are refused.

const DEV_ORIGIN = "https://api-dev.complete.codes";
const MOCK_API_URL = process.env.MOCK_API_URL;
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (!MOCK_API_URL || url.origin !== DEV_ORIGIN) {
    return Promise.reject(new Error(`redirect-dev-api.cjs: refusing a request to ${url.origin} in tests`));
  }
  return realFetch(new URL(url.pathname + url.search, MOCK_API_URL), init);
};
