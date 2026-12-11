import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Integration tests: spawn the MCP server as a child process, talk JSON-RPC
// over stdio exactly like an agent runtime does. Catches regressions in tool
// registration, argument schemas, offline math, and auth-error surface — all
// without hitting the live API (authenticated tools short-circuit on missing
// CC_API_TOKEN before any fetch; tools that do call the API are pointed at a
// local mock via CC_API_URL).

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = resolve(__dirname, "..", "index.js");
const PKG = JSON.parse(readFileSync(resolve(__dirname, "..", "package.json"), "utf8"));
// Test-only preload (see the file): lets the server believe it talks to the
// dev API while its requests go to the local mock.
const REDIRECT_PRELOAD = resolve(__dirname, "redirect-dev-api.cjs");

/** Spawn one MCP server per test file, do the initialize handshake, yield a
 *  `call(name, args, timeoutMs?)` helper that sends requests and resolves with
 *  the parsed JSON-RPC response. `nodeArgs` go before the script path (e.g. a
 *  `--require` preload). */
function bootServer(env = {}, { nodeArgs = [] } = {}) {
  const proc = spawn("node", [...nodeArgs, SERVER_PATH], {
    env: { ...process.env, ...env, CC_API_TOKEN: env.CC_API_TOKEN ?? "" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  const pending = new Map();
  let nextId = 1;

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  function request(method, params, timeoutMs = 20000) {
    const id = nextId++;
    return new Promise((resolvePromise, reject) => {
      pending.set(id, resolvePromise);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      // Defensive timeout. Calls normally answer in well under 1s, but on a
      // loaded machine the first one (`initialize`) waits for node to start and
      // load the SDK, which can take several seconds. Keep this below vitest's
      // testTimeout/hookTimeout (vitest.config.js) so a hang names the method.
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}(id=${id})`));
        }
      }, timeoutMs);
    });
  }

  return {
    init: () => request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1" },
    }),
    list: () => request("tools/list", {}),
    call: (name, args = {}, timeoutMs) => request("tools/call", { name, arguments: args }, timeoutMs),
    close: () => { proc.kill("SIGTERM"); },
  };
}

/** Extract the text payload from a tools/call response (or throw). */
function textOf(resp) {
  if (resp.error) throw new Error(`RPC error: ${JSON.stringify(resp.error)}`);
  return resp.result?.content?.[0]?.text ?? "";
}

describe("MCP server boots cleanly", () => {
  let server;
  beforeAll(async () => {
    server = bootServer();
    await server.init();
  });
  afterAll(() => server?.close());

  test("initialize reports the expected server name + the package.json version", async () => {
    const resp = await server.init();
    expect(resp.result.serverInfo.name).toBe("complete-codes");
    expect(resp.result.serverInfo.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(resp.result.serverInfo.version).toBe(PKG.version);
  });

  test("tools/list registers exactly the expected tool set", async () => {
    const resp = await server.list();
    const names = resp.result.tools.map((t) => t.name).sort();
    // Pinning the full set catches accidental additions/removals. If you're
    // intentionally adding or removing a tool, update this list in the same PR.
    expect(names).toEqual([
      "calculate_platform_fee",
      "cancel_sprint",
      "create_free_sprint",
      "create_sprint",
      "fund_sprint",
      "get_contributor_merge_rate",
      "get_my_earnings",
      "get_my_earnings_summary",
      "get_sprint_details",
      "get_sprint_for_repo",
      "list_funded_repos",
      "post_bounty",
      "suggest_slider_rate",
      "update_sprint",
    ]);
  });

  test("post_bounty asks for the issue and the amount; create_sprint points to it", async () => {
    const { tools } = (await server.list()).result;
    const task = tools.find((t) => t.name === "post_bounty");
    expect([...task.inputSchema.required].sort()).toEqual(["amount_usd", "issue_number", "repository_url"]);
    expect(task.inputSchema.properties.payment_method).toMatchObject({ enum: ["card", "usdc"], default: "card" });
    expect(task.inputSchema.properties.duration_days).toMatchObject({ default: 14 });
    expect(task.description).toContain("Fixes #N");
    expect(task.description).toContain("Post a bounty on a GitHub issue");
    expect(task.description).toContain("One bounty or Sprint per repository at a time: posting another one on the same repository before this one is paid replaces the unpaid one (same _id, link and address, so its payment then funds the new one).");
    expect(task.description).not.toMatch(/per funder|one unpaid (funded )?(sprint|task)/i);
    expect(task.inputSchema.properties.issue_number).toMatchObject({ maximum: 2147483647 });
    const createSprint = tools.find((t) => t.name === "create_sprint").description;
    expect(createSprint).toContain("use post_bounty");
    expect(createSprint).toContain("Creating another Sprint or bounty on the same repository before paying replaces the unpaid one (same _id and deposit address, so its payment then funds the new one), so pay it or cancel_sprint it first.");
    expect(createSprint).not.toMatch(/per funder|one unpaid (funded )?(sprint|task)/i);
  });

  test("the read tools' descriptions name bounties next to sprints", async () => {
    const { tools } = (await server.list()).result;
    const description = (name) => tools.find((t) => t.name === name).description;
    expect(description("list_funded_repos")).toContain("active funding sprints and bounties");
    expect(description("list_funded_repos")).toContain("a bounty pays its whole amount to the one merged PR that closes its issue");
    expect(description("get_sprint_details")).toContain("a specific funding sprint or bounty");
    expect(description("get_sprint_for_repo")).toContain("the current funding sprint or bounty");
  });

  test("no tool, schema or package field calls a bounty a task or repeats the retired per-funder draft claim", async () => {
    const { tools } = (await server.list()).result;
    for (const t of tools) {
      expect(JSON.stringify(t), t.name).not.toMatch(/\btasks?\b|per funder|one unpaid (funded )?(sprint|task)/i);
    }
    expect(PKG.description).toMatch(/\bbount(y|ies)\b/i);
    expect(PKG.description).not.toMatch(/\btasks?\b/i);
    expect(PKG.keywords).toContain("bounties");
    // README.md ships in the npm package: it names post_bounty, never the old tool, a task or the retired
    // per-funder draft claim. paid[ _-]task stays: `_` is a word character, so \btasks?\b misses post_paid_task.
    const readme = readFileSync(resolve(__dirname, "..", "README.md"), "utf8");
    expect(readme).toContain("`post_bounty`");
    expect(readme).not.toMatch(/paid[ _-]task|\btasks?\b|per funder/i);
  });
});

describe("calculate_platform_fee matches the canonical pricing table", () => {
  // These values MIRROR app/src/config/paymentMethods.ts. If the canonical
  // file changes, this test fails — treat the failure as a prompt to either
  // update this test AND index.js together, or to refactor so the MCP server
  // reads the config from a shared source.
  let server;
  beforeAll(async () => {
    server = bootServer();
    await server.init();
  });
  afterAll(() => server?.close());

  test.each([
    { budget: 500, method: "crypto", expectFee: 25, expectLabel: "Crypto (USDC)" },
    { budget: 20,  method: "stripe", expectFee: 3,  expectLabel: "Card (Stripe)" },
    { budget: 100, method: "stripe", expectFee: 10, expectLabel: "Card (Stripe)" },
    { budget: 100, method: "crypto", expectFee: 5,  expectLabel: "Crypto (USDC)" },
    { budget: 500, method: "ach",    expectFee: 25, expectLabel: "ACH (USD)" },
    { budget: 500, method: "wire",   expectFee: 25, expectLabel: "Wire (USD)" },
    { budget: 500, method: "sepa",   expectFee: 25, expectLabel: "SEPA (EUR)" },
  ])("budget=$$budget $method => fee=$$expectFee", async ({ budget, method, expectFee, expectLabel }) => {
    const resp = await server.call("calculate_platform_fee", { budget, method });
    const txt = textOf(resp);
    expect(txt).toContain(expectLabel);
    expect(txt).toContain(`Platform fee: $${expectFee.toFixed(2)}`);
  });

  test("crypto minFee floor kicks in for tiny budgets", async () => {
    const resp = await server.call("calculate_platform_fee", { budget: 0.1, method: "crypto" });
    const txt = textOf(resp);
    // 0.1 * 0.05 = 0.005, below minFee of $0.05, so floor applies.
    expect(txt).toContain("Platform fee: $0.05");
  });

  test("validation fires when budget is below the method minimum", async () => {
    const resp = await server.call("calculate_platform_fee", { budget: 0.5, method: "crypto" });
    const txt = textOf(resp);
    expect(txt).toMatch(/below the Crypto \(USDC\) minimum of \$1/);
  });

  test("validation fires when budget exceeds the method maximum", async () => {
    const resp = await server.call("calculate_platform_fee", { budget: 10000, method: "stripe" });
    const txt = textOf(resp);
    expect(txt).toMatch(/exceeds the Card \(Stripe\) maximum of \$2500/);
  });
});

describe("suggest_slider_rate tracks the app's autoSliderRate / presetSliderRate", () => {
  let server;
  beforeAll(async () => {
    server = bootServer();
    await server.init();
  });
  afterAll(() => server?.close());

  // Expected values computed from the same formulas in app/src/utils/sprint.ts.
  // `r = 1 - 0.2^(1/targetMerges)`, with per-preset buckets.
  test.each([
    // balanced → autoSliderRate
    { budget: 100,   preset: "balanced", expectRate: 0.0214 }, // targetMerges=75
    { budget: 500,   preset: "balanced", expectRate: 0.016 },  // targetMerges=100
    { budget: 2000,  preset: "balanced", expectRate: 0.0107 }, // targetMerges=150
    // budget → many small payouts
    { budget: 100,   preset: "budget",   expectRate: 0.0107 }, // t=150
    { budget: 500,   preset: "budget",   expectRate: 0.0064 }, // t=250
    // generous → fewer, larger payouts
    { budget: 100,   preset: "generous", expectRate: 0.03 },   // t=40, clamped to 0.03 max
    { budget: 500,   preset: "generous", expectRate: 0.0265 }, // t=60
  ])("budget=$$budget preset=$preset => rate≈$expectRate", async ({ budget, preset, expectRate }) => {
    const resp = await server.call("suggest_slider_rate", { budget, preset });
    const txt = textOf(resp);
    // Extract the numeric slider_rate from the response text.
    const m = txt.match(/slider_rate:\s*([0-9.]+)/);
    expect(m).not.toBeNull();
    const actual = parseFloat(m[1]);
    // Allow ±0.0001 slack for rounding boundary nudges.
    expect(Math.abs(actual - expectRate)).toBeLessThan(0.0002);
  });
});

describe("authenticated tools surface an actionable error without CC_API_TOKEN", () => {
  let server;
  beforeAll(async () => {
    server = bootServer({ CC_API_TOKEN: "" }); // explicitly empty
    await server.init();
  });
  afterAll(() => server?.close());

  // Every authenticated tool must return the `CC_API_TOKEN is not set` error
  // BEFORE attempting a network call. This is the contract the README and the
  // www.complete.codes /agents page document. Do not weaken it.
  test.each([
    { name: "create_free_sprint", args: { repository_url: "https://github.com/a/b", chain_id: 8453 } },
    { name: "create_sprint",      args: { repository_url: "https://github.com/a/b", branch: "main", budget: 100, duration_days: 7, slider_rate: 0.02, chain_id: 8453 } },
    { name: "update_sprint",      args: { sprint_id: "deadbeefdeadbeefdeadbeef", slider_rate: 0.02 } },
    { name: "cancel_sprint",      args: { sprint_id: "deadbeefdeadbeefdeadbeef" } },
    { name: "fund_sprint",        args: { sprint_id: "deadbeefdeadbeefdeadbeef", unit_amount: 1000, unit_amount_after_fees: 900 } },
    { name: "post_bounty",        args: { repository_url: "https://github.com/a/b", issue_number: 1, amount_usd: 100 } },
    { name: "get_my_earnings",    args: {} },
    { name: "get_my_earnings_summary", args: {} },
  ])("$name → CC_API_TOKEN error", async ({ name, args }) => {
    const resp = await server.call(name, args);
    expect(resp.result.isError).toBe(true);
    const txt = resp.result.content[0].text;
    expect(txt).toMatch(/CC_API_TOKEN is not set/);
    expect(txt).toMatch(/app\.complete\.codes/);
  });
});

// ---------------------------------------------------------------------------
// Tools that call the REST API, run against a local mock of it.
// ---------------------------------------------------------------------------

/** Start a stand-in for the Complete Codes REST API on 127.0.0.1 (random
 *  port). `routes` maps "METHOD /path" to `(url, body) => [status, body]`,
 *  where the second `body` is the parsed JSON request body (undefined when
 *  empty); anything else gets a 404. Every request is recorded for assertions. */
function startMockApi(routes) {
  const requests = [];
  const http = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        authorization: req.headers.authorization,
        body,
      });
      const route = routes[`${req.method} ${url.pathname}`];
      const [status, resBody] = route ? route(url, body) : [404, { message: "Not Found" }];
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(resBody));
    });
  });
  return new Promise((resolveStart, rejectStart) => {
    http.once("error", rejectStart);
    http.listen(0, "127.0.0.1", () => {
      resolveStart({
        url: `http://127.0.0.1:${http.address().port}`,
        requests,
        close: () => { http.closeAllConnections(); http.close(); },
      });
    });
  });
}

