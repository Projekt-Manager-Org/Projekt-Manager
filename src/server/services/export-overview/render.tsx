/**
 * `Übersicht.html` of the export archive: the business data as a page a
 * browser opens without the application (data-model.md §5.8 "Overview").
 *
 * Rendered with React for its escaping (AC-912): everything from the data is a
 * child or an attribute value, and a link leads into the archive only.
 *
 * Rendered project by project: whole, the page of a deployment with many
 * photos needs more memory than the app has (#1548).
 */

import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement, ReactNode } from 'react';

import { STATE_CONFIG_MAP } from '../../../config/stateConfig.js';
import { STRINGS } from '../../../config/strings.js';
import type { EnvelopeCustomer, EnvelopeProject } from '../../../domain/dataExchange.js';
import {
  formatCalendarDateDE,
  formatCurrencyDE,
  formatMessageTimeDE,
} from '../../../domain/dateFormat.js';
import { OVERVIEW_CSS, OVERVIEW_SEARCH } from './assets.js';
import { indexed, type ExportOverviewInput, type OverviewData } from './data.js';
import { Field, formatAddress, InvoiceLink, Project, ProjectLink } from './project.js';

const T = STRINGS.exportOverview;

/** Where `renderAround` puts the parts. No text from the data can look like it: React escapes `<`. */
const SLOT = '<template id="parts"></template>';
const Slot = () => <template id="parts" />;

/** `frame` with `parts` in the place of its `<Slot />`. */
function* renderAround(frame: ReactElement, parts: Iterable<string>): Generator<string> {
  const [before, after] = renderToStaticMarkup(frame).split(SLOT);
  yield before!;
  yield* parts;
  yield after!;
}

function* customerParts(data: OverviewData): Generator<string> {
  for (const customer of data.customers.values()) {
    const projects = data.projectsOf.get(customer.id) ?? [];
    yield* renderAround(
      <Customer customer={customer} hasProjects={projects.length > 0} />,
      projectParts(data, projects),
    );
  }
}

function* projectParts(data: OverviewData, projects: EnvelopeProject[]): Generator<string> {
  for (const project of projects) {
    yield renderToStaticMarkup(<Project data={data} project={project} />);
  }
}

function Customer(props: { customer: EnvelopeCustomer; hasProjects: boolean }) {
  const { customer, hasProjects } = props;
  return (
    <section className="customer" id={`k-${customer.id}`} data-find="">
      <h3>{customer.name}</h3>
      <dl>
        <Field name={T.phone} value={customer.phone ?? T.none} />
        <Field name={T.email} value={customer.email ?? T.none} />
        <Field name={T.address} value={formatAddress(customer.address) ?? T.none} />
        <Field name={STRINGS.invoices.formRecipientUstId} value={customer.ustId} />
        <Field name={T.notes} value={customer.notes} />
      </dl>
      <Slot />
      {!hasProjects && <p className="meta">{T.noProjects}</p>}
    </section>
  );
}

function OpenInvoices({ data }: { data: OverviewData }) {
  const valid = data.invoices.filter((i) => i.status === 'issued' && !i.cancellationOf);
  // A final invoice also bills what is still unpaid on an Abschlagsrechnung.
  const finallyBilled = new Set(valid.filter((i) => i.type === 'final').map((i) => i.projectId));
  const open = valid.filter(
    (i) =>
      data.projects.get(i.projectId)!.status !== 'erledigt' &&
      (i.type === 'final' || !finallyBilled.has(i.projectId)),
  );
  return (
    <div className="part">
      <h2 id="rechnungen">{T.openInvoices}</h2>
      <p className="meta">{T.openInvoicesHint}</p>
      {open.length === 0 ? (
        <p>{T.noOpenInvoices}</p>
      ) : (
        <Table head={[T.invoice, T.date, T.customer, T.project, T.projectState]} amount={T.amount}>
          {open.map((invoice) => {
            const project = data.projects.get(invoice.projectId)!;
            const customer = data.customers.get(project.customerId)!;
            return (
              <tr key={invoice.id} data-find="">
                <td>
                  <InvoiceLink data={data} invoice={invoice} />
                </td>
                <td>{invoice.issueDate && formatCalendarDateDE(invoice.issueDate)}</td>
                <td>
                  <a href={`#k-${customer.id}`}>{customer.name}</a>
                </td>
                <td>
                  <ProjectLink project={project} />
                </td>
                <td>{STATE_CONFIG_MAP[project.status].label}</td>
                <td className="num">{formatCurrencyDE(invoice.totals.grossGrandTotal)}</td>
              </tr>
            );
          })}
        </Table>
      )}
    </div>
  );
}

