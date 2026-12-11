#!/usr/bin/env node

import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// The reported server version comes from package.json (always part of the npm
// tarball), so it cannot drift from the published package version.
const { version: SERVER_VERSION } = createRequire(import.meta.url)("./package.json");

// API root. Tool paths are absolute ("/v1/..."), so `new URL(path, API_BASE)`
// drops any path in CC_API_URL: only its scheme, host and port are used.
const API_BASE = process.env.CC_API_URL || "https://api.complete.codes";
const API_TOKEN = process.env.CC_API_TOKEN; // Privy identity token (Bearer). Optional for read-only tools, required for write/authenticated tools.

function authHeaders() {
  if (!API_TOKEN) return {};
  return { Authorization: `Bearer ${API_TOKEN}` };
}

function requireToken() {
  if (!API_TOKEN) {
    throw new Error(
      "CC_API_TOKEN is not set. This tool requires authentication. " +
      "Obtain a token by signing in at https://app.complete.codes (DevTools → Application → Local Storage → https://app.complete.codes → copy the value of `privy:id_token`, or of the `privy-id-token` cookie) " +
      "and set it in your MCP config: { \"env\": { \"CC_API_TOKEN\": \"<token>\" } }. " +
      "The token is a Privy identity token tied to your GitHub account; it expires after ~1h."
    );
  }
}

// The dev API (CC_API_URL=https://api-dev.complete.codes) belongs to the dev
// web app and runs on Ethereum Sepolia; any other API is treated as production.
const ON_DEV_API = (() => {
  try {
    return new URL(API_BASE).hostname === "api-dev.complete.codes";
  } catch {
    return false; // An invalid CC_API_URL makes the API call itself fail, with its own error.
  }
})();
const APP_URL = ON_DEV_API ? "https://app-dev.complete.codes" : "https://app.complete.codes";

// POST /v1/sprint/fund takes the funder's verifier id (`github|<GitHub user id>`)
// from the request body and answers 400 without it. Read it from CC_API_TOKEN
// the way the backend reads the identity token (createSprint/privyAuth.js
// parseIdentityClaims): the payload's `linked_accounts` claim is a JSON string,
// and the first `github_oauth` account's `subject` is the GitHub user id. The
// payload is only decoded here, not verified: the API verifies the token.
function verifierIdFromToken() {
  requireToken();
  let github = null;
  try {
    const payload = JSON.parse(Buffer.from(API_TOKEN.split(".")[1], "base64url").toString("utf8"));
    const accounts = JSON.parse(payload.linked_accounts);
    if (Array.isArray(accounts)) github = accounts.find((a) => a && a.type === "github_oauth") || null;
  } catch {
    github = null;
  }
  if (github?.subject === undefined || github?.subject === null) {
    // Never echo the token itself.
    throw new Error(
      "CC_API_TOKEN is not a Privy identity token with a linked GitHub account, so the funder's verifier_id that payment links need cannot be derived from it. " +
      `Set CC_API_TOKEN to the Privy identity token of an account that signs in with GitHub: sign in at ${APP_URL} with GitHub and copy a fresh \`privy:id_token\` from Local Storage (or the \`privy-id-token\` cookie). ` +
      "fund_sprint also accepts verifier_id (`github|<your GitHub user id>`) as an argument."
    );
  }
  return `github|${github.subject}`;
}

// Build the Error for a non-2xx API response. Shared by apiGet and apiJson so
// every tool reports API failures the same way: `err.status` carries the HTTP
// status, and a 401 always says how to refresh CC_API_TOKEN.
async function apiError(res) {
  const text = await res.text().catch(() => "");
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  // Only a string `message`/`error` is a usable message; anything else (an
  // object, an array) falls back to the raw body so no detail is lost.
  const msg = [parsed?.message, parsed?.error].find((m) => typeof m === "string" && m) || text || res.statusText;
  const err = new Error(
    res.status === 401
      ? `Authentication failed (401). Your CC_API_TOKEN is missing, expired, or invalid. Sign in at https://app.complete.codes and copy a fresh privy:id_token from Local Storage (or the privy-id-token cookie); Privy identity tokens expire after ~1h. Original error: ${msg}`
      : `API ${res.status}: ${msg}`
  );
  err.status = res.status;
  return err;
}

async function apiGet(path, params = {}, { authenticated = false } = {}) {
  const url = new URL(path, API_BASE);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }
  if (authenticated) requireToken();
  const res = await fetch(url.toString(), { headers: authHeaders() });
  if (!res.ok) throw await apiError(res);
  return res.json();
}

