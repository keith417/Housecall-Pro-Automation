# Housecall Pro MCP connector

A remote MCP server that lets Claude work with the [Housecall Pro public API](https://docs.housecallpro.com/docs/housecall-public-api).
It runs on Cloudflare Workers (free plan is enough) and is protected with OAuth: when you add it to Claude,
you sign in on this server's own page with an owner password that only you know.

## Tools

| Area | Tools |
| --- | --- |
| Customers | `search_customers`, `get_customer`, `create_customer`, `update_customer`, `list_customer_addresses`, `add_customer_address` |
| Jobs | `list_jobs`, `get_job`, `create_job`, `schedule_job`, `unschedule_job`, `dispatch_job`, `list_job_appointments`, `create_job_appointment`, `update_job_appointment`, `list_job_line_items`, `add_job_line_item`, `add_job_note` |
| Estimates | `list_estimates`, `get_estimate`, `create_estimate`, `add_estimate_option`, `schedule_estimate`, `list_estimate_option_line_items` |
| Templates & reference | `list_price_forms`, `get_price_form`, `list_price_book_services`, `list_job_types`, `list_employees`, `get_booking_windows`, `get_schedule_settings`, `list_lead_sources`, `list_tags`, `get_company` |
| Other | `hcp_get` (read-only GET of any other public API path) |

### About templates

Housecall Pro's public API has **no endpoint for the in-app job or estimate templates**. The closest
it supports, and what this connector uses, is the **price book**:

- **Price forms** (`list_price_forms` / `get_price_form`): reusable, priced service templates. Pass one as a
  line item's `pricing_form` in `create_job` or `create_estimate` and Housecall Pro calculates the price.
- **Price book services** (`list_price_book_services`) and **job types** (`list_job_types`).

If Housecall Pro adds a templates endpoint, it can be added to `src/tools.ts`.

### Notes

- Money is in **cents** (`15000` = $150.00).
- Give times with a UTC offset (`2026-12-08T09:00:00-05:00`); a time without one is treated as UTC.
- Estimates are scheduled **per option** (`schedule_estimate` takes an `option_id` from `get_estimate`).
- Jobs with several appointments are rescheduled with `update_job_appointment`, not `schedule_job`.

## Secrets

Set these on the Worker (Cloudflare dashboard → Workers & Pages → `hcp-mcp` → Settings → Variables and Secrets → Add → type **Secret**):

| Name | Value |
| --- | --- |
| `HCP_API_KEY` | Your Housecall Pro API key (Housecall Pro → App Store → API, MAX plan) |
| `OWNER_PASSWORD` | A password of 12+ characters. You type it once when connecting Claude. |

Optional var `ALLOWED_REDIRECT_HOSTS` (default `claude.ai,claude.com`) limits where sign-in can send tokens.

## Deploy

```sh
npm install
npx wrangler login                      # or set CLOUDFLARE_API_TOKEN
npx wrangler kv namespace create OAUTH_KV   # put the id in wrangler.jsonc
npx wrangler deploy
npx wrangler secret put HCP_API_KEY
npx wrangler secret put OWNER_PASSWORD
```

## Add to Claude

1. Claude → Settings → Connectors → **Add custom connector**.
2. Name: `Housecall Pro`; URL: `https://hcp-mcp.<your-subdomain>.workers.dev/mcp`. Leave the advanced OAuth fields empty.
3. Click **Connect**; a sign-in page from your Worker opens. Enter your owner password and click **Allow**.
4. In a chat, enable the connector from the tools menu.

## Security

- Every `/mcp` request needs an OAuth access token issued by this Worker; tokens are issued only after the owner password is entered.
- Wrong passwords are rate-limited (8 per IP and 30 total per 15 minutes).
- Tokens go only to the hosts in `ALLOWED_REDIRECT_HOSTS`.
- To cut off access: change `OWNER_PASSWORD` and delete the keys in the `OAUTH_KV` namespace (or remove the connector in Claude).
  Rotating `HCP_API_KEY` in Housecall Pro also stops all API access.

## Local development

```sh
printf 'HCP_API_KEY=...\nOWNER_PASSWORD=...\n' > .dev.vars
npx wrangler dev --local-protocol https
```