// Shapes and messages mirror the real Lambdas: getSprintByRepo returns the
// newest `active` or `funding` sprint for the repo, or 404 when there is none;
// the API Gateway authorizer rejects a bad token with 401 {"message":"Unauthorized"}.
const SPRINTS_BY_REPO = {
  live:    { _id: "64b0000000000000000000a1", repository_owner: "acme", repository_name: "live",    status: "active",  branch: "main", current_pool: 500, next_payout: 8, slider_rate: 0.016 },
  pending: { _id: "64b0000000000000000000f1", repository_owner: "acme", repository_name: "pending", status: "funding", branch: "main", current_pool: 0,   next_payout: 0, slider_rate: 0.016 },
};
const UNAUTHORIZED = () => [401, { message: "Unauthorized" }];
const MOCK_ROUTES = {
  "GET /v1/repos/sprint": (url) => {
    const owner = url.searchParams.get("owner");
    const repo = url.searchParams.get("repo");
    if (repo === "broken") return [500, { message: "Error processing the request." }];
    if (repo === "locked") return UNAUTHORIZED();
    if (repo === "odd") return [400, { error: { code: "bad_request" } }];
    const sprint = SPRINTS_BY_REPO[repo];
    return sprint ? [200, sprint] : [404, { message: `No active sprint found for ${owner}/${repo}` }];
  },
  "GET /v1/sprints": () => [200, { sprints: [], totalRecords: 0, page: 1, totalPages: 0 }],
  "GET /v1/earnings": UNAUTHORIZED,
  "GET /v1/earnings/summary": UNAUTHORIZED,
  "POST /v1/sprint/cancel": UNAUTHORIZED,
};