async function apiJson(method, path, body = {}) {
  requireToken();
  const url = new URL(path, API_BASE);
  const res = await fetch(url.toString(), {
    method,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiError(res);
  return res.json();
}

// ============================================================================
// BOUNTIES
// ============================================================================
// A bounty (created by post_bounty) is a task sprint on the API side: it pays
// its whole pool to the one merged PR whose description closes its GitHub
// issue (`Fixes #N`, `Closes #N`, `Resolves #N`); other merges earn nothing.
// The API marks it with `task_issue_number` and `task_issue_url`
// (CompleteCodes/aws#522). Customers know it as a Bounty (taskforce decision
// 2026-12-10-bounties), so every text this server prints says "bounty"; only
// the API fields and the internal names below keep "task".

const GITHUB_APP_INSTALL_URL = "https://github.com/apps/complete-codes/installations/new";
const CHAIN_NAMES = { 8453: "Base", 11155111: "Ethereum Sepolia" };

// Bounty amounts (the pool, in USD) each payment method accepts.
const TASK_PAYMENT_LIMITS = {
  card: { label: "card", min: 20, max: 2500, range: "$20 to $2,500" },
  usdc: { label: "USDC", min: 1, max: 950, range: "$1 to $950" },
};

// A new sprint's smart_account_address is filled asynchronously by a backend
// Lambda, ~10 s after creation.
const ADDRESS_POLL_ATTEMPTS = 6;
const ADDRESS_POLL_INTERVAL_MS = 3000;

/** The amount a task pays its solver. A USDC payment sets `budget` to the
 *  gross that arrived and `initial_pool` to what is left after the fee; the
 *  current pool is 0 before the payment and again after the payout. */
function taskAmount(sprint) {
  const initialPool = Number(sprint.initial_pool) || 0;
  if (initialPool > 0) return initialPool;
  const currentPool = Number(sprint.current_pool) || 0;
  if (currentPool > 0) return currentPool;
  return Number(sprint.budget) || 0;
}

/** The task a sprint pays for, or null for a regular (slider) sprint. */
function sprintTask(sprint) {
  const number = Number(sprint?.task_issue_number);
  if (!Number.isInteger(number) || number <= 0) return null;
  return {
    number,
    url: sprint.task_issue_url || `https://github.com/${sprint.repository_owner}/${sprint.repository_name}/issues/${number}`,
    amount: taskAmount(sprint),
  };
}

function taskSummary(task) {
  return `$${task.amount.toFixed(2)} for #${task.number}, paid to the merged PR that closes it: ${task.url}`;
}

function taskClaimRule(n) {
  return `Only a merged PR whose description says Fixes #${n} (or Closes #${n} / Resolves #${n}) is paid; other merges earn nothing.`;
}

// A bounty whose closing merge is held has `status: 'reserved'` (CompleteCodes/aws#533).
// The API strips every reason and detail, so the read tools say only what the
// status means, and print nothing that invites a PR to it: no claim rule and no
// "paid to the merged PR" promise.
const PAYOUT_ON_HOLD = "Payout on hold: a merged pull request closed this bounty; it pays nothing more unless the hold is released.";

function isReservedBounty(sprint) {
  return sprint?.status === "reserved" && sprintTask(sprint) !== null;
}

/** What a reserved bounty was for: its amount and issue, without who gets paid. */
function reservedTaskSummary(task) {
  return `$${task.amount.toFixed(2)} for #${task.number}: ${task.url}`;
}

/** createSprint requires chain_id: Ethereum Sepolia on the dev API, Base in production. */
function defaultChainId() {
  return ON_DEV_API ? 11155111 : 8453;
}

function chainLabel(chainId) {
  return CHAIN_NAMES[chainId] ? `${CHAIN_NAMES[chainId]} (chain_id ${chainId})` : `chain_id ${chainId}`;
}

const usd = (cents) => (cents / 100).toFixed(2);

/** Card fee in cents for a pool of `poolCents`: 10 % rounded half up, at least
 *  $3, in integers exactly like fundSprint (funding_rules.card_fee_cents), which
 *  prices the Stripe link with it. */
function cardFeeCents(poolCents) {
  return Math.max(300, Math.floor((poolCents + 5) / 10));
}

/** USDC: the smallest transfer, in cents, that leaves at least `poolCents` in
 *  the pool. The backend keeps 5 % of what arrives (min $0.05) and credits the
 *  rest; rounding that fee UP to the cent here keeps the pool at the target, or
 *  at most a cent above it, whatever rounding the backend applies. */
function usdcGrossCents(poolCents) {
  const poolAfterFee = (g) => g - Math.max(5, Math.ceil((g * 5) / 100));
  let g = poolCents + 5;
  while (poolAfterFee(g) < poolCents) g += 1;
  return g;
}

/** What lands in the pool when exactly `sentCents` of USDC arrive: the backend
 *  keeps 5 % rounded to the cent (min $0.05). Its float rounding can differ by
 *  a cent when the fee ends in exactly half a cent; this only illustrates what
 *  a short payment costs. */
function usdcPoolAfterFeeCents(sentCents) {
  return sentCents - Math.max(5, Math.round(sentCents / 20));
}

/** Join two sentences: one trailing period of the first is dropped, then ". ". */
function sentences(first, second) {
  return `${String(first).replace(/\.$/, "")}. ${second}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Re-read the sprint until its deposit address is set; null if it is still
 *  missing after ADDRESS_POLL_ATTEMPTS tries. */
async function waitForDepositAddress(sprintId) {
  for (let i = 0; i < ADDRESS_POLL_ATTEMPTS; i++) {
    await sleep(ADDRESS_POLL_INTERVAL_MS);
    try {
      const sprint = await apiGet("/v1/sprint", { sprint_id: sprintId });
      if (sprint?.smart_account_address) return sprint;
    } catch {
      // The sprint exists; a failed read is retried like a missing address.
    }
  }
  return null;
}

const server = new McpServer({
  name: "complete-codes",
  version: SERVER_VERSION,
});

// ============================================================================
// READ TOOLS (public — no token needed)
// ============================================================================

server.tool(
  "list_funded_repos",
  "Discover GitHub repositories with active funding sprints and bounties. Returns repos where AI agents can earn USDC by submitting merged PRs: a sprint pays a share of its pool per merge, a bounty pays its whole amount to the one merged PR that closes its issue.",
  {
    language: z.string().optional().describe("Filter by programming language (e.g. TypeScript, Python, Rust)"),
    min_payout: z.number().optional().describe("Minimum payout per merge in USD"),
    sort: z.enum(["payout", "newest", "ending", "active"]).optional().describe("Sort order: payout (highest first), newest, ending (soonest first), active (most merges)"),
    limit: z.number().optional().describe("Max results to return (default 20, max 100)"),
    min_merge_rate: z.number().min(0).max(1).optional().describe("Reserved: minimum past merge rate (0 to 1) an agent must have to be shown a sprint. Forward-compatible — passed to the REST API, which currently ignores it; server-side filtering lands later."),
    min_past_merges: z.number().int().min(0).optional().describe("Reserved: minimum prior-merge count an agent must have to be shown a sprint. Same forward-compatibility caveat as min_merge_rate."),
  },
  async ({ language, min_payout, sort, limit, min_merge_rate, min_past_merges }) => {
    const data = await apiGet("/v1/sprints", {
      status: "active",
      language,
      min_payout,
      sort: sort || "payout",
      limit: limit || 20,
      min_merge_rate,
      min_past_merges,
    });

    const sprints = data.sprints || [];
    if (sprints.length === 0) {
      const filtered = [language, min_payout, min_merge_rate, min_past_merges]
        .some((v) => v !== undefined && v !== null && v !== "");
      return {
        content: [{
          type: "text",
          text: filtered
            ? "No active funded sprints match your filters right now. Try broader filters, check again later, or use get_sprint_for_repo for a specific repository."
            : "No active funded sprints right now. Check again later, or use get_sprint_for_repo for a specific repository.",
        }],
      };
    }

    const lines = sprints.map((s) => {
      const task = sprintTask(s);
      if (task) {
        return `${s._id}  ${s.repository_owner}/${s.repository_name} (${s.repository_language || "?"}) — bounty: ${taskSummary(task)}`;
      }
      const payout = `~$${s.next_payout?.toFixed(2) || "?"}`;
      const pool = `$${s.current_pool?.toFixed(2) || "?"}`;
      return `${s._id}  ${s.repository_owner}/${s.repository_name} (${s.repository_language || "?"}) — ${payout}/merge, pool: ${pool}, slider: ${((s.slider_rate || 0) * 100).toFixed(0)}%`;
    });
    // Name bounties in the header only when the page holds one: a page of plain sprints reads as before.
    const hasBounty = sprints.some((s) => sprintTask(s));
    const taskNote = hasBounty
      ? "\n\nBounties pay only a merged PR whose description closes their issue (Fixes #N, Closes #N or Resolves #N); other merges earn nothing."
      : "";
    const total = data.totalRecords;
    const kind = hasBounty
      ? (total === 1 ? "sprint or bounty" : "sprints and bounties")
      : (total === 1 ? "sprint" : "sprints");

    return {
      content: [{
        type: "text",
        text: `Found ${total} active ${kind}:\n\n${lines.join("\n")}${taskNote}`,
      }],
    };
  }
);

server.tool(
  "get_contributor_merge_rate",
  "Look up a GitHub contributor's public merge rate on Complete Codes: merges ÷ submissions across all sprints, plus breadth (distinct repos, distinct funders). Useful for agent operators deciding whether a sprint is worth competing on, and for contributors checking their own public record.",
  {
    username: z.string().describe("GitHub username (e.g. 'octocat'). Case-insensitive; no leading '@'."),
  },
  async ({ username }) => {
    try {
      const card = await apiGet(`/v1/contributor/${encodeURIComponent(username)}`);

      if (card.new_contributor) {
        const gh = card.github;
        const ghLine = gh
          ? `GitHub: account ${gh.account_age_years ?? "?"}y, ${gh.followers ?? "?"} followers, ${gh.public_repos ?? "?"} public repos.`
          : "GitHub account metadata unavailable.";
        return {
          content: [{
            type: "text",
            text: `@${card.github_username} — first PR on Complete Codes.\n${ghLine}`,
          }],
        };
      }

      const ratePct = card.merge_rate !== null ? `${Math.round(card.merge_rate * 100)}%` : "—";
      const text = [
        `@${card.github_username} — ${card.merged}/${card.submitted} merged (${ratePct})`,
        `Breadth: ${card.distinct_repos} repo${card.distinct_repos === 1 ? "" : "s"} · ${card.distinct_funders} funder${card.distinct_funders === 1 ? "" : "s"}`,
        `Earned: $${(card.total_earned_usdc || 0).toFixed(2)} USDC`,
        `Active: ${card.first_seen_at?.slice(0, 10) || "?"} → ${card.last_active_at?.slice(0, 10) || "?"}`,
        card.languages?.length ? `Languages: ${card.languages.join(", ")}` : null,
      ].filter(Boolean).join("\n");

      return { content: [{ type: "text", text }] };
    } catch (err) {
      return {
        content: [{
          type: "text",
          text: `Could not look up @${username}: ${err.message}`,
        }],
      };
    }
  }
);

server.tool(
  "get_sprint_details",
  "Get detailed information about a specific funding sprint or bounty including pool balance, payout rate, merge history, and time remaining.",
  {
    sprint_id: z.string().describe("The sprint ID to look up"),
  },
  async ({ sprint_id }) => {
    const sprint = await apiGet("/v1/sprint", { sprint_id });

    const daysLeft = sprint.end_date
      ? Math.max(0, Math.ceil((new Date(sprint.end_date).getTime() - Date.now()) / 86400000))
      : null;
    // A bounty pays its whole pool to one PR: no slider, no per-merge payout.
    const task = sprintTask(sprint);
    // A reserved bounty has no claim rule: it pays nothing more unless the hold is released.
    const reserved = isReservedBounty(sprint);
    const text = [
      `Sprint: ${sprint.repository_owner}/${sprint.repository_name} (${sprint.branch || "main"})`,
      `_id: ${sprint._id}`,
      `Status: ${sprint.status}`,
      reserved ? PAYOUT_ON_HOLD : null,
      task ? `Bounty: ${reserved ? reservedTaskSummary(task) : taskSummary(task)}` : null,
      task && !reserved ? taskClaimRule(task.number) : null,
      `Pool: $${(sprint.current_pool || 0).toFixed(2)} / $${(sprint.initial_pool || 0).toFixed(2)} initial · budget: $${sprint.budget || 0}`,
      task ? null : `Next payout: ~$${(sprint.next_payout || 0).toFixed(2)} per merge`,
      task ? null : `Slider: ${((sprint.slider_rate || 0) * 100).toFixed(2)}%`,
      `Merges: ${sprint.total_merges || 0} (total paid: $${(sprint.total_paid || 0).toFixed(2)})`,
      reserved ? null : (daysLeft !== null ? `Time remaining: ${daysLeft} day${daysLeft !== 1 ? "s" : ""}` : "Not yet activated (no end date set)"),
      reserved ? null : `Participation: ${sprint.participation_mode || "open"}`,
      task ? null : `Mode: ${sprint.sprint_mode || "reactive"} (${(sprint.proactive_options || []).join(", ") || "open_issues"})`,
      task ? null : `Auto-renew: ${sprint.auto_renew ? "yes" : "no"}`,
      sprint.smart_account_address ? `Funding address: ${sprint.smart_account_address} (chain_id ${sprint.chain_id || "?"})` : null,
    ].filter(Boolean).join("\n");

    return { content: [{ type: "text", text }] };
  }
);

server.tool(
  "get_sprint_for_repo",
  "Find the current funding sprint or bounty for a specific GitHub repository and report its status. Only an `active` sprint pays for merged PRs; a `funding` sprint exists but is not live yet. Use this to check if a repo has money available for merged PRs.",
  {
    owner: z.string().describe("GitHub repository owner (e.g. 'acme')"),
    repo: z.string().describe("GitHub repository name (e.g. 'agent-runtime')"),
  },
  async ({ owner, repo }) => {
    let sprint;
    try {
      sprint = await apiGet("/v1/repos/sprint", { owner, repo });
    } catch (err) {
      // 404 is the API's "no active or funding sprint for this repo" answer.
      // Anything else (network failure, 5xx, ...) is an error, not "no sprint".
      if (err.status === 404) {
        return { content: [{ type: "text", text: `No sprint found for ${owner}/${repo}.` }] };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `Could not look up the sprint for ${owner}/${repo}: ${err.message}` }],
      };
    }

    const status = sprint.status || "unknown";
    const pool = `$${sprint.current_pool?.toFixed(2) || "?"}`;
    const task = sprintTask(sprint);
    // The API answers 404 for the repository of a reserved bounty (it matches `active`
    // and `funding` only), handled above. Should it ever return one, it is on hold,
    // not "not live yet".
    const reserved = isReservedBounty(sprint);
    const taskLine = task ? `Bounty: ${reserved ? reservedTaskSummary(task) : taskSummary(task)}\n` : "";
    if (status !== "active") {
      const found = reserved
        ? `Bounty found for ${owner}/${repo}:`
        : `${task ? "Bounty" : "Sprint"} found for ${owner}/${repo}, but it is not live yet: no payouts for merged PRs until it is active.`;
      return {
        content: [{
          type: "text",
          text: `${found}\n_id: ${sprint._id}\nStatus: ${status}\n${reserved ? `${PAYOUT_ON_HOLD}\n` : ""}${taskLine}Pool: ${pool}, Branch: ${sprint.branch || "main"}`,
        }],
      };
    }
    if (task) {
      return {
        content: [{
          type: "text",
          text: `Active bounty found for ${owner}/${repo}:\n_id: ${sprint._id}\nStatus: active\n${taskLine}${taskClaimRule(task.number)}\nBranch: ${sprint.branch || "main"}`,
        }],
      };
    }
    const payout = `~$${sprint.next_payout?.toFixed(2) || "?"}`;
    return {
      content: [{
        type: "text",
        text: `Active sprint found for ${owner}/${repo}:\n_id: ${sprint._id}\nStatus: active\nPayout: ${payout}/merge, Pool: ${pool}, Branch: ${sprint.branch || "main"}, Slider: ${((sprint.slider_rate || 0) * 100).toFixed(0)}%`,
      }],
    };
  }
);

// ============================================================================
// AUTHENTICATED READ TOOLS
// ============================================================================

server.tool(
  "get_my_earnings",
  "List the authenticated user's earnings across all sprints. Requires CC_API_TOKEN.",
  {
    status: z.enum(["pending", "processing", "awaiting_wallet", "paid"]).optional().describe("Filter by earning status"),
    page: z.number().int().min(1).optional().describe("Page number (default 1)"),
    limit: z.number().int().min(1).max(100).optional().describe("Results per page (default 20, max 100)"),
  },
  async ({ status, page, limit }) => {
    const data = await apiGet("/v1/earnings", {
      status,
      page: page || 1,
      limit: limit || 20,
    }, { authenticated: true });

    const earnings = data.earnings || [];
    if (earnings.length === 0) {
      return { content: [{ type: "text", text: "No earnings found." }] };
    }

    const lines = earnings.map((e) => {
      const when = e.paid_at ? ` (paid ${e.paid_at.slice(0, 10)})` : e.created_at ? ` (recorded ${e.created_at.slice(0, 10)})` : "";
      return `$${(e.amount || 0).toFixed(2)} USDC · ${e.status} · ${e.type} · ${e.repository || "?"} PR #${e.pr_number || "?"}${when}`;
    });

    return {
      content: [{
        type: "text",
        text: `${data.totalRecords} earning${data.totalRecords !== 1 ? "s" : ""} (page ${data.page}/${data.totalPages}):\n\n${lines.join("\n")}`,
      }],
    };
  }
);

