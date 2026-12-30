/** One project on the overview page: its data, messages, invoices and files. */

import { STATE_CONFIG_MAP } from '../../../config/stateConfig.js';
import { STRINGS } from '../../../config/strings.js';
import { ATTACHMENT_LABELS } from '../../../domain/attachments.js';
import type {
  EnvelopeAttachment,
  EnvelopeInvoice,
  EnvelopeProject,
} from '../../../domain/dataExchange.js';
import {
  formatCalendarDateDE,
  formatCurrencyDE,
  formatDateDE,
  formatDateRange,
  formatMessageTimeDE,
} from '../../../domain/dateFormat.js';
import { deductedAmounts } from '../../../domain/invoice.js';
import type { Address } from '../../../domain/types.js';
import type { OverviewData } from './data.js';

const T = STRINGS.exportOverview;

export const formatAddress = (address: Address | null | undefined) =>
  address ? `${address.street}, ${address.zip} ${address.city}` : null;

const hrefOf = (path: string) => path.split('/').map(encodeURIComponent).join('/');

const labelOf = (attachment: EnvelopeAttachment) =>
  ATTACHMENT_LABELS.find((l) => l.value === attachment.label)?.label ?? attachment.label;

const projectName = (project: EnvelopeProject) => `${project.number} ${project.title}`;

function invoiceStatus(invoice: EnvelopeInvoice): string {
  if (invoice.cancellationOf) return STRINGS.invoices.statusStorno;
  return {
    draft: STRINGS.invoices.statusDraft,
    issued: STRINGS.invoices.statusIssued,
    cancelled: STRINGS.invoices.statusCancelled,
  }[invoice.status];
}

/** A row of a description list; none without a value. */
export function Field({ name, value }: { name: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <>
      <dt>{name}</dt>
      <dd className="text">{value}</dd>
    </>
  );
}

export function ProjectLink({ project }: { project: EnvelopeProject }) {
  return <a href={`#p-${project.id}`}>{projectName(project)}</a>;
}

export function InvoiceLink({ data, invoice }: { data: OverviewData; invoice: EnvelopeInvoice }) {
  const name = invoice.number ?? STRINGS.invoices.statusDraft;
  const path = data.pathById.get(invoice.renderedPdfBinaryDescriptorId ?? '');
  return (
    <>
      {path ? <a href={hrefOf(path)}>{name}</a> : name}
      {invoice.type === 'abschlag' && ` ${STRINGS.invoices.typeNames.abschlag}`}
    </>
  );
}

