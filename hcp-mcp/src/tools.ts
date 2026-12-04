import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HcpClient, HcpError, compact } from './hcp';
import { type Group, isServed } from './groups';

// ---------- shared schemas ----------

const id = (what: string) => z.string().min(1).describe(`${what} ID`);
const page = z.number().int().min(1).optional().describe('Page number (starts at 1)');
const pageSize = z.number().int().min(1).max(100).optional().describe('Results per page (default 10, max 100)');
const sortDirection = z.enum(['asc', 'desc']).optional();

const TIME_HELP =
  'ISO-8601 date-time. Include the UTC offset for the business time zone, e.g. 2026-12-08T09:00:00-05:00; ' +
  'a time without an offset is treated by Housecall Pro as UTC.';

const addressInput = z.object({
  street: z.string(),
  street_line_2: z.string().optional(),
  city: z.string(),
  state: z.string().describe('State/province, e.g. "TX"'),
  zip: z.string(),
  country: z.string().optional().describe('Country, defaults to "US"'),
});

const priceFormInput = z
  .object({
    id: z.string().describe('Price form ID (pbpf_...) from list_price_forms / get_price_form'),
    fields: z
      .array(
        z.object({
          id: z.string().describe('Price form field ID (pbpff_...)'),
          value: z.number().optional().describe('Numeric value for quantity-style fields'),
          options: z
            .array(z.object({ id: z.string().describe('Field option ID (pbpffo_...)') }))
            .optional()
            .describe('Selected options for choice-style fields'),
        }),
      )
      .optional(),
  })
  .describe('Build this line item from a price book price form (template). unit_price is then calculated by Housecall Pro.');

const lineItemInput = z.object({
  name: z.string(),
  description: z.string().optional(),
  unit_price: z.number().optional().describe('Selling price per unit in CENTS (e.g. 15000 = $150.00)'),
  unit_cost: z.number().optional().describe('Cost per unit in CENTS, for job costing'),
  quantity: z.number().optional().describe('Quantity (up to 2 decimals), default 1'),
  kind: z.enum(['labor', 'materials', 'fixed discount', 'percent discount']).optional(),
  taxable: z.boolean().optional(),
  pricing_form: priceFormInput.optional(),
});

const jobLineItemFields = {
  name: z.string(),
  description: z.string().optional(),
  unit_price: z.number().optional().describe('Price per unit in CENTS'),
  unit_cost: z.number().optional().describe('Cost per unit in CENTS'),
  quantity: z.number().optional(),
  kind: z.enum(['materials', 'labor', 'fixed gratuity', 'fixed discount', 'percent discount']).optional(),
  taxable: z.boolean().optional(),
  service_item_id: z.string().optional().describe('Price book service/material ID this line is based on'),
  service_item_type: z.enum(['market_place', 'organizational', 'pricebook_material']).optional(),
};

const scheduleFields = {
  start_time: z.string().describe(`Start. ${TIME_HELP}`),
  end_time: z.string().optional().describe(`End. ${TIME_HELP}`),
  arrival_window_in_minutes: z.number().int().min(0).optional().describe('Arrival window length in minutes (0 = exact time)'),
  employee_ids: z.array(z.string()).optional().describe('Employees to dispatch (from list_employees)'),
  notify_customer: z.boolean().optional().describe('Send the customer a schedule notification (default false)'),
  notify_employees: z.boolean().optional().describe('Notify the assigned employees (default false)'),
};

// ---------- helpers ----------

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const msg =
    err instanceof HcpError
      ? `Housecall Pro returned HTTP ${err.status} for ${err.path}.\n${err.body.slice(0, 4000)}`
      : err instanceof Error
        ? err.message
        : String(err);
  return { isError: true, content: [{ type: 'text' as const, text: msg }] };
}