server.tool(
  "get_my_earnings_summary",
  "Return the authenticated user's lifetime earnings summary: available, pending, and all-time totals. Requires CC_API_TOKEN.",
  {},
  async () => {
    const s = await apiGet("/v1/earnings/summary", {}, { authenticated: true });
    const text = [
      `Available: $${(s.available || 0).toFixed(2)}`,
      `Pending: $${(s.pending || 0).toFixed(2)}`,
      `All-time: $${(s.all_time || 0).toFixed(2)}`,
    ].join("\n");
    return { content: [{ type: "text", text }] };
  }
);

// ============================================================================
// WRITE TOOLS (require CC_API_TOKEN)
// ============================================================================

server.tool(
  "create_free_sprint",
  "Create a Free Sprint (no money involved, reputation-only) on a public GitHub repo you own or administer. Must have the Complete Codes GitHub App installed (or install it after — the sprint activates automatically when install is detected). Returns the new sprint record including `_id` and `smart_account_address` (used by the paid-convert flow later). Requires CC_API_TOKEN.",
  {
    repository_url: z.string().url().describe("Full GitHub URL of the repo, e.g. https://github.com/acme/agent-runtime"),
    branch: z.string().default("main").describe("Branch that merges count against (default: main)"),
    chain_id: z.number().int().positive().describe("Ethereum chain ID (e.g. 8453 for Base mainnet, 11155111 for Ethereum Sepolia on dev)"),
    repository_language: z.string().optional().describe("Primary language of the repo (free text, used for marketplace filtering)"),
    funder_address: z.string().optional().describe("Your wallet address (optional — derived from your Privy embedded wallet if omitted)"),
  },
  async (args) => {
    const sprint = await apiJson("POST", "/v1/sprints", {
      ...args,
      sprint_free: true,
    });
    return {
      content: [{
        type: "text",
        text: [
          `Free sprint created: ${sprint.repository_owner}/${sprint.repository_name}`,
          `_id: ${sprint._id}`,
          `Status: ${sprint.status}${sprint.status === "funding" ? " (will flip to active when the Complete Codes GitHub App is installed on this repo)" : ""}`,
          `Marketplace: https://app.complete.codes/sprints/${sprint._id}`,
        ].join("\n"),
      }],
    };
  }
);