function Table(props: { head: string[]; amount?: string; children: ReactNode }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {props.head.map((name) => (
              <th key={name}>{name}</th>
            ))}
            {props.amount && <th className="num">{props.amount}</th>}
          </tr>
        </thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  );
}

function ProjectIndex({ data }: { data: OverviewData }) {
  return (
    <div className="part">
      <h2 id="projekte">{T.projectsCount(data.projects.size)}</h2>
      <Table head={[T.number, T.project, T.customer, T.state]}>
        {[...data.projects.values()].map((project) => (
          <tr key={project.id} data-find="">
            <td>{project.number}</td>
            <td>
              <a href={`#p-${project.id}`}>{project.title}</a>
            </td>
            <td>{data.customers.get(project.customerId)!.name}</td>
            <td>{STATE_CONFIG_MAP[project.status].label}</td>
          </tr>
        ))}
      </Table>
    </div>
  );
}

function Missing({ data }: { data: OverviewData }) {
  if (data.missing.length === 0) return null;
  return (
    <div className="gaps">
      <p className="gap">
        {STRINGS.dataExchange.exportMissing(
          data.missing.length,
          data.pathById.size + data.missing.length,
        )}
      </p>
      <ul>
        {data.missing.map((file) => (
          <li key={file.attachmentId}>
            {file.fileName} – <ProjectLink project={data.projects.get(file.projectId)!} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Page({ data }: { data: OverviewData }) {
  const title = T.title(data.envelope.company_profile[0]!.companyName);
  return (
    <html lang="de">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>{title}</title>
        <style dangerouslySetInnerHTML={{ __html: OVERVIEW_CSS }} />
      </head>
      <body>
        <header>
          <div>
            <h1>{title}</h1>
            <p className="asOf">
              {T.asOfLabel}{' '}
              <strong>{T.asOf(formatMessageTimeDE(data.envelope.exported_at))}</strong>.{' '}
              {T.asOfHint}
            </p>
            <p className="meta">{T.unpackHint}</p>
          </div>
        </header>
        <div className="bar">
          <div className="bar-inner">
            <span className="search">
              <input
                id="suche"
                type="search"
                placeholder={T.searchPlaceholder}
                aria-label={T.search}
              />
              <button
                type="button"
                id="leeren"
                aria-label={T.clearSearch}
                title={T.clearSearch}
                hidden
              >
                ×
              </button>
            </span>
            <a href="#rechnungen">{T.openInvoices}</a>
            <a href="#kunden">{T.customers}</a>
            <a href="#projekte">{T.projects}</a>
          </div>
        </div>
        <main>
          <Missing data={data} />
          <p id="nichts" hidden>
            {T.nothingFound}
          </p>
          <OpenInvoices data={data} />
          <div className="part">
            <h2 id="kunden">{T.customersCount(data.customers.size)}</h2>
            <Slot />
          </div>
          <ProjectIndex data={data} />
          <footer className="meta">
            <p>{T.notIncluded}</p>
            <p>{STRINGS.dataExchange.exportUnencryptedNotice}</p>
            <p>{T.technical}</p>
          </footer>
        </main>
        <script dangerouslySetInnerHTML={{ __html: OVERVIEW_SEARCH }} />
      </body>
    </html>
  );
}

/** The page, in the parts to write one after the other. */
export function* exportOverviewParts(input: ExportOverviewInput): Generator<string> {
  const data = indexed(input);
  yield '<!DOCTYPE html>';
  yield* renderAround(<Page data={data} />, customerParts(data));
}