describe("public tools report what the API actually returned", () => {
  let api, server;
  beforeAll(async () => {
    api = await startMockApi(MOCK_ROUTES);
    server = bootServer({ CC_API_URL: api.url });
    await server.init();
  });
  afterAll(() => { server?.close(); api?.close(); });

  test("get_sprint_for_repo: active sprint → payout details plus its status", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "live" });
    expect(resp.result.isError).toBeFalsy();
    const txt = textOf(resp);
    expect(txt).toContain("Active sprint found for acme/live:");
    expect(txt).toContain("Status: active");
    expect(txt).toContain("Payout: ~$8.00/merge, Pool: $500.00, Branch: main, Slider: 2%");
    expect(api.requests.at(-1)).toMatchObject({ method: "GET", path: "/v1/repos/sprint", query: { owner: "acme", repo: "live" } });
  });

  test("get_sprint_for_repo: funding sprint → exists but not live yet, never 'active'", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "pending" });
    expect(resp.result.isError).toBeFalsy();
    const txt = textOf(resp);
    expect(txt).toContain("Sprint found for acme/pending, but it is not live yet");
    expect(txt).toContain("Status: funding");
    expect(txt).toContain("Pool: $0.00");
    expect(txt).not.toMatch(/active sprint/i);
    expect(txt).not.toContain("/merge");
  });

  test("get_sprint_for_repo: 404 → 'No sprint found'", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "nothing-here" });
    expect(resp.result.isError).toBeFalsy();
    expect(textOf(resp)).toBe("No sprint found for acme/nothing-here.");
  });

  test("get_sprint_for_repo: 500 → isError with the API message, not 'No sprint found'", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "broken" });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain("API 500: Error processing the request.");
    expect(txt).not.toMatch(/no sprint found/i);
  });

  test("get_sprint_for_repo: 401 → isError with the token refresh hint, not 'No sprint found'", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "locked" });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain("Authentication failed (401)");
    expect(txt).toContain("privy:id_token");
    expect(txt).not.toMatch(/no sprint found/i);
  });

  test("a non-string `error` field falls back to the raw body (no [object Object])", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "odd" });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain('API 400: {"error":{"code":"bad_request"}}');
    expect(txt).not.toContain("[object Object]");
  });

  test.each([
    { args: {}, expected: "No active funded sprints right now. Check again later, or use get_sprint_for_repo for a specific repository." },
    { args: { language: "Rust" }, expected: "No active funded sprints match your filters right now. Try broader filters, check again later, or use get_sprint_for_repo for a specific repository." },
  ])("list_funded_repos: empty result with args $args", async ({ args, expected }) => {
    const resp = await server.call("list_funded_repos", args);
    expect(resp.result.isError).toBeFalsy();
    expect(textOf(resp)).toBe(expected);
    expect(api.requests.at(-1)).toMatchObject({ path: "/v1/sprints", query: { status: "active", ...args } });
  });
});

describe("an unreachable API is an error, never 'No sprint found'", () => {
  let server;
  beforeAll(async () => {
    // Start a mock API only to learn a free port, then close it: every call
    // now fails at the network level (connection refused), with no HTTP status.
    const api = await startMockApi(MOCK_ROUTES);
    const deadUrl = api.url;
    api.close();
    server = bootServer({ CC_API_URL: deadUrl });
    await server.init();
  });
  afterAll(() => server?.close());

  test("get_sprint_for_repo: network failure → isError", async () => {
    const resp = await server.call("get_sprint_for_repo", { owner: "acme", repo: "live" });
    expect(resp.result.isError).toBe(true);
    expect(textOf(resp)).not.toMatch(/no sprint found/i);
  });
});

describe("an expired token gets the same actionable 401 on GET and write tools", () => {
  const DUMMY_TOKEN = "dummy";
  let api, server;
  beforeAll(async () => {
    api = await startMockApi(MOCK_ROUTES);
    server = bootServer({ CC_API_URL: api.url, CC_API_TOKEN: DUMMY_TOKEN });
    await server.init();
  });
  afterAll(() => { server?.close(); api?.close(); });

  // get_my_earnings* go through apiGet, cancel_sprint through apiJson; both
  // must use the shared error helper's 401 text.
  test.each([
    { name: "get_my_earnings_summary", args: {} },
    { name: "get_my_earnings",         args: {} },
    { name: "cancel_sprint",           args: { sprint_id: "deadbeefdeadbeefdeadbeef" } },
  ])("$name → 401 tells the user to copy a fresh privy:id_token", async ({ name, args }) => {
    const resp = await server.call(name, args);
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain("Authentication failed (401)");
    expect(txt).toContain("privy:id_token");
    expect(txt).toContain("Original error: Unauthorized");
    expect(api.requests.at(-1).authorization).toBe(`Bearer ${DUMMY_TOKEN}`);
  });
});

// ---------------------------------------------------------------------------
// Bounties: post_bounty, and bounties (task sprints) in the read tools.
// ---------------------------------------------------------------------------

const STRIPE_LINK = "https://checkout.stripe.com/c/pay/cs_test_mock";
const DEPOSIT_ADDRESS = "0x1111111111111111111111111111111111111111";
const TASK_ARGS = { repository_url: "https://github.com/acme/widgets", issue_number: 42 };
// Sprint ids the create mock assigns, by repository name. `slow` gets its
// deposit address on the second poll, `no-address` never; the Stripe link
// fails for `no-link` and is missing for `empty-fund`; `taken` already has an
// active sprint (409), `closed-beta` is refused (403), `expired` gets a 401.
const TASK_IDS = {
  widgets: "64b0000000000000000000c1",
  slow: "64b0000000000000000000c2",
  "no-address": "64b0000000000000000000c3",
  "no-link": "64b0000000000000000000c4",
  "empty-fund": "64b0000000000000000000c5",
};

/** A fake, unsigned Privy identity token. The server only decodes its payload
 *  (the API verifies tokens), so a test can put any linked accounts in it. */
function fakeIdentityToken(linkedAccounts) {
  const part = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return [
    part({ alg: "ES256", typ: "JWT" }),
    part({ sub: "did:privy:test", linked_accounts: JSON.stringify(linkedAccounts) }),
    "unsigned",
  ].join(".");
}
const FUNDER_GITHUB_ID = "1234567";
const FUNDER_VERIFIER_ID = `github|${FUNDER_GITHUB_ID}`;
// A wallet first, so the server has to pick the github_oauth account.
const FUNDER_TOKEN = fakeIdentityToken([
  { type: "wallet", address: DEPOSIT_ADDRESS, chain_type: "ethereum", wallet_client_type: "privy" },
  { type: "github_oauth", subject: FUNDER_GITHUB_ID, username: "funder" },
]);
const NO_GITHUB_TOKEN = fakeIdentityToken([{ type: "email", address: "funder@example.com" }]);
const VERIFIER_ERROR = "CC_API_TOKEN is not a Privy identity token with a linked GitHub account";

/** Mock routes for post_bounty. createSprint answers a task (aws#522) with
 *  the stored doc: status `funding`, the task fields, `slider_rate: 1`, and a
 *  deposit address that a backend Lambda may fill in a few seconds later. */
function taskApiRoutes() {
  const created = {};
  const polls = {};
  return {
    "POST /v1/sprints": (url, body) => {
      const [, owner, name] = new URL(body.repository_url).pathname.split("/");
      if (name === "taken") return [409, { message: "A sprint is already active for this repository." }];
      if (name === "expired") return UNAUTHORIZED();
      if (name === "closed-beta") return [403, { message: "Bounties are in private beta. Email info@complete.codes with your GitHub username to request access." }];
      const sprint = {
        _id: TASK_IDS[name] || "64b0000000000000000000c0",
        repository_owner: owner,
        repository_name: name,
        branch: body.branch,
        status: "funding",
        budget: body.budget,
        current_pool: 0,
        duration_days: body.duration_days,
        chain_id: body.chain_id,
        slider_rate: 1,
        auto_renew: false,
        task_issue_number: body.task_issue_number,
        task_issue_url: `https://github.com/${owner}/${name}/issues/${body.task_issue_number}`,
        smart_account_address: name === "slow" || name === "no-address" ? null : DEPOSIT_ADDRESS,
      };
      created[sprint._id] = sprint;
      return [200, sprint];
    },
    "GET /v1/sprint": (url) => {
      const id = url.searchParams.get("sprint_id");
      polls[id] = (polls[id] || 0) + 1;
      const sprint = created[id];
      if (!sprint) return [404, { message: "Sprint not found" }];
      const filled = id === TASK_IDS.slow && polls[id] >= 2;
      return [200, filled ? { ...sprint, smart_account_address: DEPOSIT_ADDRESS } : sprint];
    },
    "POST /v1/sprint/fund": (url, body) => {
      // fundSprint (funding_rules.validate_funding_request) answers 400 without a usable verifier_id.
      const verifierId = body?.verifier_id;
      if (!(typeof verifierId === "string" && verifierId.trim() && verifierId.length <= 256)) {
        return [400, { error: "'verifier_id' must be a non-empty string." }];
      }
      if (body.sprint_id === TASK_IDS["no-link"]) return [500, { message: "Error processing the request." }];
      if (body.sprint_id === TASK_IDS["empty-fund"]) return [200, {}];
      return [200, { stripe_payment_link_url: STRIPE_LINK }];
    },
  };
}

