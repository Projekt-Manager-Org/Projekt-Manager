/** The business data of the overview page, indexed the way the page is laid out. */

import type {
  Envelope,
  EnvelopeAttachment,
  EnvelopeCustomer,
  EnvelopeInvoice,
  EnvelopeProject,
  EnvelopeProjectMessage,
} from '../../../domain/dataExchange.js';
import type { MissingAttachment } from '../takeout-archive-layout.js';

export interface ExportOverviewInput {
  envelope: Envelope;
  /** Where each attachment's file is in the archive, by attachment id. */
  pathById: ReadonlyMap<string, string>;
  missing: readonly MissingAttachment[];
}

export interface OverviewData {
  envelope: Envelope;
  pathById: ReadonlyMap<string, string>;
  missing: readonly MissingAttachment[];
  userNames: Map<string, string>;
  customers: Map<string, EnvelopeCustomer>;
  projects: Map<string, EnvelopeProject>;
  projectsOf: Map<string, EnvelopeProject[]>;
  workersOf: Map<string, string[]>;
  messagesOf: Map<string, EnvelopeProjectMessage[]>;
  /** By issue date and number. */
  invoices: EnvelopeInvoice[];
  invoicesOf: Map<string, EnvelopeInvoice[]>;
  /** Without the invoices' PDFs, which their invoice links. */
  filesOf: Map<string, EnvelopeAttachment[]>;
  missingOf: Map<string, MissingAttachment[]>;
}

const byText = (a: string, b: string) => a.localeCompare(b, 'de', { numeric: true });

function sorted<T>(rows: readonly T[], compare: (a: T, b: T) => number): T[] {
  return [...rows].sort(compare);
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

const byCreation = (a: { createdAt: string }, b: { createdAt: string }) =>
  a.createdAt < b.createdAt ? -1 : 1;

export function indexed({ envelope, pathById, missing }: ExportOverviewInput): OverviewData {
  const userNames = new Map(envelope.users.map((u) => [u.id, u.displayName]));
  const pdfIds = new Set(envelope.invoices.map((i) => i.renderedPdfBinaryDescriptorId));
  const files = envelope.attachments.filter((a) => pathById.has(a.id) && !pdfIds.has(a.id));
  const projects = sorted(envelope.projects, (a, b) => byText(b.number, a.number));
  const customers = sorted(envelope.customers, (a, b) => byText(a.name, b.name));
  const workersOf = new Map<string, string[]>();
  for (const [projectId, workers] of groupBy(envelope.project_workers, (w) => w.projectId)) {
    workersOf.set(projectId, workers.map((w) => userNames.get(w.userId) ?? '').sort(byText));
  }
  // A draft has no date and goes last.
  const issueOrder = (i: EnvelopeInvoice) => `${i.issueDate ?? '9999'} ${i.number ?? ''}`;
  const invoices = sorted(envelope.invoices, (a, b) => byText(issueOrder(a), issueOrder(b)));
  return {
    envelope,
    pathById,
    missing,
    userNames,
    customers: new Map(customers.map((c) => [c.id, c])),
    projects: new Map(projects.map((p) => [p.id, p])),
    projectsOf: groupBy(projects, (p) => p.customerId),
    workersOf,
    messagesOf: groupBy(sorted(envelope.project_messages, byCreation), (m) => m.projectId),
    invoices,
    invoicesOf: groupBy(invoices, (i) => i.projectId),
    filesOf: groupBy(sorted(files, byCreation), (a) => a.projectId),
    missingOf: groupBy(missing, (m) => m.projectId),
  };
}
