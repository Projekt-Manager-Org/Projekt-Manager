/**
 * The number the create form and the review form of the email intake fill in
 * (AC-894, AC-895). How the server finds it: projects-next-number.test.ts.
 * That it is no unsaved input: dialogs.test.tsx.
 *
 * <App /> with the real stores and API client; only `fetch` is stubbed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { STRINGS } from '@/config/strings';
import { deferred } from '@/test/dialogInFlight';
import { CUSTOMER, NEXT_NUMBER, openAs, PROJECTS, stubServer } from '@/test/stubbedApp';

const NEXT = '/api/projects/next-number';
const LATER_NUMBER = '2026-021';

const FORMS = [
  {
    form: 'create form',
    open: async () => {
      openAs('office', '/projects');
      await userEvent.click(await screen.findByTestId('project-create-button'));
    },
    number: 'project-number-input',
    title: 'project-title-input',
    submit: 'project-submit',
    customersStored: 0,
    fill: async () => {
      await userEvent.type(screen.getByTestId('project-title-input'), 'Dach');
      const customer = within(screen.getByTestId('project-customer-select'));
      await userEvent.click(customer.getByRole('combobox'));
      await userEvent.click(await customer.findByText(CUSTOMER.name));
    },
  },
  {
    form: 'email intake',
    open: async () => {
      openAs('office', '/projects');
      await userEvent.click(await screen.findByTestId('extract-button'));
      await userEvent.type(screen.getByTestId('extract-email-input'), 'Anfrage');
      await userEvent.click(screen.getByTestId('extract-submit'));
      await screen.findByTestId('extract-project-number');
    },
    number: 'extract-project-number',
    title: 'extract-project-title',
    submit: 'extract-save',
    customersStored: 1,
    // The extraction found the title and the name of a new customer.
    fill: async () => {},
  },
];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const taken = (number: string) =>
  json({ code: 'CONFLICT', message: STRINGS.projects.duplicateNumber(number) }, 409);

/** Answers the extraction and the new customer; `create` answers each project sent. */
function serve(
  answers: Record<string, unknown>,
  create: (body: { number: string }) => Response = () => json(PROJECTS[0], 201),
) {
  const sent: Record<'customers' | 'projects', Record<string, unknown>[]> = {
    customers: [],
    projects: [],
  };
  stubServer({
    answers,
    write: (body) => {
      if ('text' in body) {
        const nothing = { phone: null, email: null, street: null, zip: null, city: null };
        return json({
          customer: { ...nothing, name: 'Neue Firma' },
          project: { title: 'Dach', siteAddress: null },
        });
      }
      if ('number' in body) {
        sent.projects.push(body);
        return create(body as { number: string });
      }
      sent.customers.push(body);
      return json(body, 201);
    },
  });
  return sent;
}

const numberFrom = (...numbers: string[]) => {
  let asked = 0;
  return { [NEXT]: () => ({ number: numbers[Math.min(asked++, numbers.length - 1)] }) };
};

afterEach(() => vi.unstubAllGlobals());

describe.each(FORMS)('the project number of the $form', (form) => {
  const { open, number, title, submit, customersStored, fill } = form;
  const field = () => screen.getByTestId(number);
  const save = () => userEvent.click(screen.getByTestId(submit));
  const filledIn = (value: string) => waitFor(() => expect(field()).toHaveValue(value));

  it('AC-894: is the next one, unasked', async () => {
    serve({});
    await open();

    await filledIn(NEXT_NUMBER);
  });

  it('AC-894: stays as the user left it when the next one arrives late', async () => {
    const late = deferred<{ number: string }>();
    serve({ [NEXT]: () => late.promise });
    await open();
    await userEvent.type(field(), '7');
    await userEvent.clear(field());

    await act(async () => late.resolve({ number: NEXT_NUMBER }));

    expect(field()).toHaveValue('');
  });

  it('AC-895: is replaced by the next one when taken, and the rest is kept', async () => {
    const sent = serve(numberFrom(NEXT_NUMBER, LATER_NUMBER), (body) =>
      body.number === NEXT_NUMBER ? taken(body.number) : json(PROJECTS[0], 201),
    );
    await open();
    await filledIn(NEXT_NUMBER);
    await fill();
    await save();

    await filledIn(LATER_NUMBER);
    expect(screen.getByText(STRINGS.projects.duplicateNumber(NEXT_NUMBER))).toBeInTheDocument();
    expect(screen.getByTestId(title)).toHaveValue('Dach');
    // The user, not the form, saves the new number.
    expect(sent.projects).toHaveLength(1);

    await save();

    await waitFor(() => expect(sent.projects).toHaveLength(2));
    const [first, second] = sent.projects;
    expect(second).toEqual({ ...first, number: LATER_NUMBER });
    expect(sent.customers).toHaveLength(customersStored);
  });

  it('AC-895: stays when the user typed it and it is taken', async () => {
    const sent = serve(numberFrom(NEXT_NUMBER, LATER_NUMBER), (body) => taken(body.number));
    await open();
    await filledIn(NEXT_NUMBER);
    await userEvent.clear(field());
    await userEvent.type(field(), 'P-1');
    await userEvent.tab();
    await screen.findByTestId('project-number-available');
    await fill();
    await save();
    await screen.findAllByText(STRINGS.projects.duplicateNumber('P-1'));
    expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();

    await save();

    await waitFor(() => expect(sent.projects.map((p) => p.number)).toEqual(['P-1', 'P-1']));
  });

  // The project may be stored: another number would no longer match it.
  it('AC-811: is sent again after the answer was lost', async () => {
    const sent = serve(numberFrom(NEXT_NUMBER, LATER_NUMBER), () => {
      throw new TypeError('Failed to fetch');
    });
    await open();
    await filledIn(NEXT_NUMBER);
    await fill();
    await save();
    await screen.findByText(STRINGS.errors.networkError);

    await save();

    await waitFor(() => expect(sent.projects).toHaveLength(2));
    expect(sent.projects[1]).toEqual(sent.projects[0]);
  });

  it('#1512: can be typed when the next one could not be loaded', async () => {
    const sent = serve({ [NEXT]: () => json({ code: 'SERVER_ERROR', message: '' }, 500) });
    await open();
    await fill();
    expect(field()).toHaveValue('');
    await userEvent.type(field(), 'P-1');
    await save();

    await waitFor(() => expect(sent.projects.map((p) => p.number)).toEqual(['P-1']));
  });
});

it('#1512: the verdict on a number goes when the next one replaces it', async () => {
  const [form] = FORMS;
  serve(numberFrom(NEXT_NUMBER, LATER_NUMBER), (body) => taken(body.number));
  await form!.open();
  const field = screen.getByTestId(form!.number);
  await waitFor(() => expect(field).toHaveValue(NEXT_NUMBER));
  await userEvent.click(field);
  await userEvent.tab();
  await screen.findByTestId('project-number-available');

  await form!.fill();
  await userEvent.click(screen.getByTestId(form!.submit));

  await waitFor(() => expect(field).toHaveValue(LATER_NUMBER));
  expect(screen.queryByTestId('project-number-available')).not.toBeInTheDocument();
});