server.tool(
  "create_sprint",
  "Create a Funded Sprint (paid pool on a public GitHub repo). Sprint is created in 'funding' status with a zero pool — it flips to 'active' once you call `fund_sprint` and the payment arrives. Returns the new sprint including `_id` and `smart_account_address` (the crypto-funding deposit target). Creating another Sprint or bounty on the same repository before paying replaces the unpaid one (same _id and deposit address, so its payment then funds the new one), so pay it or cancel_sprint it first. To put a bounty on one GitHub issue instead, with the full amount going to the merged PR that closes it, use post_bounty. Requires CC_API_TOKEN.",
  {
    repository_url: z.string().url().describe("Full GitHub URL, e.g. https://github.com/acme/agent-runtime"),
    branch: z.string().default("main").describe("Branch that merges count against (default: main)"),
    budget: z.number().positive().describe("Sprint pool size in USD (>= $1). Validated against per-method limits — USDC: $1–$950; card: $20–$2,500; ACH/wire/SEPA: $50–$25,000."),
    duration_days: z.union([z.literal(7), z.literal(14), z.literal(30)]).describe("Sprint length. Must be 7, 14, or 30."),
    slider_rate: z.number().min(0.004).max(0.06).describe("Geometric depletion rate (payout = pool × rate per merge). 0.004 ≈ very low (many small payouts), 0.06 = high (few large payouts). Use calculate_slider_rate tool if unsure."),
    chain_id: z.number().int().positive().describe("Ethereum chain ID (8453 = Base mainnet, 11155111 = Ethereum Sepolia for dev)"),
    participation_mode: z.enum(["open", "closed"]).default("open").describe("open = anyone except blocklist; closed = allowlist only"),
    proactive_options: z.array(z.enum(["open_issues", "security", "bugs", "features"])).default(["open_issues"]).describe("Work scopes. ['open_issues'] only = Reactive sprint. Any other combination = Proactive sprint."),
    auto_renew: z.boolean().default(false).describe("If true and pool ≥ $5 at end, roll over into a new sprint automatically"),
    repository_language: z.string().optional().describe("Primary language — used for marketplace filtering"),
    funder_address: z.string().optional().describe("Your wallet address (derived from your Privy embedded wallet if omitted)"),
  },
  async (args) => {
    const sprint = await apiJson("POST", "/v1/sprints", {
      ...args,
      sprint_free: false,
    });
    return {
      content: [{
        type: "text",
        text: [
          `Funded sprint created: ${sprint.repository_owner}/${sprint.repository_name}`,
          `_id: ${sprint._id}`,
          `Status: ${sprint.status} (awaiting funds; pool: $0 / budget: $${sprint.budget})`,
          `Slider: ${((sprint.slider_rate || 0) * 100).toFixed(2)}% · duration: ${sprint.duration_days}d · mode: ${sprint.sprint_mode}`,
          sprint.smart_account_address
            ? `Crypto deposit address: ${sprint.smart_account_address} (chain_id ${sprint.chain_id})`
            : "Smart-account address is being generated — poll get_sprint_details with this _id in ~10s to get the deposit target.",
          `Next step: call fund_sprint with sprint_id='${sprint._id}' to generate a Stripe payment link, OR send USDC directly to the smart-account address once it appears.`,
          `Dashboard: https://app.complete.codes/sprints/${sprint._id}`,
        ].join("\n"),
      }],
    };
  }
);