function Invoice({ data, invoice }: { data: OverviewData; invoice: EnvelopeInvoice }) {
  const hasPdf = data.pathById.has(invoice.renderedPdfBinaryDescriptorId ?? '');
  const { name, address, ustId } = invoice.recipient;
  const facts = [
    invoice.issueDate && formatCalendarDateDE(invoice.issueDate),
    formatCurrencyDE(invoice.totals.grossGrandTotal),
    invoiceStatus(invoice),
  ];
  return (
    <li>
      <InvoiceLink data={data} invoice={invoice} />{' '}
      <span className="meta">{facts.filter(Boolean).join(' · ')}</span>
      {!hasPdf && (
        <div className="meta">
          <div>
            {T.recipient}: {[name, formatAddress(address), ustId].filter(Boolean).join(', ')}
          </div>
          <ul>
            {invoice.lines.map((line, i) => (
              <li key={i}>
                {line.description}: {line.quantity.toLocaleString('de-DE')} {line.unit} ×{' '}
                {formatCurrencyDE(line.unitPrice)} = {formatCurrencyDE(line.lineTotal)}
              </li>
            ))}
            {deductedAmounts(invoice.deductions).map((amount) => (
              <li key={`${amount.invoiceId}-${amount.taxRate}`}>
                {STRINGS.invoices.totalsDeduction(
                  amount.number,
                  formatCalendarDateDE(amount.issueDate),
                  amount.taxRate,
                )}
                : {formatCurrencyDE(-amount.net)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function Files({ data, files }: { data: OverviewData; files: EnvelopeAttachment[] }) {
  const documents = files.filter((f) => f.kind === 'binary');
  const photos = files.filter((f) => f.kind === 'photo');
  const videos = files.filter((f) => f.kind === 'video');
  const href = (file: EnvelopeAttachment) => hrefOf(data.pathById.get(file.id)!);
  const facts = (file: EnvelopeAttachment) => `${labelOf(file)} · ${formatDateDE(file.createdAt)}`;
  return (
    <>
      {documents.length > 0 && (
        <>
          <h5>{T.documents}</h5>
          <ul className="plain">
            {documents.map((file) => (
              <li key={file.id}>
                <a href={href(file)}>{file.fileName}</a> <span className="meta">{facts(file)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {photos.length > 0 && (
        <>
          <h5>{T.photosCount(photos.length)}</h5>
          <div className="photos">
            {photos.map((file) => (
              <a key={file.id} href={href(file)}>
                <img loading="lazy" src={href(file)} alt={file.fileName} />
                <span>{facts(file)}</span>
              </a>
            ))}
          </div>
        </>
      )}
      {videos.length > 0 && (
        <>
          <h5>{T.videosCount(videos.length)}</h5>
          <div className="videos">
            {videos.map((file) => (
              <a key={file.id} href={href(file)}>
                <span className="play" aria-hidden="true">
                  ▶
                </span>
                <span className="name">{file.fileName}</span>
                <span>{facts(file)}</span>
              </a>
            ))}
          </div>
        </>
      )}
    </>
  );
}

export function Project({ data, project }: { data: OverviewData; project: EnvelopeProject }) {
  const messages = data.messagesOf.get(project.id) ?? [];
  const invoices = data.invoicesOf.get(project.id) ?? [];
  const files = data.filesOf.get(project.id) ?? [];
  const { plannedStart, plannedEnd, estimatedValue } = project;
  return (
    <article className="project" id={`p-${project.id}`}>
      <h4>
        <span className="no">{project.number}</span> {project.title}
        <span className="state">{STATE_CONFIG_MAP[project.status].label}</span>
        {project.deleted && <span className="state">{STRINGS.projects.archivedBadge}</span>}
      </h4>
      <dl>
        <Field
          name={STRINGS.projects.siteAddressLabel}
          value={formatAddress(project.siteAddress)}
        />
        <Field
          name={T.plannedDates}
          value={plannedStart && formatDateRange(plannedStart, plannedEnd ?? undefined)}
        />
        <Field name={STRINGS.ui.workers} value={data.workersOf.get(project.id)?.join(', ')} />
        <Field
          name={STRINGS.ui.estimatedValue}
          value={estimatedValue && formatCurrencyDE(Number(estimatedValue))}
        />
        <Field name={T.notes} value={project.notes} />
      </dl>
      {messages.length > 0 && (
        <>
          <h5>{STRINGS.messages.heading}</h5>
          <ul className="plain">
            {messages.map((message) => (
              <li key={message.id}>
                <span className="meta">
                  {data.userNames.get(message.createdBy ?? '') ?? STRINGS.audit.userNeutral},{' '}
                  {formatMessageTimeDE(message.createdAt)}
                </span>
                <div className="text">{message.text}</div>
              </li>
            ))}
          </ul>
        </>
      )}
      {invoices.length > 0 && (
        <>
          <h5>{T.invoices}</h5>
          <ul className="plain">
            {invoices.map((invoice) => (
              <Invoice key={invoice.id} data={data} invoice={invoice} />
            ))}
          </ul>
        </>
      )}
      <Files data={data} files={files} />
      {data.missingOf.get(project.id)?.map((file) => (
        <p className="gap" key={file.attachmentId}>
          {T.missingFile(file.fileName)}
        </p>
      ))}
    </article>
  );
}
