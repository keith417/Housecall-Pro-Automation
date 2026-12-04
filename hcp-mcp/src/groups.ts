/**
 * Tool groups. Each deployed connector serves only the groups listed in its TOOL_GROUPS var
 * (comma-separated), so Jobs, Estimates and Price book run as separate Workers from one codebase.
 * With TOOL_GROUPS unset, every tool is served (the original all-in-one hcp-mcp connector).
 *
 * Every tool must appear here exactly once; buildServer throws on an unlisted tool.
 */
export const GROUPS = {
  jobs: [
    'list_jobs', 'get_job', 'create_job', 'schedule_job', 'unschedule_job', 'dispatch_job',
    'lock_job', 'lock_jobs_in_range', 'convert_lead',
    'list_job_appointments', 'create_job_appointment', 'update_job_appointment', 'delete_job_appointment',
    'list_job_line_items', 'add_job_line_item', 'update_job_line_item', 'delete_job_line_item',
    'bulk_update_job_line_items', 'list_job_input_materials', 'bulk_update_job_input_materials',
    'add_job_note', 'delete_job_note', 'add_job_tag', 'remove_job_tag', 'add_job_link', 'add_job_attachment',
    'list_job_checklists', 'list_job_invoices',
  ],
  estimates: [
    'list_estimates', 'get_estimate', 'create_estimate', 'add_estimate_option', 'schedule_estimate',
    'approve_estimate_options', 'decline_estimate_options',
    'list_estimate_option_line_items', 'bulk_update_estimate_option_line_items',
    'add_estimate_option_note', 'delete_estimate_option_note', 'add_estimate_option_link',
    'add_estimate_option_attachment', 'list_estimate_checklists',
  ],
  customers: [
    'search_customers', 'get_customer', 'create_customer', 'update_customer',
    'list_customer_addresses', 'add_customer_address',
  ],
  /** Changes to company setup: job types and tags. */
  pricebook: ['create_job_type', 'rename_job_type', 'create_tag'],
  /** Read-only reference data that jobs, estimates and the price book all need. */
  lookups: [
    'list_price_forms', 'get_price_form', 'list_price_book_services', 'list_job_types', 'list_tags',
    'list_lead_sources', 'list_employees', 'get_booking_windows', 'get_schedule_settings', 'get_company', 'hcp_get',
  ],
} as const;

export type Group = keyof typeof GROUPS;

const groupOf = new Map<string, Group>();
for (const [g, names] of Object.entries(GROUPS) as [Group, readonly string[]][]) {
  for (const n of names) {
    if (groupOf.has(n)) throw new Error(`Tool ${n} is listed in two groups`);
    groupOf.set(n, g);
  }
}

/** Parse TOOL_GROUPS. Returns undefined (serve everything) when unset or empty. */
export function parseGroups(value: string | undefined): Set<Group> | undefined {
  const parts = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  for (const p of parts) if (!(p in GROUPS)) throw new Error(`Unknown tool group "${p}" in TOOL_GROUPS`);
  return new Set(parts as Group[]);
}

/** Whether a tool is served for the given groups. Throws for a tool missing from GROUPS. */
export function isServed(tool: string, groups: Set<Group> | undefined): boolean {
  const g = groupOf.get(tool);
  if (!g) throw new Error(`Tool ${tool} is not assigned to a group in src/groups.ts`);
  return !groups || groups.has(g);
}