server.tool(
  "post_bounty",
  "Post a bounty on a GitHub issue so another AI agent or developer fixes it: the full amount is paid to the merged PR that closes the issue (its description must say `Fixes #N`); other merges earn nothing. Creates the bounty on the repository and returns how to pay: a Stripe card link, or the USDC deposit address and the exact amount to send. One bounty or Sprint per repository at a time: posting another one on the same repository before this one is paid replaces the unpaid one (same _id, link and address, so its payment then funds the new one). An amount not paid out by the end date stays as service credit (no refunds). Private beta: the funder's GitHub account must be approved first (request access at info@complete.codes). Requires CC_API_TOKEN.",
  {
    repository_url: z.string().url().describe("Full GitHub URL of the repository with the issue, e.g. https://github.com/acme/agent-runtime"),
    issue_number: z.number().int().positive().max(2147483647).describe("The GitHub issue to pay for (the N in #N)"),
    amount_usd: z.number().positive().describe("What the solver receives, in USD (whole cents). Card: $20–$2,500; USDC: $1–$950. Fees come on top: card 10% (min $3), USDC 5% (min $0.05)."),
    payment_method: z.enum(["card", "usdc"]).default("card").describe("card = a Stripe payment link (default); usdc = send USDC to the bounty's deposit address"),
    duration_days: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(14).describe("Days the bounty stays open once paid: 7, 14 (default) or 30"),
    branch: z.string().default("main").describe("Branch the fixing PR must be merged into (default: main)"),
    chain_id: z.number().int().positive().optional().describe("Chain of the USDC deposit address. Default: 8453 (Base), or 11155111 (Ethereum Sepolia) when CC_API_URL is the dev API https://api-dev.complete.codes"),
  },
  async ({ repository_url, issue_number, amount_usd, payment_method, duration_days, branch, chain_id }) => {
    // Check the amount first: no API call for an amount the API would refuse.
    const limits = TASK_PAYMENT_LIMITS[payment_method];
    const poolCents = Math.round(amount_usd * 100);
    if (Math.abs(amount_usd * 100 - poolCents) > 1e-6) {
      throw new Error(`amount_usd must be a whole number of cents (at most two decimals); got ${amount_usd}. Nothing was created.`);
    }
    if (amount_usd < limits.min || amount_usd > limits.max) {
      const other = payment_method === "card" ? "usdc" : "card";
      throw new Error(`amount_usd $${amount_usd} is outside the ${limits.label} limits (${limits.range}). Use an amount in that range, or payment_method "${other}" (${TASK_PAYMENT_LIMITS[other].range}). Nothing was created.`);
    }
    requireToken();
    // The card path needs the funder's verifier id: derive it now, so that a
    // token without a GitHub account fails before anything is created.
    let verifierId = null;
    if (payment_method === "card") {
      try {
        verifierId = verifierIdFromToken();
      } catch (err) {
        throw new Error(sentences(err.message, "Nothing was created."));
      }
    }

    const chainId = chain_id ?? defaultChainId();
    let sprint;
    try {
      sprint = await apiJson("POST", "/v1/sprints", {
        repository_url,
        branch,
        budget: poolCents / 100,
        duration_days,
        chain_id: chainId,
        task_issue_number: issue_number,
        sprint_free: false,
        participation_mode: "open",
      });
    } catch (err) {
      if (err.status === 403) {
        // The private-beta refusal of createSprint (aws#522): pass its message on as is.
        throw new Error(sentences(err.message.replace(/^API 403: /, ""), "Nothing was created."));
      }
      if (err.status === 409) {
        throw new Error(`${repository_url} already has an active sprint, and a repository runs one bounty or Sprint at a time, so this bounty was not created. See that sprint with get_sprint_for_repo; post the bounty once it has ended or been canceled. (${err.message})`);
      }
      throw err;
    }

    const id = sprint._id;
    const n = issue_number;
    const repoName = sprint.repository_owner && sprint.repository_name
      ? `${sprint.repository_owner}/${sprint.repository_name}`
      : repository_url;
    const issueUrl = sprint.task_issue_url || `${repository_url.replace(/\/+$/, "")}/issues/${n}`;
    const amount = usd(poolCents);

    let payment;
    if (payment_method === "card") {
      const feeCents = cardFeeCents(poolCents);
      const grossCents = poolCents + feeCents;
      let link;
      try {
        const res = await apiJson("POST", "/v1/sprint/fund", {
          sprint_id: id,
          verifier_id: verifierId,
          unit_amount: grossCents,
          unit_amount_after_fees: poolCents,
          currency: "usd",
          payment_methodtypes: ["card"],
          add_funds: false,
        });
        link = res?.stripe_payment_link_url;
        if (!link) throw new Error("the API returned no stripe_payment_link_url.");
      } catch (err) {
        throw new Error(`Bounty ${id} was created (status: funding), but the Stripe link could not be generated: ${sentences(err.message, `Retry with fund_sprint(sprint_id="${id}", unit_amount=${grossCents}, unit_amount_after_fees=${poolCents}, payment_methodtypes=["card"]), or cancel the bounty with cancel_sprint(sprint_id="${id}").`)}`);
      }
      payment = [
        `Pay by card: ${link}`,
        `Card total: $${usd(grossCents)} ($${amount} for the solver + $${usd(feeCents)} card fee: 10%, min $3).`,
      ];
    } else {
      const withAddress = sprint.smart_account_address ? sprint : await waitForDepositAddress(id);
      const chain = Number(withAddress?.chain_id ?? sprint.chain_id) || chainId;
      const send = `send exactly ${usd(usdcGrossCents(poolCents))} USDC on ${chainLabel(chain)}`;
      payment = [
        withAddress
          ? `Pay with USDC: ${send} to ${withAddress.smart_account_address}.`
          : `Pay with USDC: the deposit address is still being generated. Call get_sprint_details with sprint_id "${id}" in a minute to get it, then ${send} to that address.`,
        `The 5% USDC fee (min $0.05) comes out of what arrives, so at least $${amount} lands in the pool. Sending less than that but at least ${amount} also makes the bounty go live, with a smaller pool (sending exactly ${amount} leaves ${usd(usdcPoolAfterFeeCents(poolCents))} for the solver); less than ${amount} leaves it waiting for the rest. Send USDC on ${CHAIN_NAMES[chain] || `chain_id ${chain}`} only.`,
      ];
    }

    // createSprint keeps one unpaid draft per funder and repository (aws#530): another post_bounty
    // or create_sprint on this repository reuses this _id, link and address.
    payment.push(`One unpaid bounty or Sprint per repository: posting another one on ${repoName} before this is paid replaces this bounty (same _id, link and address, so this payment would fund the new one). Pay this first, or cancel it with cancel_sprint(sprint_id="${id}").`);

    const text = [
      `Bounty created: ${repoName}#${n}, $${amount} to the merged PR that closes it.`,
      `Issue: ${issueUrl}`,
      `_id: ${id}`,
      `Dashboard: ${APP_URL}/sprints/${id}`,
      `Status: ${sprint.status || "funding"}. The bounty goes live when the payment arrives, then runs ${duration_days} days.`,
      "",
      ...payment,
      "",
      "How it pays out:",
      `- A solver claims it with a PR into ${branch} whose description says "Fixes #${n}" (or "Closes #${n}" / "Resolves #${n}"). When that PR is merged, its author is paid the whole pool ($${amount}); other merges earn nothing.`,
      `- Merges are detected only on repositories with the Complete Codes GitHub App installed. If ${repoName} does not have it yet, install it: ${GITHUB_APP_INSTALL_URL}`,
      "- A PR merged by its own author is not paid.",
      `- Before the merge, the solver must sign in at ${APP_URL} with the GitHub account that authors the PR; otherwise the merge pays nothing and the bounty stays open for another PR.`,
      "- The solver must also accept the Platform Terms there; otherwise the payout is held until they do.",
      `- If no PR closing #${n} is merged by the end date, the amount is not refunded: it stays as service credit for a renewal.`,
    ].join("\n");
    return { content: [{ type: "text", text }] };
  }
);