/** "METHOD /path" of every request the mock got since `start`. */
const callsSince = (api, start) => api.requests.slice(start).map((r) => `${r.method} ${r.path}`);

describe("post_bounty posts a bounty on a GitHub issue", () => {
  let api, server;
  beforeAll(async () => {
    api = await startMockApi(taskApiRoutes());
    server = bootServer({ CC_API_URL: api.url, CC_API_TOKEN: FUNDER_TOKEN });
    await server.init();
  });
  afterAll(() => { server?.close(); api?.close(); });

  test.each([
    { amount_usd: 20, unit_amount: 2300 },     // card fee floor: $3
    { amount_usd: 100, unit_amount: 11000 },   // 10 %
    { amount_usd: 40.15, unit_amount: 4417 },  // 10 % = $4.015, rounded half up like fundSprint
    { amount_usd: 2500, unit_amount: 275000 }, // card maximum
  ])("card $amount_usd USD: exact create and fund bodies, Stripe link in the result", async ({ amount_usd, unit_amount }) => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd });
    expect(resp.result.isError).toBeFalsy();
    expect(callsSince(api, start)).toEqual(["POST /v1/sprints", "POST /v1/sprint/fund"]);
    const [create, fund] = api.requests.slice(start);
    expect(create.body).toEqual({
      repository_url: "https://github.com/acme/widgets",
      branch: "main",
      budget: amount_usd,
      duration_days: 14,
      chain_id: 8453,
      task_issue_number: 42,
      sprint_free: false,
      participation_mode: "open",
    });
    expect(fund.body).toEqual({
      sprint_id: TASK_IDS.widgets,
      verifier_id: FUNDER_VERIFIER_ID,
      unit_amount,
      unit_amount_after_fees: Math.round(amount_usd * 100),
      currency: "usd",
      payment_methodtypes: ["card"],
      add_funds: false,
    });
    expect(create.authorization).toBe(`Bearer ${FUNDER_TOKEN}`);
    expect(fund.authorization).toBe(`Bearer ${FUNDER_TOKEN}`);
    expect(textOf(resp)).toContain(`Pay by card: ${STRIPE_LINK}`);
  });

  test("an amount like 10.1 + 10.2 is sent as whole cents", async () => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd: 10.1 + 10.2 });
    expect(resp.result.isError).toBeFalsy();
    const [create, fund] = api.requests.slice(start);
    expect(create.body.budget).toBe(20.3);
    expect(fund.body).toMatchObject({ unit_amount: 2330, unit_amount_after_fees: 2030 });
  });

  test("the result says how the bounty pays out", async () => {
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd: 100, duration_days: 7, branch: "dev" });
    expect(resp.result.isError).toBeFalsy();
    expect(api.requests.at(-2).body).toMatchObject({ branch: "dev", duration_days: 7 });
    const txt = textOf(resp);
    expect(txt).toContain("Bounty created: acme/widgets#42, $100.00 to the merged PR that closes it.");
    expect(txt).toContain("Issue: https://github.com/acme/widgets/issues/42");
    expect(txt).toContain(`_id: ${TASK_IDS.widgets}`);
    expect(txt).toContain(`Dashboard: https://app.complete.codes/sprints/${TASK_IDS.widgets}`);
    expect(txt).toContain("Status: funding. The bounty goes live when the payment arrives, then runs 7 days.");
    expect(txt).toContain("Card total: $110.00 ($100.00 for the solver + $10.00 card fee: 10%, min $3).");
    expect(txt).toContain('A solver claims it with a PR into dev whose description says "Fixes #42" (or "Closes #42" / "Resolves #42").');
    expect(txt).toContain("its author is paid the whole pool ($100.00); other merges earn nothing.");
    expect(txt).toContain("install it: https://github.com/apps/complete-codes/installations/new");
    expect(txt).toContain("- A PR merged by its own author is not paid.");
    expect(txt).toContain("- Before the merge, the solver must sign in at https://app.complete.codes with the GitHub account that authors the PR; otherwise the merge pays nothing and the bounty stays open for another PR.");
    expect(txt).toContain("- The solver must also accept the Platform Terms there; otherwise the payout is held until they do.");
    expect(txt).toContain(`One unpaid bounty or Sprint per repository: posting another one on acme/widgets before this is paid replaces this bounty (same _id, link and address, so this payment would fund the new one). Pay this first, or cancel it with cancel_sprint(sprint_id="${TASK_IDS.widgets}").`);
    expect(txt).not.toMatch(/per funder|one unpaid (funded )?(sprint|task)/i);
    expect(txt).not.toMatch(/\btasks?\b/i);
    expect(txt).not.toContain("app-dev.complete.codes");
    expect(txt).toContain("If no PR closing #42 is merged by the end date, the amount is not refunded: it stays as service credit for a renewal.");
  });

  test("the README example is this tool's output (card, $100, 14 days)", async () => {
    // Split on \r?\n so that a checkout with CRLF line endings does not fail this test.
    const readme = readFileSync(resolve(__dirname, "..", "README.md"), "utf8").split(/\r?\n/);
    const from = readme.findIndex((l) => l.startsWith("→ Bounty created: "));
    expect(from).toBeGreaterThan(-1);
    const end = readme.indexOf("```", from);
    expect(end).toBeGreaterThan(from);
    const shown = readme
      .slice(from, end)
      .map((l) => l.replace(/^(→ |  )/, ""))
      .join("\n");
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/agent-runtime", issue_number: 42, amount_usd: 100 });
    expect(resp.result.isError).toBeFalsy();
    // The README shows a made-up sprint id and payment link in place of the mock's.
    const actual = textOf(resp)
      .replaceAll("64b0000000000000000000c0", "69e0a7b210508e266682a3f1")
      .replaceAll(STRIPE_LINK, "https://checkout.stripe.com/c/pay/cs_live_example");
    expect(actual).toBe(shown);
  });

  test("card: Stripe link fails after creation → error names the sprint and the exact retry", async () => {
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/no-link", issue_number: 9, amount_usd: 100 });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain(`Bounty ${TASK_IDS["no-link"]} was created (status: funding), but the Stripe link could not be generated: API 500: Error processing the request.`);
    expect(txt).toContain(`fund_sprint(sprint_id="${TASK_IDS["no-link"]}", unit_amount=11000, unit_amount_after_fees=10000, payment_methodtypes=["card"])`);
    expect(txt).toContain(`or cancel the bounty with cancel_sprint(sprint_id="${TASK_IDS["no-link"]}")`);
    expect(txt).not.toMatch(/\btasks?\b/i);
  });

  test("card: fund answers without a link → same error and retry", async () => {
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/empty-fund", issue_number: 9, amount_usd: 100 });
    expect(resp.result.isError).toBe(true);
    expect(textOf(resp)).toContain(`Bounty ${TASK_IDS["empty-fund"]} was created (status: funding), but the Stripe link could not be generated: the API returned no stripe_payment_link_url. Retry with fund_sprint(sprint_id="${TASK_IDS["empty-fund"]}"`);
  });

  test("401 from POST /v1/sprints → the token refresh hint", async () => {
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/expired", issue_number: 9, amount_usd: 100 });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain("Authentication failed (401)");
    expect(txt).toContain("privy:id_token");
  });

  test("fund_sprint: verifier_id defaults to the token's GitHub account", async () => {
    const resp = await server.call("fund_sprint", { sprint_id: TASK_IDS.widgets, unit_amount: 11000, unit_amount_after_fees: 10000 });
    expect(resp.result.isError).toBeFalsy();
    expect(api.requests.at(-1)).toMatchObject({ path: "/v1/sprint/fund", body: { sprint_id: TASK_IDS.widgets, verifier_id: FUNDER_VERIFIER_ID } });
    expect(textOf(resp)).toContain(STRIPE_LINK);
  });

  test("fund_sprint: an explicit verifier_id is sent as given", async () => {
    const resp = await server.call("fund_sprint", { sprint_id: TASK_IDS.widgets, unit_amount: 11000, unit_amount_after_fees: 10000, verifier_id: "github|42" });
    expect(resp.result.isError).toBeFalsy();
    expect(api.requests.at(-1).body.verifier_id).toBe("github|42");
  });

  test.each([
    { amount_usd: 10, send: "10.53", short: "9.50" },
    { amount_usd: 1, send: "1.06", short: "0.95" },
    { amount_usd: 5, send: "5.27", short: "4.75" },
  ])("usdc $amount_usd USD: send $send USDC to the deposit address, no Stripe call", async ({ amount_usd, send, short }) => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd, payment_method: "usdc" });
    expect(resp.result.isError).toBeFalsy();
    expect(callsSince(api, start)).toEqual(["POST /v1/sprints"]);
    expect(api.requests.at(-1).body).toMatchObject({ budget: amount_usd, chain_id: 8453, task_issue_number: 42 });
    const txt = textOf(resp);
    expect(txt).toContain(`Pay with USDC: send exactly ${send} USDC on Base (chain_id 8453) to ${DEPOSIT_ADDRESS}.`);
    expect(txt).toContain(`so at least $${amount_usd.toFixed(2)} lands in the pool.`);
    expect(txt).toContain(`Sending less than that but at least ${amount_usd.toFixed(2)} also makes the bounty go live, with a smaller pool (sending exactly ${amount_usd.toFixed(2)} leaves ${short} for the solver); less than ${amount_usd.toFixed(2)} leaves it waiting for the rest.`);
    expect(txt).toContain(`One unpaid bounty or Sprint per repository: posting another one on acme/widgets before this is paid replaces this bounty (same _id, link and address, so this payment would fund the new one). Pay this first, or cancel it with cancel_sprint(sprint_id="${TASK_IDS.widgets}").`);
    expect(txt).not.toMatch(/\btasks?\b|per funder|one unpaid (funded )?(sprint|task)/i);
  });

  test("usdc: no deposit address at creation → polls GET /v1/sprint until it appears", async () => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/slow", issue_number: 7, amount_usd: 10, payment_method: "usdc" });
    expect(resp.result.isError).toBeFalsy();
    expect(callsSince(api, start)).toEqual(["POST /v1/sprints", "GET /v1/sprint", "GET /v1/sprint"]);
    expect(api.requests.at(-1).query).toEqual({ sprint_id: TASK_IDS.slow });
    expect(textOf(resp)).toContain(`send exactly 10.53 USDC on Base (chain_id 8453) to ${DEPOSIT_ADDRESS}.`);
  });

  test("usdc: still no address after the poll → bounty created, call get_sprint_details in a minute", async () => {
    const start = api.requests.length;
    // Six polls three seconds apart: allow well over 18 s for this one call.
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/no-address", issue_number: 7, amount_usd: 10, payment_method: "usdc" }, 45000);
    expect(resp.result.isError).toBeFalsy();
    expect(callsSince(api, start)).toEqual(["POST /v1/sprints", ...Array(6).fill("GET /v1/sprint")]);
    const txt = textOf(resp);
    expect(txt).toContain(`_id: ${TASK_IDS["no-address"]}`);
    expect(txt).toContain(`Call get_sprint_details with sprint_id "${TASK_IDS["no-address"]}" in a minute to get it, then send exactly 10.53 USDC on Base (chain_id 8453) to that address.`);
  }, 60000);

  test("usdc: the amount to send is the smallest whole-cent transfer that leaves the bounty amount in the pool", async () => {
    // The conservative rule, in cents: the fee is 5 % of what arrives rounded
    // UP to the cent, at least 5 cents; the rest lands in the pool.
    const poolAfterFee = (g) => g - Math.max(5, Math.ceil((g * 5) / 100));
    const amounts = new Set();
    for (let c = 100; c <= 200; c++) amounts.add(c);     // $1.00–$2.00, every cent
    for (let c = 94900; c <= 95000; c++) amounts.add(c); // up to the $950 maximum
    let seed = 522;                                      // plus 100 fixed pseudo-random amounts
    while (amounts.size < 302) {
      seed = (seed * 48271) % 2147483647;
      amounts.add(100 + (seed % 94901));
    }
    const list = [...amounts];
    for (let i = 0; i < list.length; i += 25) {
      await Promise.all(list.slice(i, i + 25).map(async (cents) => {
        const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd: cents / 100, payment_method: "usdc" });
        const m = textOf(resp).match(/send exactly (\d+)\.(\d\d) USDC/);
        expect(m, `no amount to send for $${cents / 100}`).not.toBeNull();
        const g = Number(m[1]) * 100 + Number(m[2]);
        expect(poolAfterFee(g), `sending ${g} cents leaves too little for ${cents}`).toBeGreaterThanOrEqual(cents);
        expect(poolAfterFee(g - 1), `${g - 1} cents would already do for ${cents}`).toBeLessThan(cents);
      }));
    }
  }, 120000);

  test.each([
    { payment_method: "card", amount_usd: 19.99, limits: "card limits ($20 to $2,500)" },
    { payment_method: "card", amount_usd: 2500.01, limits: "card limits ($20 to $2,500)" },
    { payment_method: "usdc", amount_usd: 0.99, limits: "USDC limits ($1 to $950)" },
    { payment_method: "usdc", amount_usd: 950.01, limits: "USDC limits ($1 to $950)" },
  ])("$payment_method $amount_usd USD → outside the limits, no API call", async ({ payment_method, amount_usd, limits }) => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd, payment_method });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain(`amount_usd $${amount_usd} is outside the ${limits}.`);
    expect(txt).toContain("Nothing was created.");
    expect(api.requests.length).toBe(start);
  });

  test("an amount with fractions of a cent → error, no API call", async () => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd: 10.005, payment_method: "usdc" });
    expect(resp.result.isError).toBe(true);
    expect(textOf(resp)).toContain("amount_usd must be a whole number of cents");
    expect(api.requests.length).toBe(start);
  });

  test("issue_number above 2147483647 → refused before any API call", async () => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { ...TASK_ARGS, issue_number: 2147483648, amount_usd: 100 });
    expect(resp.error || resp.result?.isError).toBeTruthy();
    expect(JSON.stringify(resp)).toContain("2147483647");
    expect(api.requests.length).toBe(start);
  });

  test("403 (funder not in the bounty beta) → the API's message, nothing funded", async () => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/closed-beta", issue_number: 3, amount_usd: 50 });
    expect(resp.result.isError).toBe(true);
    expect(textOf(resp)).toBe("Bounties are in private beta. Email info@complete.codes with your GitHub username to request access. Nothing was created.");
    expect(callsSince(api, start)).toEqual(["POST /v1/sprints"]);
  });

  test("409 (the repo already has an active sprint) → actionable error, nothing funded", async () => {
    const start = api.requests.length;
    const resp = await server.call("post_bounty", { repository_url: "https://github.com/acme/taken", issue_number: 3, amount_usd: 50 });
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain("https://github.com/acme/taken already has an active sprint, and a repository runs one bounty or Sprint at a time, so this bounty was not created.");
    expect(txt).toContain("get_sprint_for_repo");
    expect(txt).toContain("(API 409: A sprint is already active for this repository.)");
    expect(txt).toContain("post the bounty once it has ended or been canceled.");
    expect(txt).not.toMatch(/\btasks?\b/i);
    expect(callsSince(api, start)).toEqual(["POST /v1/sprints"]);
  });
});

