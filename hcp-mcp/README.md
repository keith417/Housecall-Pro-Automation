# Housecall Pro MCP connector

A remote MCP server that lets Claude work with the [Housecall Pro public API](https://docs.housecallpro.com/docs/housecall-public-api).
It runs on Cloudflare Workers (free plan is enough) and is protected with OAuth: when you add it to Claude,
you sign in on this server's own page with an owner password that only you know.

## Tools

| Area | Tools |
| --- | --- |
| Customers | `search_customers`, `get_customer`, `create_customer`, `update_customer`, `list_customer_addresses`, `add_customer_address` |
| Jobs | `list_jobs`, `get_job`, `create_job`, `schedule_job`, `unschedule_job`, `dispatch_job`, `lock_job`, `lock_jobs_in_range`, `convert_lead` |
| Job appointments | `list_job_appointments`, `create_job_appointment`, `update_job_appointment`, `delete_job_appointment` |
| Job line items & materials | `list_job_line_items`, `add_job_line_item`, `update_job_line_item`, `delete_job_line_item`, `bulk_update_job_line_items`, `list_job_input_materials`, `bulk_update_job_input_materials` |
| Job notes, tags, files | `add_job_note`, `delete_job_note`, `add_job_tag`, `remove_job_tag`, `create_tag`, `add_job_link`, `add_job_attachment`, `list_job_checklists` |
| Job invoices | `list_job_invoices` |
| Estimates | `list_estimates`, `get_estimate`, `create_estimate`, `add_estimate_option`, `schedule_estimate`, `approve_estimate_options`, `decline_estimate_options` |
| Estimate line items | `list_estimate_option_line_items`, `bulk_update_estimate_option_line_items` |
| Estimate notes, files | `add_estimate_option_note`, `delete_estimate_option_note`, `add_estimate_option_link`, `add_estimate_option_attachment`, `list_estimate_checklists` |
| Templates & reference | `list_price_forms`, `get_price_form`, `list_price_book_services`, `list_job_types`, `create_job_type`, `rename_job_type`, `list_employees`, `get_booking_windows`, `get_schedule_settings`, `list_lead_sources`, `list_tags`, `get_company` |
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
- `bulk_update_job_line_items` **removes** line items not in the list unless `append` is true.
- The public API has no endpoint to edit a job's description/fields after creation or to delete a job.
- `add_job_link` is refused with a company API key (401 "Application not found"; tested). `lock_job` and
  `lock_jobs_in_range` are documented as application/OAuth-key only too. `list_job_checklists` works with a company key.
- `add_job_attachment` takes base64 content or a public https URL (max 20 MB).
- Estimate notes, links, attachments and line items live on an **option**, not the estimate; option IDs come from `get_estimate`.
- `add_estimate_option_link` is refused with a company API key too (401 "Application not found"; tested). Option notes,
  attachments and `list_estimate_checklists` work with a company key (tested).
- `bulk_update_estimate_option_line_items` has no `append` flag in the API; send every line item the option should keep.
- Housecall Pro's create-estimate endpoint ignores line-item `kind` and `taxable` (tested); `create_estimate` re-applies them
  with a bulk update right after creating, so discounts and taxes come out right.
- `approve_estimate_options` may create a job if "Automatically copy an approved estimate to a new job" is on.
- The public API has no endpoint to edit or delete an estimate, its options' names, or single estimate line items, and none for estimate tags.

## Separate connectors

The same code can run as three independent connectors, so Claude only switches on what a task needs.
Each is its own Worker with its own URL, set up from the `env` section of `wrangler.jsonc`. The
`TOOL_GROUPS` var picks the tools (groups are defined in `src/groups.ts`).

| Connector | Worker | `TOOL_GROUPS` | Tools |
| --- | --- | --- | --- |
| HCP Jobs | `hcp-jobs` | `jobs,customers,lookups` | 45 |
| HCP Estimates | `hcp-estimates` | `estimates,customers,lookups` | 31 |
| HCP Price book | `hcp-pricebook` | `pricebook,lookups` | 14 |

- `customers` (6 tools) is in both Jobs and Estimates.
- `lookups` (11 read-only tools: price forms, price book services, job types, tags, lead sources, employees,
  booking windows, schedule settings, company, `hcp_get`) is in all three.
- `pricebook` holds the setup changes: `create_job_type`, `rename_job_type`, `create_tag`.
- The top-level config (no `TOOL_GROUPS`) is still the all-in-one `hcp-mcp` connector with all 62 tools.
- All three share the `OAUTH_KV` namespace and the Housecall Pro API key (and so its rate limit).

A new tool must be added to a group in `src/groups.ts`, or the server refuses to start.

Deploy and set secrets on each one (secrets are per Worker):

```sh
npm run deploy:jobs        # also deploy:estimates, deploy:pricebook, or deploy:all
npx wrangler secret put HCP_API_KEY --env jobs
npx wrangler secret put OWNER_PASSWORD --env jobs
```

Then add each URL in Claude as its own custom connector, for example
`https://hcp-jobs.<your-subdomain>.workers.dev/mcp` named `HCP Jobs`.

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