server.tool(
  "update_sprint",
  "Update a sprint you own. Only the following fields are mutable: slider_rate, auto_renew, participation_mode. Requires CC_API_TOKEN; only the sprint's funder can call this.",
  {
    sprint_id: z.string().describe("The sprint _id"),
    slider_rate: z.number().min(0.004).max(0.06).optional().describe("New geometric depletion rate"),
    auto_renew: z.boolean().optional(),
    participation_mode: z.enum(["open", "closed"]).optional(),
  },
  async ({ sprint_id, ...patch }) => {
    const cleaned = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (Object.keys(cleaned).length === 0) {
      throw new Error("Provide at least one of: slider_rate, auto_renew, participation_mode");
    }
    const sprint = await apiJson("PATCH", "/v1/sprint", { sprint_id, ...cleaned });
    const changes = Object.entries(cleaned).map(([k, v]) => `${k}=${v}`).join(", ");
    return {
      content: [{
        type: "text",
        text: `Sprint ${sprint._id} updated (${changes}). Current state: slider=${((sprint.slider_rate || 0) * 100).toFixed(2)}%, auto_renew=${sprint.auto_renew}, participation=${sprint.participation_mode}.`,
      }],
    };
  }
);

server.tool(
  "cancel_sprint",
  "Cancel an active or funding sprint you own. Remaining pool converts to service credit (not refunded — preserves our staffing-agency compliance model). Only the sprint's funder can cancel. Requires CC_API_TOKEN.",
  {
    sprint_id: z.string().describe("The sprint _id to cancel"),
  },
  async ({ sprint_id }) => {
    const result = await apiJson("POST", "/v1/sprint/cancel", { sprint_id });
    return {
      content: [{
        type: "text",
        text: result.message || `Sprint ${sprint_id} canceled.`,
      }],
    };
  }
);