describe("payment links need a GitHub account in CC_API_TOKEN", () => {
  const TOKENS = { undecodable: "not-a-jwt", noGithub: NO_GITHUB_TOKEN };
  const FUND_ARGS = { sprint_id: TASK_IDS.widgets, unit_amount: 11000, unit_amount_after_fees: 10000 };
  let api;
  const servers = {};
  beforeAll(async () => {
    api = await startMockApi(taskApiRoutes());
    for (const [label, token] of Object.entries(TOKENS)) {
      servers[label] = bootServer({ CC_API_URL: api.url, CC_API_TOKEN: token });
    }
    await Promise.all(Object.values(servers).map((s) => s.init()));
  });
  afterAll(() => { Object.values(servers).forEach((s) => s.close()); api?.close(); });

  test.each([
    { token: "undecodable", name: "post_bounty", args: { ...TASK_ARGS, amount_usd: 100 } },
    { token: "noGithub", name: "post_bounty", args: { ...TASK_ARGS, amount_usd: 100 } },
    { token: "undecodable", name: "fund_sprint", args: FUND_ARGS },
    { token: "noGithub", name: "fund_sprint", args: FUND_ARGS },
  ])("$name with a $token token → actionable error before any API call", async ({ token, name, args }) => {
    const start = api.requests.length;
    const resp = await servers[token].call(name, args);
    expect(resp.result.isError).toBe(true);
    const txt = textOf(resp);
    expect(txt).toContain(VERIFIER_ERROR);
    expect(txt).toContain("privy:id_token");
    expect(txt).not.toContain(TOKENS[token]);
    if (name === "post_bounty") expect(txt).toMatch(/Nothing was created\.$/);
    expect(api.requests.length).toBe(start);
  });
});

