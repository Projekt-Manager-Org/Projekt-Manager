/**
 * Loads the business data of an envelope (data-model.md §5.8) into an empty
 * database, ids preserved. Used by the seed; the test that `data.json` is
 * complete reads an export back through it, and a recovery from an export
 * starts from it (DATA.md, "Ways back").
 *
 * One transaction: the database's own constraints refuse an envelope with
 * duplicates or broken references, and nothing of it stays.
 */

import type { Database } from '../db/connection.js';
import {
  SCHEMA_VERSION,
  type Envelope,
  type EnvelopeCompanyProfile,
  type EnvelopeCustomer,
  type EnvelopeInvoice,
  type EnvelopeInvoiceSequence,
  type EnvelopeProject,
  type EnvelopeProjectMessage,
  type EnvelopeAssignment,
  type EnvelopeUser,
} from '../../domain/dataExchange.js';
import { hasBusinessData, insertBusinessData } from '../repositories/businessData.js';
import { exemptFromAudit } from './mutate.js';

function toUserInsert(u: EnvelopeUser, passwordHash: string) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    passwordHash,
    roles: u.roles,
    email: u.email,
    active: u.active,
    themePreference: u.themePreference,
    pushMuted: u.pushMuted,
    createdAt: new Date(u.createdAt),
    updatedAt: new Date(u.updatedAt),
    lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt) : null,
    createdBy: u.createdBy,
    updatedBy: u.updatedBy,
  };
}

function toCompanyProfileInsert(cp: EnvelopeCompanyProfile) {
  return {
    id: cp.id,
    companyName: cp.companyName,
    address: cp.address,
    taxId: cp.taxId,
    ustId: cp.ustId,
    iban: cp.iban,
    accentColor: cp.accentColor,
    footerText: cp.footerText,
    defaultTaxMode: cp.defaultTaxMode,
    updatedAt: new Date(cp.updatedAt),
    updatedBy: cp.updatedBy,
  };
}

function toCustomerInsert(c: EnvelopeCustomer) {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone,
    email: c.email,
    address: c.address,
    ustId: c.ustId,
    notes: c.notes,
    createdAt: new Date(c.createdAt),
    updatedAt: new Date(c.updatedAt),
    createdBy: c.createdBy,
    updatedBy: c.updatedBy,
  };
}

function toProjectInsert(p: EnvelopeProject) {
  return {
    id: p.id,
    number: p.number,
    title: p.title,
    status: p.status,
    statusChangedAt: new Date(p.statusChangedAt),
    customerId: p.customerId,
    siteAddress: p.siteAddress,
    plannedStart: p.plannedStart ? new Date(p.plannedStart) : null,
    plannedEnd: p.plannedEnd ? new Date(p.plannedEnd) : null,
    estimatedValue: p.estimatedValue,
    notes: p.notes,
    deleted: p.deleted,
    createdAt: new Date(p.createdAt),
    updatedAt: new Date(p.updatedAt),
    createdBy: p.createdBy,
    updatedBy: p.updatedBy,
  };
}

function toAssignmentInsert(pw: EnvelopeAssignment) {
  return { projectId: pw.projectId, userId: pw.userId };
}

function toProjectMessageInsert(m: EnvelopeProjectMessage) {
  return {
    id: m.id,
    projectId: m.projectId,
    text: m.text,
    createdAt: new Date(m.createdAt),
    createdBy: m.createdBy,
  };
}

function toInvoiceInsert(inv: EnvelopeInvoice) {
  return {
    id: inv.id,
    projectId: inv.projectId,
    status: inv.status,
    type: inv.type,
    number: inv.number,
    // `issueDate` / `performanceDate` are DATE columns (calendar dates
    // per §14 UStG, not timestamps); the schema declares `mode: 'date'`
    // so the driver expects a JS `Date` instance whose date components
    // are taken at UTC.
    issueDate: inv.issueDate ? new Date(inv.issueDate) : null,
    performanceDate: inv.performanceDate ? new Date(inv.performanceDate) : null,
    taxMode: inv.taxMode,
    profile: inv.profile,
    issuer: inv.issuer,
    recipient: inv.recipient,
    lines: inv.lines,
    deductions: inv.deductions,
    totals: inv.totals,
    cancellationOf: inv.cancellationOf,
    cancellationReason: inv.cancellationReason,
    renderedPdfBinaryDescriptorId: inv.renderedPdfBinaryDescriptorId,
    createdAt: new Date(inv.createdAt),
    updatedAt: new Date(inv.updatedAt),
    createdBy: inv.createdBy,
    updatedBy: inv.updatedBy,
  };
}

function toInvoiceSequenceInsert(seq: EnvelopeInvoiceSequence) {
  return {
    year: seq.year,
    kind: seq.kind,
    nextValue: seq.nextValue,
    updatedAt: new Date(seq.updatedAt),
  };
}

export class ImportService {
  constructor(private db: Database) {}

  /**
   * `passwordHash` becomes the password of every user: an envelope carries
   * none. Attachments are not loaded — the envelope describes them, their
   * content lies beside it in the archive.
   */
  async import(envelope: Envelope, passwordHash: string): Promise<void> {
    if (envelope.schema_version !== SCHEMA_VERSION) {
      throw new Error(
        `ImportService: envelope has schema version ${envelope.schema_version}, expected ${SCHEMA_VERSION}`,
      );
    }

    await this.db.transaction(async (tx) => {
      if (await hasBusinessData(tx)) {
        throw new Error('ImportService: the database already holds business data');
      }
      // ADR-0021: a load writes the audited tables without per-row audit.
      await insertBusinessData(exemptFromAudit(tx, 'business-data-load'), {
        users: envelope.users.map((u) => toUserInsert(u, passwordHash)),
        companyProfile: envelope.company_profile.map(toCompanyProfileInsert),
        customers: envelope.customers.map(toCustomerInsert),
        projects: envelope.projects.map(toProjectInsert),
        projectWorkers: envelope.project_workers.map(toAssignmentInsert),
        projectMessages: envelope.project_messages.map(toProjectMessageInsert),
        invoices: envelope.invoices.map(toInvoiceInsert),
        invoiceSequence: envelope.invoice_sequence.map(toInvoiceSequenceInsert),
      });
    });
  }
}