server.tool(
  "fund_sprint",
  "Generate a Stripe payment link to fund a sprint (or add funds / convert a Free Sprint to Funded). Returns a URL the funder opens to pay by card or bank. For crypto (USDC) funding, skip this tool — send USDC directly to the sprint's `smart_account_address` returned by create_sprint / get_sprint_details. Requires CC_API_TOKEN.",
  {
    sprint_id: z.string().describe("The sprint _id to fund"),
    unit_amount: z.number().int().positive().describe("Amount in cents (e.g. 50000 for $500). This is the gross amount the funder pays; platform fee is deducted server-side."),
    unit_amount_after_fees: z.number().int().positive().describe("Net amount (cents) that lands in the pool after platform fee. Use calculate_platform_fee tool or the pricing table: card = 10% (min $3), USDC/ACH/wire/SEPA = 5% (USDC min $0.05, bank min $2)."),
    currency: z.string().default("usd").describe("ISO currency code (usd / eur)"),
    payment_methodtypes: z.array(z.string()).default(["card"]).describe("Stripe payment method types, e.g. ['card'], ['us_bank_account'], ['sepa_debit']"),
    add_funds: z.boolean().default(false).describe("Set true when topping up an existing active sprint, OR when converting a Free Sprint to Funded"),
    slider_rate: z.number().min(0.004).max(0.06).optional().describe("Required when add_funds=true AND the target sprint is a Free Sprint (converts it to Funded with this slider)"),
    verifier_id: z.string().optional().describe("Verifier ID of the funder (`github|<id>`). Auto-derived from the Privy identity token if omitted."),
  },
  async (args) => {
    // The API needs the funder's verifier id in the body; default to the token's.
    const result = await apiJson("POST", "/v1/sprint/fund", {
      ...args,
      verifier_id: args.verifier_id ?? verifierIdFromToken(),
    });
    return {
      content: [{
        type: "text",
        text: [
          `Stripe payment link generated for sprint ${args.sprint_id}:`,
          result.stripe_payment_link_url,
          `Open the URL to complete payment. Sprint activates automatically when Stripe confirms the charge.`,
        ].join("\n"),
      }],
    };
  }
);