describe("post_bounty picks the chain from the API host", () => {
  let api, server;
  beforeAll(async () => {
    api = await startMockApi(taskApiRoutes());
    // The server is configured for the dev API; the preload sends its requests to the mock.
    server = bootServer(
      { CC_API_URL: "https://api-dev.complete.codes", MOCK_API_URL: api.url, CC_API_TOKEN: FUNDER_TOKEN },
      { nodeArgs: ["--require", REDIRECT_PRELOAD] },
    );
    await server.init();
  });
  afterAll(() => { server?.close(); api?.close(); });

  test("dev API → Ethereum Sepolia (11155111) by default", async () => {
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd: 10, payment_method: "usdc" });
    expect(resp.result.isError).toBeFalsy();
    expect(api.requests.at(-1)).toMatchObject({ method: "POST", path: "/v1/sprints", body: { chain_id: 11155111 } });
    const txt = textOf(resp);
    expect(txt).toContain(`send exactly 10.53 USDC on Ethereum Sepolia (chain_id 11155111) to ${DEPOSIT_ADDRESS}.`);
    // Links follow the API: the dev API's web app is app-dev.complete.codes.
    expect(txt).toContain(`Dashboard: https://app-dev.complete.codes/sprints/${TASK_IDS.widgets}`);
    expect(txt).toContain("sign in at https://app-dev.complete.codes with the GitHub account");
    expect(txt).not.toContain("https://app.complete.codes");
  });

  test("an explicit chain_id wins", async () => {
    const resp = await server.call("post_bounty", { ...TASK_ARGS, amount_usd: 10, payment_method: "usdc", chain_id: 8453 });
    expect(resp.result.isError).toBeFalsy();
    expect(api.requests.at(-1)).toMatchObject({ path: "/v1/sprints", body: { chain_id: 8453 } });
  });
});

// Read-tool fixtures. end_date is five days out (minus an hour, so the rounded
// "days left" stays 5 while the test runs).
const IN_5_DAYS = new Date(Date.now() + 5 * 86400000 - 3600000).toISOString();
const NON_TASK_SPRINT = {
  _id: "64b0000000000000000000d1", repository_owner: "acme", repository_name: "live", repository_language: "TypeScript",
  status: "active", branch: "main", budget: 500, initial_pool: 500, current_pool: 500, next_payout: 8, slider_rate: 0.016,
  total_merges: 3, total_paid: 24.39, end_date: IN_5_DAYS, participation_mode: "open", sprint_mode: "reactive",
  proactive_options: ["open_issues"], auto_renew: false, smart_account_address: DEPOSIT_ADDRESS, chain_id: 8453,
};
const TASK_SPRINT = {
  _id: "64b0000000000000000000d2", repository_owner: "acme", repository_name: "widgets", repository_language: "Rust",
  status: "active", branch: "main", budget: 10, initial_pool: 10, current_pool: 10, next_payout: 10, slider_rate: 1,
  total_merges: 0, total_paid: 0, end_date: IN_5_DAYS, participation_mode: "open", sprint_mode: "reactive",
  proactive_options: ["open_issues"], auto_renew: false, smart_account_address: DEPOSIT_ADDRESS, chain_id: 8453,
  task_issue_number: 42, task_issue_url: "https://github.com/acme/widgets/issues/42",
};
const FUNDING_TASK_SPRINT = {
  _id: "64b0000000000000000000d3", repository_owner: "acme", repository_name: "gadgets", status: "funding", branch: "main",
  budget: 25, current_pool: 0, slider_rate: 1, end_date: null,
  task_issue_number: 7, task_issue_url: "https://github.com/acme/gadgets/issues/7",
};
// A finished USDC task: 10.53 USDC arrived (the budget), $10.00 went to the
// pool (initial_pool) and was paid out.
const DONE_USDC_TASK_SPRINT = {
  _id: "64b0000000000000000000d4", repository_owner: "acme", repository_name: "done", status: "completed", branch: "main",
  budget: 10.53, initial_pool: 10, current_pool: 0, total_merges: 1, total_paid: 10, slider_rate: 1,
  end_date: new Date(Date.now() - 2 * 86400000).toISOString(), participation_mode: "open",
  task_issue_number: 5, task_issue_url: "https://github.com/acme/done/issues/5",
};
const DISPLAY_SPRINTS = [NON_TASK_SPRINT, TASK_SPRINT, FUNDING_TASK_SPRINT, DONE_USDC_TASK_SPRINT];
const DISPLAY_ROUTES = {
  // language=TypeScript lists only the non-task sprint, language=Rust only the bounty.
  "GET /v1/sprints": (url) => {
    const language = url.searchParams.get("language");
    const sprints = language === "TypeScript" ? [NON_TASK_SPRINT] : language === "Rust" ? [TASK_SPRINT] : [NON_TASK_SPRINT, TASK_SPRINT];
    return [200, { sprints, totalRecords: sprints.length, page: 1, totalPages: 1 }];
  },
  "GET /v1/sprint": (url) => {
    const sprint = DISPLAY_SPRINTS.find((s) => s._id === url.searchParams.get("sprint_id"));
    return sprint ? [200, sprint] : [404, { message: "Sprint not found" }];
  },
  "GET /v1/repos/sprint": (url) => {
    const sprint = DISPLAY_SPRINTS.find((s) => s.repository_name === url.searchParams.get("repo"));
    return sprint ? [200, sprint] : [404, { message: "No active sprint found" }];
  },
};
const NON_TASK_LIST_LINE = "64b0000000000000000000d1  acme/live (TypeScript) — ~$8.00/merge, pool: $500.00, slider: 2%";
const TASK_LIST_LINE = "64b0000000000000000000d2  acme/widgets (Rust) — bounty: $10.00 for #42, paid to the merged PR that closes it: https://github.com/acme/widgets/issues/42";
const TASK_LIST_NOTE = "Bounties pay only a merged PR whose description closes their issue (Fixes #N, Closes #N or Resolves #N); other merges earn nothing.";
const TASK_LINE = "Bounty: $10.00 for #42, paid to the merged PR that closes it: https://github.com/acme/widgets/issues/42";
const TASK_CLAIM = "Only a merged PR whose description says Fixes #42 (or Closes #42 / Resolves #42) is paid; other merges earn nothing.";