type Handler<A> = (args: A) => Promise<unknown>;
function wrap<A>(fn: Handler<A>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;
const UPDATE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Turn tool input (base64 or a public https URL) into a Blob for a multipart upload. */
async function loadFile(f: { content_base64?: string; source_url?: string; content_type?: string }): Promise<Blob> {
  if (!!f.content_base64 === !!f.source_url) throw new Error('Give exactly one of content_base64 or source_url.');
  if (f.content_base64) {
    const bin = atob(f.content_base64.replace(/^data:[^,]*,/, '').replace(/\s/g, ''));
    if (bin.length > MAX_UPLOAD_BYTES) throw new Error('File is larger than 20 MB.');
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new Blob([bytes], { type: f.content_type ?? 'application/octet-stream' });
  }
  const url = new URL(f.source_url!);
  if (url.protocol !== 'https:') throw new Error('source_url must be https.');
  const res = await fetch(url.toString(), { redirect: 'follow' });
  if (!res.ok) throw new Error(`Downloading source_url failed: HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_UPLOAD_BYTES) throw new Error('File is larger than 20 MB.');
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_UPLOAD_BYTES) throw new Error('File is larger than 20 MB.');
  return new Blob([buf], { type: f.content_type ?? res.headers.get('content-type') ?? 'application/octet-stream' });
}

// ---------- server ----------

/** Build the MCP server. `groups` limits which tools are registered (undefined = all). */
export function buildServer(hcp: HcpClient, groups?: Set<Group>): McpServer {
  const server = new McpServer(
    { name: 'housecall-pro', version: '1.0.0' },
    {
      instructions:
        'Tools for the Housecall Pro field-service API. Money amounts are in CENTS. ' +
        'To create a job or estimate you need a customer_id and (for jobs) an address_id: look the customer up with ' +
        'search_customers / get_customer (addresses are on the customer), or create one with create_customer. ' +
        'Housecall Pro "templates" are exposed through the price book: use list_price_forms / get_price_form and ' +
        'list_price_book_services, then pass a price form as a line item `pricing_form`, and list_job_types for job type IDs. ' +
        'Before scheduling, list_employees gives employee IDs and get_booking_windows shows open slots. ' +
        'To change several job line items at once use bulk_update_job_line_items (set append=true to keep the others). ' +
        'Always include a UTC offset on times. Confirm with the user before creating, scheduling, changing, deleting or locking records.',
    },
  );

  // Register only the tools in this deployment's groups (see src/groups.ts).
  const register = server.registerTool.bind(server) as (name: string, ...rest: unknown[]) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, ...rest) =>
    isServed(name, groups) ? register(name, ...rest) : undefined;

  // ===== Customers =====

  server.registerTool(
    'search_customers',
    {
      title: 'Search customers',
      description: 'Find customers by name, email, phone number or address. Returns customers with their addresses.',
      inputSchema: {
        q: z.string().optional().describe('Search text (name, email, mobile number, address). Omit to list recent customers.'),
        page,
        page_size: pageSize,
        sort_by: z.string().optional().describe('Attribute to sort by, default created_at'),
        sort_direction: sortDirection,
      },
      annotations: READ,
    },
    wrap((a) => hcp.get('/customers', a)),
  );

  server.registerTool(
    'get_customer',
    {
      title: 'Get customer',
      description: 'Get one customer by ID, including addresses.',
      inputSchema: { customer_id: id('Customer') },
      annotations: READ,
    },
    wrap(({ customer_id }) => hcp.get(`/customers/${encodeURIComponent(customer_id)}`)),
  );

  server.registerTool(
    'create_customer',
    {
      title: 'Create customer',
      description:
        'Create a new customer, optionally with one or more service addresses. Search first to avoid duplicates. Provide at least a name, company, email or phone.',
      inputSchema: {
        first_name: z.string().optional(),
        last_name: z.string().optional(),
        company: z.string().optional(),
        email: z.string().optional(),
        mobile_number: z.string().optional(),
        home_number: z.string().optional(),
        work_number: z.string().optional(),
        notifications_enabled: z.boolean().optional().describe('Whether the customer receives notifications'),
        lead_source: z.string().optional(),
        notes: z.string().optional(),
        tags: z.array(z.string()).optional(),
        addresses: z.array(addressInput).optional().describe('Service addresses to create with the customer'),
      },
      annotations: WRITE,
    },
    wrap((a) =>
      hcp.post(
        '/customers',
        compact({ ...a, addresses: a.addresses?.map((ad) => ({ ...ad, country: ad.country ?? 'US' })) }),
      ),
    ),
  );

  server.registerTool(
    'update_customer',
    {
      title: 'Update customer',
      description: 'Update fields on an existing customer. Only the fields you pass are changed.',
      inputSchema: {
        customer_id: id('Customer'),
        first_name: z.string().optional(),
        last_name: z.string().optional(),
        company: z.string().optional(),
        email: z.string().optional(),
        mobile_number: z.string().optional(),
        home_number: z.string().optional(),
        work_number: z.string().optional(),
        notifications_enabled: z.boolean().optional(),
        lead_source: z.string().optional(),
        notes: z.string().optional(),
        tags: z.array(z.string()).optional().describe('Replaces the customer tags'),
      },
      annotations: UPDATE,
    },
    wrap(({ customer_id, ...rest }) => hcp.put(`/customers/${encodeURIComponent(customer_id)}`, compact(rest))),
  );

  server.registerTool(
    'list_customer_addresses',
    {
      title: 'List customer addresses',
      description: "List a customer's addresses (use an address ID when creating a job or estimate).",
      inputSchema: { customer_id: id('Customer'), page, page_size: pageSize },
      annotations: READ,
    },
    wrap(({ customer_id, ...q }) => hcp.get(`/customers/${encodeURIComponent(customer_id)}/addresses`, q)),
  );

  server.registerTool(
    'add_customer_address',
    {
      title: 'Add customer address',
      description: 'Add a service address to an existing customer. Returns the new address (with its ID).',
      inputSchema: { customer_id: id('Customer'), ...addressInput.shape },
      annotations: WRITE,
    },
    wrap(({ customer_id, ...ad }) =>
      hcp.post(`/customers/${encodeURIComponent(customer_id)}/addresses`, compact({ ...ad, country: ad.country ?? 'US' })),
    ),
  );

  // ===== Jobs =====

  server.registerTool(
    'list_jobs',
    {
      title: 'List jobs',
      description: 'List jobs, filtered by customer, date range, employee or work status.',
      inputSchema: {
        customer_id: z.string().optional(),
        scheduled_start_min: z.string().optional().describe(`Jobs starting at/after this time. ${TIME_HELP}`),
        scheduled_start_max: z.string().optional().describe(`Jobs starting at/before this time. ${TIME_HELP}`),
        scheduled_end_min: z.string().optional().describe(`Jobs ending at/after this time. ${TIME_HELP}`),
        scheduled_end_max: z.string().optional().describe(`Jobs ending at/before this time. ${TIME_HELP}`),
        employee_ids: z.array(z.string()).optional(),
        work_status: z
          .array(z.enum(['unscheduled', 'scheduled', 'in_progress', 'completed', 'canceled']))
          .optional(),
        page,
        page_size: pageSize,
        sort_by: z.enum(['created_at', 'updated_at', 'invoice_number', 'id', 'description', 'work_status']).optional(),
        sort_direction: sortDirection,
        expand: z
          .array(z.enum(['attachments', 'appointments']))
          .optional()
          .describe('Include attachments and/or appointments on each job'),
      },
      annotations: READ,
    },
    wrap((a) => hcp.get('/jobs', a)),
  );

  server.registerTool(
    'get_job',
    {
      title: 'Get job',
      description:
        'Get one job by ID, including schedule, assigned employees, notes, tags, totals, appointments and attachments.',
      inputSchema: { job_id: id('Job') },
      annotations: READ,
    },
    wrap(({ job_id }) => hcp.get(`/jobs/${encodeURIComponent(job_id)}`, { expand: ['appointments', 'attachments'] })),
  );

  server.registerTool(
    'create_job',
    {
      title: 'Create job',
      description:
        'Create a job for an existing customer and address, optionally scheduled and dispatched, with line items ' +
        '(manual or built from a price-book price form) and a job type. Use list_job_types for job_type_id.',
      inputSchema: {
        customer_id: id('Customer'),
        address_id: id('Customer address'),
        scheduled_start: z.string().optional().describe(`Scheduled start. ${TIME_HELP}`),
        scheduled_end: z.string().optional().describe(`Scheduled end. ${TIME_HELP}`),
        arrival_window: z.number().int().min(0).optional().describe('Arrival window in minutes'),
        anytime_date: z
          .string()
          .optional()
          .describe('Instead of a time: schedule as "anytime" on this date (YYYY-MM-DD)'),
        assigned_employee_ids: z.array(z.string()).optional(),
        line_items: z.array(lineItemInput).optional(),
        job_type_id: z.string().optional().describe('Job type ID from list_job_types'),
        business_unit_id: z.string().optional(),
        tags: z.array(z.string()).optional(),
        lead_source: z.string().optional(),
        notes: z.string().optional().describe('Private job notes'),
        invoice_number: z.number().int().optional().describe('Must be unique; auto-assigned if omitted'),
      },
      annotations: WRITE,
    },
    wrap((a) => {
      const schedule = a.anytime_date
        ? { anytime: true, anytime_start_date: a.anytime_date }
        : a.scheduled_start
          ? { scheduled_start: a.scheduled_start, scheduled_end: a.scheduled_end, arrival_window: a.arrival_window }
          : undefined;
      return hcp.post(
        '/jobs',
        compact({
          customer_id: a.customer_id,
          address_id: a.address_id,
          invoice_number: a.invoice_number,
          schedule,
          assigned_employee_ids: a.assigned_employee_ids,
          line_items: a.line_items,
          tags: a.tags,
          lead_source: a.lead_source,
          notes: a.notes,
          job_fields: { job_type_id: a.job_type_id, business_unit_id: a.business_unit_id },
        }),
      );
    }),
  );

  server.registerTool(
    'schedule_job',
    {
      title: 'Schedule / reschedule job',
      description:
        'Set or change the schedule of a job and optionally dispatch employees. Jobs with multiple appointments must use update_job_appointment instead.',
      inputSchema: { job_id: id('Job'), ...scheduleFields },
      annotations: UPDATE,
    },
    wrap((a) =>
      hcp.put(
        `/jobs/${encodeURIComponent(a.job_id)}/schedule`,
        compact({
          start_time: a.start_time,
          end_time: a.end_time,
          arrival_window_in_minutes: a.arrival_window_in_minutes,
          notify: a.notify_customer ?? false,
          notify_pro: a.notify_employees ?? false,
          dispatched_employees: a.employee_ids?.map((employee_id) => ({ employee_id })),
        }),
      ),
    ),
  );

  server.registerTool(
    'unschedule_job',
    {
      title: 'Remove job schedule',
      description: 'Erase the schedule on a job (it becomes unscheduled). Does not delete the job.',
      inputSchema: { job_id: id('Job') },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap(({ job_id }) => hcp.delete(`/jobs/${encodeURIComponent(job_id)}/schedule`)),
  );

  server.registerTool(
    'dispatch_job',
    {
      title: 'Dispatch job',
      description: 'Set which employees a job is dispatched to (replaces the current list).',
      inputSchema: { job_id: id('Job'), employee_ids: z.array(z.string()).min(1) },
      annotations: UPDATE,
    },
    wrap(({ job_id, employee_ids }) =>
      hcp.put(`/jobs/${encodeURIComponent(job_id)}/dispatch`, {
        dispatched_employees: employee_ids.map((employee_id) => ({ employee_id })),
      }),
    ),
  );

  server.registerTool(
    'list_job_appointments',
    {
      title: 'List job appointments',
      description: 'List the appointments (visits) on a multi-appointment job.',
      inputSchema: { job_id: id('Job') },
      annotations: READ,
    },
    wrap(({ job_id }) => hcp.get(`/jobs/${encodeURIComponent(job_id)}/appointments`)),
  );

  server.registerTool(
    'create_job_appointment',
    {
      title: 'Add job appointment',
      description: 'Add another appointment (visit) to a job.',
      inputSchema: {
        job_id: id('Job'),
        start_time: z.string().describe(TIME_HELP),
        end_time: z.string().describe(TIME_HELP),
        arrival_window_minutes: z.number().int().min(0).optional(),
        employee_ids: z.array(z.string()).describe('Employees dispatched to this appointment'),
      },
      annotations: WRITE,
    },
    wrap(({ job_id, employee_ids, ...rest }) =>
      hcp.post(`/jobs/${encodeURIComponent(job_id)}/appointments`, compact({ ...rest, dispatched_employees_ids: employee_ids })),
    ),
  );

  server.registerTool(
    'update_job_appointment',
    {
      title: 'Update job appointment',
      description: 'Reschedule or re-dispatch one appointment on a job.',
      inputSchema: {
        job_id: id('Job'),
        appointment_id: id('Appointment'),
        start_time: z.string().describe(TIME_HELP),
        end_time: z.string().describe(TIME_HELP),
        arrival_window_minutes: z.number().int().min(0).optional(),
        employee_ids: z.array(z.string()).describe('Employees dispatched to this appointment'),
      },
      annotations: UPDATE,
    },
    wrap(({ job_id, appointment_id, employee_ids, ...rest }) =>
      hcp.put(
        `/jobs/${encodeURIComponent(job_id)}/appointments/${encodeURIComponent(appointment_id)}`,
        compact({ ...rest, dispatched_employees_ids: employee_ids }),
      ),
    ),
  );

  server.registerTool(
    'list_job_line_items',
    {
      title: 'List job line items',
      description: 'List the line items on a job.',
      inputSchema: { job_id: id('Job') },
      annotations: READ,
    },
    wrap(({ job_id }) => hcp.get(`/jobs/${encodeURIComponent(job_id)}/line_items`)),
  );

  server.registerTool(
    'add_job_line_item',
    {
      title: 'Add job line item',
      description: 'Add one line item to an existing job. Prices are in cents. To add several, use bulk_update_job_line_items with append=true.',
      inputSchema: { job_id: id('Job'), ...jobLineItemFields },
      annotations: WRITE,
    },
    wrap(({ job_id, ...li }) => hcp.post(`/jobs/${encodeURIComponent(job_id)}/line_items`, compact(li))),
  );

  server.registerTool(
    'add_job_note',
    {
      title: 'Add job note',
      description: 'Add a private note to a job.',
      inputSchema: { job_id: id('Job'), content: z.string().min(1) },
      annotations: WRITE,
    },
    wrap(({ job_id, content }) => hcp.post(`/jobs/${encodeURIComponent(job_id)}/notes`, { content })),
  );

  server.registerTool(
    'delete_job_appointment',
    {
      title: 'Delete job appointment',
      description: 'Delete one appointment (visit) from a multi-appointment job.',
      inputSchema: { job_id: id('Job'), appointment_id: id('Appointment') },
      annotations: DELETE,
    },
    wrap(({ job_id, appointment_id }) =>
      hcp.delete(`/jobs/${encodeURIComponent(job_id)}/appointments/${encodeURIComponent(appointment_id)}`),
    ),
  );

  server.registerTool(
    'update_job_line_item',
    {
      title: 'Update job line item',
      description:
        'Replace one line item on a job (get its ID from list_job_line_items). Send the full line item: name is required and omitted fields may be cleared. Prices are in cents.',
      inputSchema: { job_id: id('Job'), line_item_id: id('Line item'), ...jobLineItemFields },
      annotations: UPDATE,
    },
    wrap(({ job_id, line_item_id, ...li }) =>
      hcp.put(`/jobs/${encodeURIComponent(job_id)}/line_items/${encodeURIComponent(line_item_id)}`, compact(li)),
    ),
  );

  server.registerTool(
    'delete_job_line_item',
    {
      title: 'Delete job line item',
      description: 'Delete one line item from a job.',
      inputSchema: { job_id: id('Job'), line_item_id: id('Line item') },
      annotations: DELETE,
    },
    wrap(({ job_id, line_item_id }) =>
      hcp.delete(`/jobs/${encodeURIComponent(job_id)}/line_items/${encodeURIComponent(line_item_id)}`),
    ),
  );

  server.registerTool(
    'bulk_update_job_line_items',
    {
      title: 'Bulk update job line items',
      description:
        "Add, change or replace many of a job's line items in one call (preferred over repeated add_job_line_item, which is rate limited). " +
        'Items with an id update that line item; items without an id are added. With append=false (the default) line items NOT in the list are REMOVED from the job; ' +
        'set append=true to keep them. Prices are in cents.',
      inputSchema: {
        job_id: id('Job'),
        line_items: z
          .array(z.object({ id: z.string().optional().describe('Existing line item ID to update; omit to add a new one'), ...jobLineItemFields }))
          .min(1),
        append: z
          .boolean()
          .optional()
          .describe('true: keep existing line items not in the list. false (default): remove them.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap(({ job_id, line_items, append }) =>
      hcp.put(
        `/jobs/${encodeURIComponent(job_id)}/line_items/bulk_update`,
        compact({ line_items, append_line_items: append ?? false }),
      ),
    ),
  );

  server.registerTool(
    'list_job_input_materials',
    {
      title: 'List job input materials',
      description: 'List the materials recorded as used on a job (job costing), separate from billed line items.',
      inputSchema: { job_id: id('Job') },
      annotations: READ,
    },
    wrap(({ job_id }) => hcp.get(`/jobs/${encodeURIComponent(job_id)}/job_input_materials`)),
  );

  server.registerTool(
    'bulk_update_job_input_materials',
    {
      title: 'Add / update job input materials',
      description:
        'Record materials used on a job for job costing. Entries with a uuid update that material; entries without one are added. Costs are in cents.',
      inputSchema: {
        job_id: id('Job'),
        materials: z
          .array(
            z.object({
              uuid: z.string().optional().describe('Existing input material ID to update; omit to add'),
              name: z.string(),
              description: z.string().optional(),
              part_number: z.string().optional(),
              unit_cost: z.number().int().optional().describe('Cost per unit in CENTS'),
              quantity: z.number().optional(),
            }),
          )
          .min(1),
      },
      annotations: UPDATE,
    },
    wrap(({ job_id, materials }) =>
      hcp.put(`/jobs/${encodeURIComponent(job_id)}/job_input_materials/bulk_update`, {
        job_input_materials: compact(materials),
      }),
    ),
  );

  server.registerTool(
    'delete_job_note',
    {
      title: 'Delete job note',
      description: 'Delete one note from a job (note IDs are in get_job).',
      inputSchema: { job_id: id('Job'), note_id: id('Note') },
      annotations: DELETE,
    },
    wrap(({ job_id, note_id }) => hcp.delete(`/jobs/${encodeURIComponent(job_id)}/notes/${encodeURIComponent(note_id)}`)),
  );

  server.registerTool(
    'add_job_tag',
    {
      title: 'Add job tag',
      description: 'Add an existing company tag to a job (tag IDs from list_tags; create one with create_tag).',
      inputSchema: { job_id: id('Job'), tag_id: id('Tag') },
      annotations: WRITE,
    },
    wrap(({ job_id, tag_id }) => hcp.post(`/jobs/${encodeURIComponent(job_id)}/tags`, { tag_id })),
  );

  server.registerTool(
    'remove_job_tag',
    {
      title: 'Remove job tag',
      description: 'Remove a tag from a job.',
      inputSchema: { job_id: id('Job'), tag_id: id('Tag') },
      annotations: DELETE,
    },
    wrap(({ job_id, tag_id }) => hcp.delete(`/jobs/${encodeURIComponent(job_id)}/tags/${encodeURIComponent(tag_id)}`)),
  );

  server.registerTool(
    'add_job_link',
    {
      title: 'Add job link',
      description:
        'Attach a titled web link to a job (e.g. a photo album, permit or equipment manual). Housecall Pro only allows this for ' +
        'application/OAuth keys: with a company API key it returns 401 "Application not found". If so, add the link as a job note instead.',
      inputSchema: {
        job_id: id('Job'),
        title: z.string().min(1),
        url: z.string().url().describe('https:// URL'),
      },
      annotations: WRITE,
    },
    wrap(({ job_id, title, url }) => hcp.post(`/jobs/${encodeURIComponent(job_id)}/links`, { title, url })),
  );

  server.registerTool(
    'add_job_attachment',
    {
      title: 'Add job attachment',
      description:
        'Upload a file (photo, PDF, etc.) to a job. Give the file either as base64 content or as a public https URL to download. Max 20 MB.',
      inputSchema: {
        job_id: id('Job'),
        filename: z.string().min(1).describe('File name with extension, e.g. "nameplate.jpg"'),
        content_base64: z.string().optional().describe('File content, base64-encoded'),
        source_url: z.string().url().optional().describe('Public https URL to download the file from, instead of content_base64'),
        content_type: z.string().optional().describe('MIME type, e.g. image/jpeg; guessed from the file if omitted'),
      },
      annotations: WRITE,
    },
    wrap(async ({ job_id, filename, content_base64, source_url, content_type }) => {
      const blob = await loadFile({ content_base64, source_url, content_type });
      const form = new FormData();
      form.append('file', blob, filename);
      return hcp.post(`/jobs/${encodeURIComponent(job_id)}/attachments`, form);
    }),
  );

  server.registerTool(
    'list_job_invoices',
    {
      title: 'List job invoices',
      description: 'List the invoices for a job (amounts, status, due date, payments).',
      inputSchema: { job_id: id('Job') },
      annotations: READ,
    },
    wrap(({ job_id }) => hcp.get(`/jobs/${encodeURIComponent(job_id)}/invoices`)),
  );

  server.registerTool(
    'list_job_checklists',
    {
      title: 'List job checklists',
      description:
        'List the checklists on one or more jobs.',
      inputSchema: { job_ids: z.array(z.string()).min(1), page, per_page: pageSize },
      annotations: READ,
    },
    wrap(({ job_ids, ...q }) => hcp.get('/checklists', { ...q, job_uuids: job_ids })),
  );

  server.registerTool(
    'lock_job',
    {
      title: 'Lock job',
      description:
        'Lock a job so it can no longer be edited in Housecall Pro (e.g. after it is closed out). Not reversible through the API. ' +
        'Housecall Pro documents this endpoint for application/OAuth keys; a company API key may be refused.',
      inputSchema: { job_id: id('Job') },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap(({ job_id }) => hcp.post(`/jobs/${encodeURIComponent(job_id)}/lock`)),
  );

  server.registerTool(
    'lock_jobs_in_range',
    {
      title: 'Lock jobs by date range',
      description:
        'Lock every job whose scheduled start OR completion time falls in the range and whose status is one of `statuses` (e.g. month-end close). ' +
        'Not reversible through the API; confirm the range and statuses with the user first. Housecall Pro documents this endpoint for application/OAuth keys.',
      inputSchema: {
        starting_at: z.string().describe(`Range start, inclusive. ${TIME_HELP}`),
        ending_at: z.string().describe(`Range end, inclusive. ${TIME_HELP}`),
        statuses: z.array(z.enum(['scheduled', 'in_progress', 'completed'])).min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap((a) => hcp.post('/jobs/lock', a)),
  );

  server.registerTool(
    'convert_lead',
    {
      title: 'Convert lead to job or estimate',
      description: 'Convert a lead (IDs via hcp_get "/leads") into a job or an estimate. Returns the new job_id or estimate_id.',
      inputSchema: { lead_id: id('Lead'), to: z.enum(['job', 'estimate']) },
      annotations: WRITE,
    },
    wrap(({ lead_id, to }) => hcp.post(`/leads/${encodeURIComponent(lead_id)}/convert`, { type: to })),
  );

  // ===== Estimates =====

  server.registerTool(
    'list_estimates',
    {
      title: 'List estimates',
      description: 'List estimates, filtered by customer, date range, employee or work status.',
      inputSchema: {
        customer_id: z.string().optional(),
        scheduled_start_min: z.string().optional().describe(TIME_HELP),
        scheduled_start_max: z.string().optional().describe(TIME_HELP),
        scheduled_end_min: z.string().optional().describe(`Estimates ending at/after this time. ${TIME_HELP}`),
        scheduled_end_max: z.string().optional().describe(`Estimates ending at/before this time. ${TIME_HELP}`),
        employee_ids: z.array(z.string()).optional(),
        work_status: z
          .array(z.enum(['unscheduled', 'scheduled', 'in_progress', 'completed', 'canceled']))
          .optional(),
        page,
        page_size: pageSize,
        sort_by: z.enum(['created_at', 'updated_at', 'id']).optional(),
        sort_direction: sortDirection,
        expand: z.array(z.enum(['attachments'])).optional().describe('Include attachments on each estimate'),
      },
      annotations: READ,
    },
    wrap((a) => hcp.get('/estimates', a)),
  );

  server.registerTool(
    'get_estimate',
    {
      title: 'Get estimate',
      description:
        'Get one estimate by ID, including its options (each option has its own ID, schedule, approval status, notes and attachments).',
      inputSchema: { estimate_id: id('Estimate') },
      annotations: READ,
    },
    wrap(({ estimate_id }) => hcp.get(`/estimates/${encodeURIComponent(estimate_id)}`, { expand: ['attachments'] })),
  );

  server.registerTool(
    'create_estimate',
    {
      title: 'Create estimate',
      description:
        'Create an estimate for a customer with one or more options (e.g. "Good / Better / Best"), each with line items ' +
        '(manual or from a price-book price form), optionally scheduled. Give either address_id or a new address.',
      inputSchema: {
        customer_id: id('Customer'),
        address_id: z.string().optional().describe('Existing customer address ID'),
        address: addressInput.omit({ country: true }).optional().describe('New address, if no address_id'),
        options: z
          .array(
            z.object({
              name: z.string().describe('Option name, e.g. "Option 1" or "Replace condenser"'),
              line_items: z.array(lineItemInput).optional(),
              tags: z.array(z.string()).optional(),
            }),
          )
          .optional(),
        start_time: z.string().optional().describe(`Schedule the estimate visit. ${TIME_HELP}`),
        end_time: z.string().optional().describe(TIME_HELP),
        arrival_window_in_minutes: z.number().int().min(0).optional(),
        notify_customer: z.boolean().optional(),
        assigned_employee_ids: z.array(z.string()).optional(),
        job_type_id: z.string().optional().describe('Job type ID from list_job_types'),
        business_unit_id: z.string().optional(),
        note: z.string().optional().describe('Private note'),
        message: z.string().optional().describe('Message to the customer'),
        lead_source: z.string().optional(),
        tax_rate: z.number().optional().describe('Tax rate as a decimal, e.g. 0.0825'),
        tax_name: z.string().optional(),
        estimate_number: z.number().int().optional(),
      },
      annotations: WRITE,
    },
    wrap(async (a) => {
      const created = await hcp.post<{ id: string; options?: { id: string }[] }>(
        '/estimates',
        compact({
          customer_id: a.customer_id,
          address_id: a.address_id,
          address: a.address,
          options: a.options,
          estimate_number: a.estimate_number,
          note: a.note,
          message: a.message,
          lead_source: a.lead_source,
          assigned_employee_ids: a.assigned_employee_ids,
          tax: a.tax_rate !== undefined ? { taxable: true, tax_rate: a.tax_rate, tax_name: a.tax_name } : undefined,
          schedule: a.start_time
            ? {
                start_time: a.start_time,
                end_time: a.end_time,
                arrival_window_in_minutes: a.arrival_window_in_minutes,
                notify_customer: a.notify_customer ?? false,
              }
            : undefined,
          estimate_fields: { job_type_id: a.job_type_id, business_unit_id: a.business_unit_id },
        }),
      );
      // POST /estimates ignores each line item's kind and taxable flag (tested: everything comes back as
      // non-taxable labor, so a "fixed discount" is added instead of subtracted). Re-apply them with the
      // option bulk update, which does honour them, matching the created line items by position.
      const fixes: string[] = [];
      for (const [i, opt] of (a.options ?? []).entries()) {
        const wanted = opt.line_items ?? [];
        const optionId = created.options?.[i]?.id;
        if (!optionId || !wanted.some((li) => li.kind !== undefined || li.taxable !== undefined)) continue;
        const path = `/estimates/${encodeURIComponent(created.id)}/options/${encodeURIComponent(optionId)}/line_items`;
        const { line_items: have } = await hcp.get<{ line_items: { id: string; name: string; unit_price: number; unit_cost: number; quantity: number; description: string | null; kind: string; taxable: boolean }[] }>(path, { page_size: 100 });
        if (have.length !== wanted.length || have.some((h, j) => h.name !== wanted[j].name)) {
          fixes.push(`Option "${opt.name}": could not match line items to re-apply kind/taxable; check them with list_estimate_option_line_items.`);
          continue;
        }
        await hcp.put(`${path}/bulk_update`, {
          line_items: have.map((h, j) =>
            compact({
              id: h.id,
              name: h.name,
              description: h.description ?? undefined,
              unit_price: h.unit_price,
              unit_cost: h.unit_cost,
              quantity: h.quantity,
              kind: wanted[j].kind ?? h.kind,
              taxable: wanted[j].taxable ?? h.taxable,
            }),
          ),
        });
      }
      return fixes.length ? { ...created, warnings: fixes } : hcp.get(`/estimates/${encodeURIComponent(created.id)}`);
    }),
  );

  server.registerTool(
    'add_estimate_option',
    {
      title: 'Add estimate option',
      description: 'Add a new option to an existing estimate.',
      inputSchema: {
        estimate_id: id('Estimate'),
        name: z.string(),
        line_items: z
          .array(
            z.object({
              name: z.string(),
              description: z.string().optional(),
              unit_price: z.number().int().optional().describe('CENTS'),
              unit_cost: z.number().int().optional().describe('CENTS'),
              quantity: z.number().optional(),
              taxable: z.boolean().optional(),
            }),
          )
          .optional(),
        tax_rate: z.number().optional().describe('Decimal, e.g. 0.0825'),
        tax_name: z.string().optional(),
      },
      annotations: WRITE,
    },
    wrap(({ estimate_id, tax_rate, tax_name, ...rest }) =>
      hcp.post(
        `/estimates/${encodeURIComponent(estimate_id)}/options`,
        compact({ ...rest, tax: tax_rate !== undefined ? { taxable: true, tax_rate, tax_name } : undefined }),
      ),
    ),
  );

  server.registerTool(
    'schedule_estimate',
    {
      title: 'Schedule / reschedule estimate',
      description:
        'Set or change the schedule of an estimate option (estimate visits are scheduled per option; use get_estimate to find option IDs) and optionally dispatch employees.',
      inputSchema: { estimate_id: id('Estimate'), option_id: id('Estimate option'), ...scheduleFields },
      annotations: UPDATE,
    },
    wrap((a) =>
      hcp.put(
        `/estimates/${encodeURIComponent(a.estimate_id)}/options/${encodeURIComponent(a.option_id)}/schedule`,
        compact({
          start_time: a.start_time,
          end_time: a.end_time,
          arrival_window_in_minutes: a.arrival_window_in_minutes,
          notify: a.notify_customer ?? false,
          notify_pro: a.notify_employees ?? false,
          dispatched_employees: a.employee_ids?.map((employee_id) => ({ employee_id })),
        }),
      ),
    ),
  );

  server.registerTool(
    'list_estimate_option_line_items',
    {
      title: 'List estimate option line items',
      description: 'List the line items on one estimate option.',
      inputSchema: { estimate_id: id('Estimate'), option_id: id('Estimate option'), page, page_size: pageSize },
      annotations: READ,
    },
    wrap(({ estimate_id, option_id, ...q }) =>
      hcp.get(`/estimates/${encodeURIComponent(estimate_id)}/options/${encodeURIComponent(option_id)}/line_items`, q),
    ),
  );

  const optionPath = (estimate_id: string, option_id: string) =>
    `/estimates/${encodeURIComponent(estimate_id)}/options/${encodeURIComponent(option_id)}`;

  server.registerTool(
    'bulk_update_estimate_option_line_items',
    {
      title: 'Add / update estimate option line items',
      description:
        "Add or change line items on one estimate option in a single call (option IDs are in get_estimate). Items with an id update that " +
        'line item; items without an id are added. Unlike the job version, the API has no append flag: to be safe, include every line item ' +
        'the option should keep (with its id, from list_estimate_option_line_items) and check the result. Prices are in cents.',
      inputSchema: {
        estimate_id: id('Estimate'),
        option_id: id('Estimate option'),
        line_items: z
          .array(z.object({ id: z.string().optional().describe('Existing line item ID to update; omit to add a new one'), ...jobLineItemFields }))
          .min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap(({ estimate_id, option_id, line_items }) =>
      hcp.put(`${optionPath(estimate_id, option_id)}/line_items/bulk_update`, { line_items: compact(line_items) }),
    ),
  );

  server.registerTool(
    'add_estimate_option_note',
    {
      title: 'Add estimate option note',
      description: 'Add a private note to one estimate option (option IDs are in get_estimate).',
      inputSchema: { estimate_id: id('Estimate'), option_id: id('Estimate option'), content: z.string().min(1) },
      annotations: WRITE,
    },
    wrap(({ estimate_id, option_id, content }) => hcp.post(`${optionPath(estimate_id, option_id)}/notes`, { content })),
  );

  server.registerTool(
    'delete_estimate_option_note',
    {
      title: 'Delete estimate option note',
      description: 'Delete one note from an estimate option (note IDs are on the option in get_estimate).',
      inputSchema: { estimate_id: id('Estimate'), option_id: id('Estimate option'), note_id: id('Note') },
      annotations: DELETE,
    },
    wrap(({ estimate_id, option_id, note_id }) =>
      hcp.delete(`${optionPath(estimate_id, option_id)}/notes/${encodeURIComponent(note_id)}`),
    ),
  );

  server.registerTool(
    'add_estimate_option_link',
    {
      title: 'Add estimate option link',
      description:
        'Attach a titled web link to an estimate option (e.g. equipment brochure, financing page or photo album). Housecall Pro only allows this for ' +
        'application/OAuth keys: with a company API key it returns 401 "Application not found". If so, add the link as an option note instead.',
      inputSchema: {
        estimate_id: id('Estimate'),
        option_id: id('Estimate option'),
        title: z.string().min(1),
        url: z.string().url().describe('https:// URL'),
      },
      annotations: WRITE,
    },
    wrap(({ estimate_id, option_id, title, url }) => hcp.post(`${optionPath(estimate_id, option_id)}/links`, { title, url })),
  );

  server.registerTool(
    'add_estimate_option_attachment',
    {
      title: 'Add estimate option attachment',
      description:
        'Upload a file (photo, PDF, spec sheet, etc.) to an estimate option. Give the file either as base64 content or as a public https URL to download. Max 20 MB.',
      inputSchema: {
        estimate_id: id('Estimate'),
        option_id: id('Estimate option'),
        filename: z.string().min(1).describe('File name with extension, e.g. "proposal.pdf"'),
        content_base64: z.string().optional().describe('File content, base64-encoded'),
        source_url: z.string().url().optional().describe('Public https URL to download the file from, instead of content_base64'),
        content_type: z.string().optional().describe('MIME type, e.g. application/pdf; guessed from the file if omitted'),
      },
      annotations: WRITE,
    },
    wrap(async ({ estimate_id, option_id, filename, content_base64, source_url, content_type }) => {
      const blob = await loadFile({ content_base64, source_url, content_type });
      const form = new FormData();
      form.append('file', blob, filename);
      return hcp.post(`${optionPath(estimate_id, option_id)}/attachments`, form);
    }),
  );

  server.registerTool(
    'approve_estimate_options',
    {
      title: 'Approve estimate options',
      description:
        'Mark one or more estimate options as approved by the pro (option IDs from get_estimate). If the company has "Automatically copy an ' +
        'approved estimate to a new job" turned on, the approved options are copied into a single new job. Confirm with the user first.',
      inputSchema: { option_ids: z.array(z.string()).min(1) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap(({ option_ids }) => hcp.post('/estimates/options/approve', { option_ids })),
  );

  server.registerTool(
    'decline_estimate_options',
    {
      title: 'Decline estimate options',
      description: 'Mark one or more estimate options as declined by the pro (option IDs from get_estimate). Confirm with the user first.',
      inputSchema: { option_ids: z.array(z.string()).min(1) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap(({ option_ids }) => hcp.post('/estimates/options/decline', { option_ids })),
  );

  server.registerTool(
    'list_estimate_checklists',
    {
      title: 'List estimate checklists',
      description: 'List the checklists on one or more estimates.',
      inputSchema: { estimate_ids: z.array(z.string()).min(1), page, per_page: pageSize },
      annotations: READ,
    },
    wrap(({ estimate_ids, ...q }) => hcp.get('/checklists', { ...q, estimate_uuids: estimate_ids })),
  );

  // ===== Templates / reference data =====

  server.registerTool(
    'list_job_types',
    {
      title: 'List job types',
      description: 'List the company job types (IDs to use as job_type_id on jobs and estimates).',
      inputSchema: { name: z.string().optional().describe('Filter by name') },
      annotations: READ,
    },
    wrap((a) => hcp.get('/job_fields/job_types', a)),
  );

  server.registerTool(
    'create_job_type',
    {
      title: 'Create job type',
      description: 'Create a new company job type (e.g. "AC Tune-Up").',
      inputSchema: { name: z.string().min(1) },
      annotations: WRITE,
    },
    wrap(({ name }) => hcp.post('/job_fields/job_types', { name })),
  );

  server.registerTool(
    'rename_job_type',
    {
      title: 'Rename job type',
      description: 'Rename an existing job type.',
      inputSchema: { job_type_id: id('Job type'), name: z.string().min(1) },
      annotations: UPDATE,
    },
    wrap(({ job_type_id, name }) => hcp.put(`/job_fields/job_types/${encodeURIComponent(job_type_id)}`, { name })),
  );

  server.registerTool(
    'list_price_forms',
    {
      title: 'List price forms (templates)',
      description:
        'List the active price book price forms. These are Housecall Pro\'s reusable service templates; pass one as a line item `pricing_form` in create_job / create_estimate.',
      inputSchema: {},
      annotations: READ,
    },
    wrap(() => hcp.get('/api/price_book/price_forms')),
  );

  server.registerTool(
    'get_price_form',
    {
      title: 'Get price form (template)',
      description: 'Get a price form with its fields and options (the IDs you need to fill it in on a job or estimate line item).',
      inputSchema: { price_form_id: z.string().describe('Price form ID (pbpf_...)') },
      annotations: READ,
    },
    wrap(({ price_form_id }) => hcp.get(`/api/price_book/price_forms/${encodeURIComponent(price_form_id)}`)),
  );

  server.registerTool(
    'list_price_book_services',
    {
      title: 'List price book services',
      description: 'Search the price book services (name, description, task number) with their prices.',
      inputSchema: {
        q: z.string().optional(),
        page,
        page_size: pageSize,
        include_materials_and_labor: z.boolean().optional().describe('Expand service materials and labor rates'),
      },
      annotations: READ,
    },
    wrap(({ include_materials_and_labor, ...q }) =>
      hcp.get('/api/price_book/services', {
        ...q,
        expand: include_materials_and_labor ? ['service_materials', 'service_labor_rates'] : undefined,
      }),
    ),
  );

  server.registerTool(
    'list_employees',
    {
      title: 'List employees',
      description: 'List active employees (IDs used to assign/dispatch jobs and estimates).',
      inputSchema: { page, page_size: pageSize },
      annotations: READ,
    },
    wrap((a) => hcp.get('/employees', { ...a, page_size: a.page_size ?? 100 })),
  );

  server.registerTool(
    'get_booking_windows',
    {
      title: 'Get booking windows',
      description: 'Show open booking windows (availability) for jobs/estimates over a date range, based on Online Booking settings.',
      inputSchema: {
        start_date: z.string().optional().describe('YYYY-MM-DDTHH:MM:SS; defaults to the next available day'),
        show_for_days: z.number().int().min(1).max(31).optional().describe('Days to show, default 7'),
        service_duration: z.number().int().min(1).optional().describe('Window length in minutes'),
        employee_ids: z.array(z.string()).optional(),
        service_id: z.string().optional(),
        price_form_id: z.string().optional(),
      },
      annotations: READ,
    },
    wrap((a) => hcp.get('/company/schedule_availability/booking_windows', a)),
  );

  server.registerTool(
    'get_schedule_settings',
    {
      title: 'Get business hours',
      description: "Get the company's configured business hours and schedule windows.",
      inputSchema: {},
      annotations: READ,
    },
    wrap(() => hcp.get('/company/schedule_availability')),
  );

  server.registerTool(
    'list_lead_sources',
    {
      title: 'List lead sources',
      description: 'List lead sources (valid values for lead_source).',
      inputSchema: { q: z.string().optional(), page, page_size: pageSize },
      annotations: READ,
    },
    wrap((a) => hcp.get('/lead_sources', a)),
  );

  server.registerTool(
    'list_tags',
    {
      title: 'List tags',
      description: 'List the company tags.',
      inputSchema: { page, page_size: pageSize },
      annotations: READ,
    },
    wrap((a) => hcp.get('/tags', { ...a, page_size: a.page_size ?? 100 })),
  );

  server.registerTool(
    'create_tag',
    {
      title: 'Create tag',
      description: 'Create a new company tag (then add it to a job with add_job_tag). Check list_tags first to avoid duplicates.',
      inputSchema: { name: z.string().min(1) },
      annotations: WRITE,
    },
    wrap(({ name }) => hcp.post('/tags', { name })),
  );

  server.registerTool(
    'get_company',
    {
      title: 'Get company',
      description: 'Get company profile (name, time zone, address). Useful to know the business time zone for scheduling.',
      inputSchema: {},
      annotations: READ,
    },
    wrap(() => hcp.get('/company')),
  );

  server.registerTool(
    'hcp_get',
    {
      title: 'Read any Housecall Pro endpoint',
      description:
        'Read-only escape hatch: GET any Housecall Pro public API path not covered by another tool (e.g. "/invoices", "/leads", "/jobs/{id}/invoices", "/service_zones"). See docs.housecallpro.com.',
      inputSchema: {
        path: z.string().regex(/^\/[A-Za-z0-9_\-/.]*$/, 'Path like /jobs/abc/invoices').describe('API path starting with /'),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
      },
      annotations: READ,
    },
    wrap(({ path, query }) => hcp.get(path, query)),
  );

  return server;
}