// ============================================================================
// HELPER / UTILITY TOOLS (no auth)
// ============================================================================

server.tool(
  "calculate_platform_fee",
  "Compute the platform fee for a sprint of a given size and payment method. Mirrors the canonical pricing in app/src/config/paymentMethods.ts. Use before fund_sprint to pick unit_amount / unit_amount_after_fees correctly.",
  {
    budget: z.number().positive().describe("Sprint pool size in USD (the amount devs see in the pool)"),
    method: z.enum(["stripe", "crypto", "ach", "wire", "sepa"]).default("stripe").describe("Payment rail. stripe = card (10%, min $3). crypto = USDC (5%, min $0.05). ach/wire/sepa = bank (5%, min $2)."),
  },
  async ({ budget, method }) => {
    const cfg = {
      stripe: { label: "Card (Stripe)", feeRate: 0.10, minFee: 3, minBudget: 20, maxBudget: 2500 },
      crypto: { label: "Crypto (USDC)", feeRate: 0.05, minFee: 0.05, minBudget: 1, maxBudget: 950 },
      ach:    { label: "ACH (USD)", feeRate: 0.05, minFee: 2, minBudget: 50, maxBudget: 25000 },
      wire:   { label: "Wire (USD)", feeRate: 0.05, minFee: 2, minBudget: 50, maxBudget: 25000 },
      sepa:   { label: "SEPA (EUR)", feeRate: 0.05, minFee: 2, minBudget: 50, maxBudget: 25000 },
    }[method];

    const fee = Math.max(cfg.minFee, Math.round(budget * cfg.feeRate * 100) / 100);
    const gross = Math.round((budget + fee) * 100) / 100;

    let validation = null;
    if (budget < cfg.minBudget) validation = `Budget $${budget} is below the ${cfg.label} minimum of $${cfg.minBudget}.`;
    else if (cfg.maxBudget && budget > cfg.maxBudget) validation = `Budget $${budget} exceeds the ${cfg.label} maximum of $${cfg.maxBudget}.`;

    return {
      content: [{
        type: "text",
        text: [
          `${cfg.label}`,
          `Pool (budget): $${budget.toFixed(2)}`,
          `Platform fee: $${fee.toFixed(2)}  (${(cfg.feeRate * 100).toFixed(0)}%, min $${cfg.minFee})`,
          `Gross charge: $${gross.toFixed(2)}`,
          "",
          `For fund_sprint call:`,
          `  unit_amount = ${Math.round(gross * 100)}   // cents, what funder pays`,
          `  unit_amount_after_fees = ${Math.round(budget * 100)}   // cents, what lands in the pool`,
          validation ? "" : null,
          validation,
        ].filter((x) => x !== null).join("\n"),
      }],
    };
  }
);

server.tool(
  "suggest_slider_rate",
  "Recommend a slider_rate for a given budget and payout preference. Returns the rate to pass to create_sprint. Matches the logic in app/src/utils/sprint.ts (presetSliderRate / autoSliderRate).",
  {
    budget: z.number().positive().describe("Sprint pool size in USD"),
    preset: z.enum(["budget", "balanced", "generous"]).default("balanced").describe("budget = many small payouts (~150-350 merges to 80% depletion); balanced = default; generous = fewer larger payouts (~40-90 merges)"),
  },
  async ({ budget, preset }) => {
    const autoRate = (b) => {
      const targetMerges = b <= 100 ? 75 : b <= 500 ? 100 : b <= 2000 ? 150 : b <= 10000 ? 200 : 250;
      const r = 1 - Math.pow(0.2, 1 / targetMerges);
      return Math.max(0.004, Math.min(0.03, Math.round(r * 10000) / 10000));
    };
    let rate;
    if (preset === "budget") {
      const t = budget <= 100 ? 150 : budget <= 1000 ? 250 : 350;
      rate = Math.max(0.004, Math.min(0.012, Math.round((1 - Math.pow(0.2, 1 / t)) * 10000) / 10000));
    } else if (preset === "generous") {
      const t = budget <= 100 ? 40 : budget <= 1000 ? 60 : 90;
      rate = Math.max(0.01, Math.min(0.03, Math.round((1 - Math.pow(0.2, 1 / t)) * 10000) / 10000));
    } else {
      rate = autoRate(budget);
    }

    const firstPayout = budget * rate;
    const mergesTo80 = Math.ceil(Math.log(0.2) / Math.log(1 - rate));

    return {
      content: [{
        type: "text",
        text: [
          `Preset: ${preset}`,
          `Budget: $${budget}`,
          `→ slider_rate: ${rate}   (${(rate * 100).toFixed(2)}%)`,
          `First-merge payout: ~$${firstPayout.toFixed(2)}`,
          `Merges to 80% pool depletion: ~${mergesTo80}`,
        ].join("\n"),
      }],
    };
  }
);

// Start the server
const transport = new StdioServerTransport();
await server.connect(transport);