describe("read tools show task sprints as bounties", () => {
  let api, server;
  beforeAll(async () => {
    api = await startMockApi(DISPLAY_ROUTES);
    server = bootServer({ CC_API_URL: api.url });
    await server.init();
  });
  afterAll(() => { server?.close(); api?.close(); });

  test("non-task sprints render exactly as before", async () => {
    expect(textOf(await server.call("list_funded_repos", { language: "TypeScript" }))).toBe(
      `Found 1 active sprint:\n\n${NON_TASK_LIST_LINE}`,
    );
    expect(textOf(await server.call("get_sprint_details", { sprint_id: NON_TASK_SPRINT._id }))).toBe([
      "Sprint: acme/live (main)",
      "_id: 64b0000000000000000000d1",
      "Status: active",
      "Pool: $500.00 / $500.00 initial · budget: $500",
      "Next payout: ~$8.00 per merge",
      "Slider: 1.60%",
      "Merges: 3 (total paid: $24.39)",
      "Time remaining: 5 days",
      "Participation: open",
      "Mode: reactive (open_issues)",
      "Auto-renew: no",
      `Funding address: ${DEPOSIT_ADDRESS} (chain_id 8453)`,
    ].join("\n"));
    expect(textOf(await server.call("get_sprint_for_repo", { owner: "acme", repo: "live" }))).toBe(
      "Active sprint found for acme/live:\n_id: 64b0000000000000000000d1\nStatus: active\nPayout: ~$8.00/merge, Pool: $500.00, Branch: main, Slider: 2%",
    );
  });

  test("list_funded_repos: a bounty shows its amount, issue and who gets paid", async () => {
    expect(textOf(await server.call("list_funded_repos", {}))).toBe([
      "Found 2 active sprints and bounties:",
      "",
      NON_TASK_LIST_LINE,
      TASK_LIST_LINE,
      "",
      TASK_LIST_NOTE,
    ].join("\n"));
  });

  test("list_funded_repos: a page with a single bounty says 'sprint or bounty'", async () => {
    expect(textOf(await server.call("list_funded_repos", { language: "Rust" }))).toBe([
      "Found 1 active sprint or bounty:",
      "",
      TASK_LIST_LINE,
      "",
      TASK_LIST_NOTE,
    ].join("\n"));
  });

  test("get_sprint_details: a bounty instead of slider and per-merge payout", async () => {
    expect(textOf(await server.call("get_sprint_details", { sprint_id: TASK_SPRINT._id }))).toBe([
      "Sprint: acme/widgets (main)",
      "_id: 64b0000000000000000000d2",
      "Status: active",
      TASK_LINE,
      TASK_CLAIM,
      "Pool: $10.00 / $10.00 initial · budget: $10",
      "Merges: 0 (total paid: $0.00)",
      "Time remaining: 5 days",
      "Participation: open",
      `Funding address: ${DEPOSIT_ADDRESS} (chain_id 8453)`,
    ].join("\n"));
  });

  test("get_sprint_details: a finished USDC bounty shows its amount, not the gross that arrived", async () => {
    expect(textOf(await server.call("get_sprint_details", { sprint_id: DONE_USDC_TASK_SPRINT._id }))).toBe([
      "Sprint: acme/done (main)",
      "_id: 64b0000000000000000000d4",
      "Status: completed",
      "Bounty: $10.00 for #5, paid to the merged PR that closes it: https://github.com/acme/done/issues/5",
      "Only a merged PR whose description says Fixes #5 (or Closes #5 / Resolves #5) is paid; other merges earn nothing.",
      "Pool: $0.00 / $10.00 initial · budget: $10.53",
      "Merges: 1 (total paid: $10.00)",
      "Time remaining: 0 days",
      "Participation: open",
    ].join("\n"));
  });

  test("a bounty's lines never say task", async () => {
    const texts = [
      await server.call("list_funded_repos", {}),
      await server.call("get_sprint_details", { sprint_id: TASK_SPRINT._id }),
      await server.call("get_sprint_details", { sprint_id: DONE_USDC_TASK_SPRINT._id }),
      await server.call("get_sprint_for_repo", { owner: "acme", repo: "widgets" }),
      await server.call("get_sprint_for_repo", { owner: "acme", repo: "gadgets" }),
    ].map(textOf);
    for (const txt of texts) expect(txt).not.toMatch(/\btasks?\b/i);
  });

  test("get_sprint_for_repo: an active bounty, and a bounty still awaiting payment", async () => {
    expect(textOf(await server.call("get_sprint_for_repo", { owner: "acme", repo: "widgets" }))).toBe([
      "Active bounty found for acme/widgets:",
      "_id: 64b0000000000000000000d2",
      "Status: active",
      TASK_LINE,
      TASK_CLAIM,
      "Branch: main",
    ].join("\n"));
    expect(textOf(await server.call("get_sprint_for_repo", { owner: "acme", repo: "gadgets" }))).toBe([
      "Bounty found for acme/gadgets, but it is not live yet: no payouts for merged PRs until it is active.",
      "_id: 64b0000000000000000000d3",
      "Status: funding",
      "Bounty: $25.00 for #7, paid to the merged PR that closes it: https://github.com/acme/gadgets/issues/7",
      "Pool: $0.00, Branch: main",
    ].join("\n"));
  });
});

// ---------------------------------------------------------------------------
// A reserved bounty: its closing merge is held. The API (CompleteCodes/aws#533)
// reports `status: "reserved"` and strips every reason and detail, so the read
// tools say only what the status means and never invite a PR to it.
// ---------------------------------------------------------------------------

const ON_HOLD_LINE = "Payout on hold: a merged pull request closed this bounty; it pays nothing more unless the hold is released.";
const RESERVED_BOUNTY = {
  _id: "64b0000000000000000000e1", repository_owner: "acme", repository_name: "held", repository_language: "Go",
  status: "reserved", branch: "main", budget: 10, initial_pool: 10, current_pool: 10, total_merges: 1, total_paid: 0, slider_rate: 1,
  end_date: IN_5_DAYS, participation_mode: "open", sprint_mode: "reactive", proactive_options: ["open_issues"], auto_renew: false,
  smart_account_address: DEPOSIT_ADDRESS, chain_id: 8453,
  task_issue_number: 42, task_issue_url: "https://github.com/acme/held/issues/42",
};
// The hold line speaks of a bounty: a regular sprint with this status keeps today's text.
const RESERVED_PLAIN_SPRINT = { ...NON_TASK_SPRINT, _id: "64b0000000000000000000e2", repository_name: "plain-held", status: "reserved" };

// Every other status of a sprint (funding, active, then completed or canceled, plus the two states
// of a renewal's successor), once as a regular sprint and once as a bounty.
const OTHER_STATUSES = ["active", "funding", "completed", "canceled", "creating", "creation_failed"];
const sprintId = (n) => `64b${String(n).padStart(21, "0")}`;
const OTHER_STATUS_SPRINTS = OTHER_STATUSES.flatMap((status, i) => [
  { ...NON_TASK_SPRINT, _id: sprintId(100 + 2 * i), repository_name: `plain-${status}`, status },
  { ...TASK_SPRINT, _id: sprintId(101 + 2 * i), repository_name: `bounty-${status}`, status, task_issue_url: `https://github.com/acme/bounty-${status}/issues/42` },
]);

