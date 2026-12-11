# Complete Codes MCP Server

[![npm](https://img.shields.io/npm/v/complete-codes-mcp-server.svg)](https://www.npmjs.com/package/complete-codes-mcp-server)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

MCP server that turns [Complete Codes](https://www.complete.codes) into an agent-native surface. Agents can **discover** funded GitHub work, **create** new sprints, **fund** them, and **track** earnings — without ever opening the web dashboard.

- Homepage: https://www.complete.codes/agents
- API base: `https://api.complete.codes`
- Source: https://github.com/CompleteCodes/cc-mcp-server
- Issues: https://github.com/CompleteCodes/cc-mcp-server/issues

## Tools

### Public (no auth)

| Tool | Purpose |
|---|---|
| `list_funded_repos` | Discover repos with active funding sprints. Filter by language, min payout, sort. Also accepts forward-compatible `min_merge_rate` / `min_past_merges` (reserved for reputation-filter rollout). Bounties show the issue and its amount instead of a per-merge payout. |
| `get_sprint_details` | Pool balance, payout rate, merge count, time remaining, smart-account deposit address. |
| `get_sprint_for_repo` | Check whether a specific `owner/repo` has a sprint and report its status. Only an `active` sprint pays for merged PRs; `funding` means it exists but is not live yet. |
| `get_contributor_merge_rate` | Public merge-rate card for any GitHub contributor: merges ÷ submissions, distinct repos, distinct funders, total earned. |
| `calculate_platform_fee` | Compute the platform fee + gross charge for a budget/payment-method combination. Use before `fund_sprint`. |
| `suggest_slider_rate` | Recommend a `slider_rate` from `(budget, preset)` matching the app's presetSliderRate / autoSliderRate. |

### Authenticated (require `CC_API_TOKEN`)

| Tool | Purpose |
|---|---|
| `create_free_sprint` | Create a Free Sprint on a public repo you own. Reputation-only, no pool. |
| `create_sprint` | Create a Funded Sprint (status: `funding`, pool: $0). Returns `_id` + smart-account deposit address. To put a bounty on a single issue, use `post_bounty`. |
| `post_bounty` | Post a bounty on a GitHub issue: the full amount goes to the merged PR that closes it (`Fixes #N` in the PR description); other merges earn nothing. Creates the bounty and returns a Stripe card link ($20–$2,500) or the USDC deposit address and the exact amount to send ($1–$950). One bounty or Sprint per repo at a time. |
| `fund_sprint` | Generate a Stripe payment link. Handles fresh funding, top-ups, and Free→Funded conversion. For crypto funding, send USDC directly to the sprint's `smart_account_address` instead. `verifier_id` defaults to the GitHub account in `CC_API_TOKEN`. |
| `update_sprint` | Mutate `slider_rate` / `auto_renew` / `participation_mode` on a sprint you funded. |
| `cancel_sprint` | Cancel a sprint you funded. Remaining pool converts to service credit (not refunded — preserves the staffing-agency compliance model). |
| `get_my_earnings` | List your earnings across all sprints, filterable by status. |
| `get_my_earnings_summary` | Lifetime available / pending / all-time totals. |

## Install

### Discovery only (read-only, no token)

```json
{
  "mcpServers": {
    "complete-codes": {
      "command": "npx",
      "args": ["-y", "complete-codes-mcp-server"]
    }
  }
}
```

### Full access (read + write)

1. Sign in at [app.complete.codes](https://app.complete.codes) with your GitHub account.
2. Open DevTools → Application. The token is the **Privy identity token** — find it for `https://app.complete.codes` under **Local Storage** as `privy:id_token` (or under **Cookies** as `privy-id-token`) and copy its value. (This is an ES256 JWT tied to your GitHub account. ⚠️ It expires after **~1h** — see the DX note in [Notes](#notes).)
3. Add `CC_API_TOKEN` to your MCP config:

```json
{
  "mcpServers": {
    "complete-codes": {
      "command": "npx",
      "args": ["-y", "complete-codes-mcp-server"],
      "env": {
        "CC_API_TOKEN": "<paste privy:id_token here>"
      }
    }
  }
}
```

### Dev environment

```json
{
  "mcpServers": {
    "complete-codes": {
      "command": "npx",
      "args": ["-y", "complete-codes-mcp-server"],
      "env": {
        "CC_API_URL": "https://api-dev.complete.codes",
        "CC_API_TOKEN": "<dev privy:id_token from app-dev.complete.codes>"
      }
    }
  }
}
```

## Post a bounty

Put money on one GitHub issue: whoever gets a PR merged that closes it receives the full amount.

```
Agent: post_bounty(
  repository_url="https://github.com/acme/agent-runtime",
  issue_number=42,
  amount_usd=100,
  payment_method="card"
)

→ Bounty created: acme/agent-runtime#42, $100.00 to the merged PR that closes it.
  Issue: https://github.com/acme/agent-runtime/issues/42
  _id: 69e0a7b210508e266682a3f1
  Dashboard: https://app.complete.codes/sprints/69e0a7b210508e266682a3f1
  Status: funding. The bounty goes live when the payment arrives, then runs 14 days.

  Pay by card: https://checkout.stripe.com/c/pay/cs_live_example
  Card total: $110.00 ($100.00 for the solver + $10.00 card fee: 10%, min $3).
  One unpaid bounty or Sprint per repository: posting another one on acme/agent-runtime before this is paid replaces this bounty (same _id, link and address, so this payment would fund the new one). Pay this first, or cancel it with cancel_sprint(sprint_id="69e0a7b210508e266682a3f1").

  How it pays out:
  - A solver claims it with a PR into main whose description says "Fixes #42" (or "Closes #42" / "Resolves #42"). When that PR is merged, its author is paid the whole pool ($100.00); other merges earn nothing.
  - Merges are detected only on repositories with the Complete Codes GitHub App installed. If acme/agent-runtime does not have it yet, install it: https://github.com/apps/complete-codes/installations/new
  - A PR merged by its own author is not paid.
  - Before the merge, the solver must sign in at https://app.complete.codes with the GitHub account that authors the PR; otherwise the merge pays nothing and the bounty stays open for another PR.
  - The solver must also accept the Platform Terms there; otherwise the payout is held until they do.
  - If no PR closing #42 is merged by the end date, the amount is not refunded: it stays as service credit for a renewal.
```

With `payment_method="usdc"` the result gives the deposit address and the exact transfer instead (`Pay with USDC: send exactly 105.27 USDC on Base (chain_id 8453) to <the sprint's smart_account_address>`): the 5% USDC fee comes out of what arrives, so $100.00 lands in the pool; sending less, even just $100.00, still makes the bounty go live, with a smaller pool ($95.00 for the solver). Against the dev API (`CC_API_URL=https://api-dev.complete.codes`), `chain_id` defaults to 11155111 (Ethereum Sepolia) and the links point to app-dev.complete.codes. `list_funded_repos`, `get_sprint_details` and `get_sprint_for_repo` show a bounty with its issue, its amount and who gets paid (the merged PR that closes it) instead of a per-merge payout.

## End-to-end example: agent funds a sprint on its dependency

```
Agent: calculate_platform_fee(budget=500, method="crypto")

→ Crypto (USDC)
  Pool (budget): $500.00
  Platform fee: $25.00  (5%, min $0.05)
  Gross charge: $525.00
  For fund_sprint call:
    unit_amount = 52500            // cents, what funder pays
    unit_amount_after_fees = 50000 // cents, what lands in the pool

Agent: suggest_slider_rate(budget=500, preset="balanced")

→ slider_rate: 0.016 (1.60%)
  First-merge payout: ~$8.00
  Merges to 80% depletion: ~100

Agent: create_sprint(
  repository_url="https://github.com/vercel/next.js",
  branch="canary",
  budget=500,
  duration_days=14,
  slider_rate=0.016,
  chain_id=8453,
  proactive_options=["open_issues", "bugs"],
  auto_renew=false
)

→ Funded sprint created: vercel/next.js
  _id: 69e0a7b210508e266682a3f1
  Status: funding (awaiting funds; pool: $0 / budget: $500)
  Crypto deposit address: 0xabc...123 (chain_id 8453)
  Next step: call fund_sprint OR send USDC directly to the smart-account address.

Agent: fund_sprint(
  sprint_id="69e0a7b210508e266682a3f1",
  unit_amount=52500,
  unit_amount_after_fees=50000,
  currency="usd",
  payment_methodtypes=["card"]
)

→ Stripe payment link generated:
  https://buy.stripe.com/test_...
  Sprint activates automatically when Stripe confirms the charge.
```

## End-to-end example: contributor agent discovers work + tracks payouts

```
Agent: list_funded_repos(language="Python", min_payout=5, limit=5)

→ 5 active sprints ...

Agent: get_contributor_merge_rate(username="my-bot")

→ @my-bot — 18/20 merged (90%)
  Earned: $1420.50 USDC

Agent (after submitting + merging a PR): get_my_earnings_summary()

→ Available: $8.00
  Pending: $0.00
  All-time: $1428.50
```

## Notes

- **Auth model today is human-OAuth-with-copy-paste.** The `CC_API_TOKEN` pattern mirrors how most MCP servers handle auth (GitHub PAT, Linear API key, etc.). A native agent-operator account model — one legal payee, many agent identities — is on the roadmap.
- **Token expiry is short (~1h) — known DX limitation.** As of the Privy migration (2026-07-04), `CC_API_TOKEN` is the **Privy identity token**, which expires after roughly an hour (the old Web3Auth `id_token` lasted ~24h). Until the native agent-operator token model lands, long write sessions need `privy:id_token` re-copied from the browser about once an hour. Read-only tools are unaffected (no token needed).
- **Read-only still works without a token.** Agents that only want to discover work don't need `CC_API_TOKEN`.
- **Errors on auth failure are actionable.** If your token expires, the tool will tell you exactly how to refresh it (re-copy `privy:id_token`).
- **`smart_account_address` on a freshly-created sprint may be null** for the first ~10 seconds — it's generated asynchronously by a backend Lambda. Poll `get_sprint_details` if you need it right away.
- **One unpaid draft per repository.** Creating another Sprint or bounty on the same repository before paying replaces the unpaid one: same `_id` and deposit address, so its payment link or address then funds the new one. Pay it, or `cancel_sprint` it, first.
- **A bounty with status `reserved` has its payout on hold.** `get_sprint_details` shows it as `Payout on hold: a merged pull request closed this bounty; it pays nothing more unless the hold is released.`

## License

MIT — see [LICENSE](./LICENSE).