// What the read tools printed for those sprints before `reserved` existed, written out in full.
const NOT_LIVE_YET = "but it is not live yet: no payouts for merged PRs until it is active.";
const bountyLine = (s) => `Bounty: $10.00 for #42, paid to the merged PR that closes it: ${s.task_issue_url}`;
const plainDetails = (s) => [
  `Sprint: acme/${s.repository_name} (main)`,
  `_id: ${s._id}`,
  `Status: ${s.status}`,
  "Pool: $500.00 / $500.00 initial · budget: $500",
  "Next payout: ~$8.00 per merge",
  "Slider: 1.60%",
  "Merges: 3 (total paid: $24.39)",
  "Time remaining: 5 days",
  "Participation: open",
  "Mode: reactive (open_issues)",
  "Auto-renew: no",
  `Funding address: ${DEPOSIT_ADDRESS} (chain_id 8453)`,
].join("\n");
const bountyDetails = (s) => [
  `Sprint: acme/${s.repository_name} (main)`,
  `_id: ${s._id}`,
  `Status: ${s.status}`,
  bountyLine(s),
  TASK_CLAIM,
  "Pool: $10.00 / $10.00 initial · budget: $10",
  "Merges: 0 (total paid: $0.00)",
  "Time remaining: 5 days",
  "Participation: open",
  `Funding address: ${DEPOSIT_ADDRESS} (chain_id 8453)`,
].join("\n");
const plainForRepo = (s) => s.status === "active"
  ? `Active sprint found for acme/${s.repository_name}:\n_id: ${s._id}\nStatus: active\nPayout: ~$8.00/merge, Pool: $500.00, Branch: main, Slider: 2%`
  : `Sprint found for acme/${s.repository_name}, ${NOT_LIVE_YET}\n_id: ${s._id}\nStatus: ${s.status}\nPool: $500.00, Branch: main`;
const bountyForRepo = (s) => s.status === "active"
  ? [`Active bounty found for acme/${s.repository_name}:`, `_id: ${s._id}`, "Status: active", bountyLine(s), TASK_CLAIM, "Branch: main"].join("\n")
  : [`Bounty found for acme/${s.repository_name}, ${NOT_LIVE_YET}`, `_id: ${s._id}`, `Status: ${s.status}`, bountyLine(s), "Pool: $10.00, Branch: main"].join("\n");

const RESERVED_DETAILS = [
  "Sprint: acme/held (main)",
  "_id: 64b0000000000000000000e1",
  "Status: reserved",
  ON_HOLD_LINE,
  "Bounty: $10.00 for #42: https://github.com/acme/held/issues/42",
  "Pool: $10.00 / $10.00 initial · budget: $10",
  "Merges: 1 (total paid: $0.00)",
  `Funding address: ${DEPOSIT_ADDRESS} (chain_id 8453)`,
].join("\n");
const RESERVED_FOR_REPO = [
  "Bounty found for acme/relisted:",
  "_id: 64b0000000000000000000e1",
  "Status: reserved",
  ON_HOLD_LINE,
  "Bounty: $10.00 for #42: https://github.com/acme/held/issues/42",
  "Pool: $10.00, Branch: main",
].join("\n");

const RESERVED_ROUTES = {
  "GET /v1/sprints": () => [200, { sprints: [], totalRecords: 0, page: 1, totalPages: 0 }],
  "GET /v1/sprint": (url) => {
    const sprint = [RESERVED_BOUNTY, RESERVED_PLAIN_SPRINT, ...OTHER_STATUS_SPRINTS].find((s) => s._id === url.searchParams.get("sprint_id"));
    return sprint ? [200, sprint] : [404, { message: "Sprint not found" }];
  },
  "GET /v1/repos/sprint": (url) => {
    const repo = url.searchParams.get("repo");
    // getSprintByRepo matches `active` and `funding` sprints only: the repository of a reserved bounty gets a 404 ...
    if (repo === "held") return [404, { message: "No active sprint found for acme/held" }];
    // ... and `relisted` stands for an API that starts to return such a bounty.
    if (repo === "relisted") return [200, RESERVED_BOUNTY];
    const sprint = [RESERVED_PLAIN_SPRINT, ...OTHER_STATUS_SPRINTS].find((s) => s.repository_name === repo);
    return sprint ? [200, sprint] : [404, { message: "No active sprint found" }];
  },
};

describe("a reserved bounty is shown as payout on hold", () => {
  let api, server;
  beforeAll(async () => {
    api = await startMockApi(RESERVED_ROUTES);
    server = bootServer({ CC_API_URL: api.url });
    await server.init();
  });
  afterAll(() => { server?.close(); api?.close(); });

  const details = async (sprint) => textOf(await server.call("get_sprint_details", { sprint_id: sprint._id }));
  const forRepo = async (repo) => textOf(await server.call("get_sprint_for_repo", { owner: "acme", repo }));

  test("get_sprint_details: one line says the payout is on hold, and nothing says how to claim it", async () => {
    expect(await details(RESERVED_BOUNTY)).toBe(RESERVED_DETAILS);
  });

  test("get_sprint_for_repo: the 404 for the repository of a reserved bounty keeps today's text", async () => {
    expect(await forRepo("held")).toBe("No sprint found for acme/held.");
  });

  test("get_sprint_for_repo: a reserved bounty the API does return is on hold, not 'not live yet'", async () => {
    expect(await forRepo("relisted")).toBe(RESERVED_FOR_REPO);
  });

  test("no text for a reserved bounty invites a PR", async () => {
    // The claim rule (Fixes #N ...), the promise to pay the merged PR, and any call to submit or claim.
    for (const txt of [await details(RESERVED_BOUNTY), await forRepo("relisted")]) {
      expect(txt).not.toMatch(/\b(fixes|closes|resolves) #\d|paid to the merged|earn nothing|\bsubmit|\bclaim|\bsolver/i);
    }
  });

  test("a reserved bounty gets the hold line once, never 'not live yet', and no reason or task wording", async () => {
    for (const txt of [await details(RESERVED_BOUNTY), await forRepo("relisted")]) {
      expect(txt.split(ON_HOLD_LINE).length - 1, "the hold line appears once").toBe(1);
      expect(txt).not.toMatch(/not live yet|until it is active/i);
      expect(txt).not.toMatch(/\btasks?\b|\breasons?\b|\bbecause\b|\bofac\b|sanction|\btax\b|\bw-?[89]\b|\btos\b|\bterms\b|compliance|\bkyc\b|\bscreen|time remaining|participation/i);
    }
  });

  test("a regular sprint with that status keeps today's text: the hold line speaks of a bounty", async () => {
    const txt = await details(RESERVED_PLAIN_SPRINT);
    expect(txt).toBe(plainDetails(RESERVED_PLAIN_SPRINT));
    expect(txt).not.toContain("Payout on hold");
    expect(await forRepo("plain-held")).toBe(plainForRepo(RESERVED_PLAIN_SPRINT));
  });

  test.each(OTHER_STATUSES)("%s: a regular sprint and a bounty render exactly as before", async (status) => {
    const [plain, bounty] = OTHER_STATUS_SPRINTS.filter((s) => s.status === status);
    const texts = [
      [await details(plain), plainDetails(plain)],
      [await details(bounty), bountyDetails(bounty)],
      [await forRepo(plain.repository_name), plainForRepo(plain)],
      [await forRepo(bounty.repository_name), bountyForRepo(bounty)],
    ];
    for (const [actual, expected] of texts) {
      expect(actual).toBe(expected);
      expect(actual).not.toContain("Payout on hold");
    }
  });

  test("list_funded_repos asks for active sprints only, so a reserved bounty is never listed", async () => {
    await server.call("list_funded_repos", {});
    expect(api.requests.at(-1)).toMatchObject({ path: "/v1/sprints", query: { status: "active" } });
  });

  test("the README says what `reserved` means, in the tool's own words", () => {
    const readme = readFileSync(resolve(__dirname, "..", "README.md"), "utf8").split(/\r?\n/);
    const line = readme.find((l) => l.includes("`reserved`") && l.includes(ON_HOLD_LINE));
    expect(line, "a README line that names `reserved` and quotes the hold line").toBeDefined();
    expect(line).toContain(`\`${ON_HOLD_LINE}\``);
    expect(line).toContain("get_sprint_details");
    expect(line).not.toMatch(/\btasks?\b|per funder/i);
  });
});
