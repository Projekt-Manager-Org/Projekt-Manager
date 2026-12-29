/**
 * Email extraction modal — paste email text, extract customer + project data.
 *
 * Opened from a button in the Header. Contains a textarea for the email,
 * extracted customer/project fields for review, and a sequential save
 * (customer first, then project with returned customerId). See ADR-0015/0016.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  extractFromEmail,
  searchCustomers,
  createCustomerFromExtraction,
  createProjectFromExtraction,
} from '@/state/extractionActions';
import { useCustomerStore } from '@/state/customerStore';
import { confirmNewCustomerName } from '@/state/duplicateCustomer';
import { isNumberTaken, useProjectManagementStore } from '@/state/projectManagementStore';
import { useProjectStore } from '@/state/projectStore';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInFlight } from '@/hooks/useInFlight';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { useProjectNumber } from '@/hooks/useProjectNumber';
import { STRINGS } from '@/config/strings';
import type { ExtractedAddress } from '@/state/extractionActions';
import type { Address, Customer } from '@/domain/types';
import { readAddressDraft } from '@/domain/address';
import { LockFieldset } from '../common/LockFieldset';
import { MenuBackdrop } from '../common/MenuBackdrop';
import { ProjectNumberVerdict } from '../management/ProjectNumberVerdict';
import { SiteAddressGroup, type SiteAddressGroupHandle } from '../management/SiteAddressGroup';
import { ignoreEnter } from '../utils/ignoreEnter';
import styles from '../management/Management.module.css';

interface Props {
  onClose: () => void;
}

export function EmailExtractModal({ onClose }: Props) {
  const fieldId = useId();
  // Extraction state
  const [emailText, setEmailText] = useState('');
  const [extracted, setExtracted] = useState(false);
  // One lock for both requests: the extraction, then the save. Only the
  // save stores something, so only it holds the dialog open (AC-757).
  const { inFlight, run, whenIdle } = useInFlight();
  const [askingAboutName, setAskingAboutName] = useState(false);
  const extracting = inFlight && !extracted;

  // Customer fields
  const [customerName, setCustomerName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [street, setStreet] = useState('');
  const [zip, setZip] = useState('');
  const [city, setCity] = useState('');

  // Existing customer match
  const [matchSearch, setMatchSearch] = useState('');
  const [matchResults, setMatchResults] = useState<Customer[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [matchDropdownOpen, setMatchDropdownOpen] = useState(false);

  // Project fields
  const [projectTitle, setProjectTitle] = useState('');
  const numberField = useProjectNumber(extracted);
  const projectNumber = numberField.number.trim();
  // Extracted Baustelle (work-site address) seed for the SiteAddressGroup
  // below. Set once when extraction completes; the group owns its own
  // editable draft from that point on. Null seeds the group with toggle ON
  // ("site = customer billing address"), matching the data-model.md §5.1
  // fallback rule for emails that mention only one address. A part the
  // email lacks is null; AC-485 has the user complete it.
  const [extractedSiteAddress, setExtractedSiteAddress] = useState<ExtractedAddress | null>(null);
  // AC-485 partial-fill validation hint, set by handleSave on a partial read.
  const [siteAddressError, setSiteAddressError] = useState<string | null>(null);

  // Save state
  const [error, setError] = useState<string | null>(null);

  // Client-supplied UUIDs for idempotent create. Generated once per modal
  // instance (on mount) and stable across re-renders and retries. The
  // customer id is only used when the user creates a new customer; the
  // project id is only used when a project is actually being created. A
  // single stable id per slot lets a retry after a transient failure
  // collapse to a replay rather than duplicating the row.
  //
  // Freshness across logical opens depends on the parent unmounting the
  // modal between opens (see Header.tsx — `{extractOpen && <Modal/>}`).
  // If a future refactor keeps the modal mounted for transitions, these
  // refs would reuse UUIDs across logical opens — breaking idempotency
  // by turning a fresh create into a replay against a stale id.
  const customerCreateIdRef = useRef<string>(crypto.randomUUID());
  const projectCreateIdRef = useRef<string>(crypto.randomUUID());

  // Imperative handle on the Baustelle group — read at submit time so the
  // group owns its draft and the parent never reaches into its internals.
  const siteAddressRef = useRef<SiteAddressGroupHandle | null>(null);

  const fetchCustomers = useCustomerStore((s) => s.fetchCustomers);
  const fetchMgmtProjects = useProjectManagementStore((s) => s.fetchProjects);

  // The review step cannot be reached without an e-mail text, so the text alone
  // tells whether something would be lost.
  const { askFirst } = useUnsavedInput(emailText, {
    // Nothing is sent before the user has answered about the name.
    saving: inFlight && extracted && !askingAboutName,
    // The header holds this dialog, and it stays on a view change.
    onDiscard: onClose,
  });
  const askedClose = askFirst(onClose);
  const safeClose = extracted ? whenIdle(askedClose) : askedClose;

  useEscapeKey(safeClose);

  // Search for existing customers when match search changes.
  // Empty search is handled via derivation (effectiveMatchResults below)
  // to avoid synchronous setState inside the effect body.
  useEffect(() => {
    if (!matchSearch.trim()) return;
    // A response for replaced text must not offer its customers (#1357).
    let superseded = false;
    const timer = setTimeout(async () => {
      const results = await searchCustomers(matchSearch);
      if (!superseded) setMatchResults(results);
    }, 300);
    return () => {
      superseded = true;
      clearTimeout(timer);
    };
  }, [matchSearch]);

  // When search is empty, suppress stale results without a synchronous setState.
  // Memoized so downstream useMemo deps (customerAddressPreview) only invalidate
  // when the underlying inputs actually change — a fresh `[]` literal each render
  // would re-fire dependents on every keystroke.
  const effectiveMatchResults = useMemo(
    () => (matchSearch.trim() ? matchResults : []),
    [matchSearch, matchResults],
  );
  const matchListOpen = matchDropdownOpen && !inFlight && effectiveMatchResults.length > 0;
  useEscapeKey(() => setMatchDropdownOpen(false), matchListOpen);

  const handleExtract = async () => {
    if (!emailText.trim()) return;
    setError(null);

    const result = await run(() => extractFromEmail(emailText));
    if (!result) return; // refused, or this form was left
    if (!result.ok) {
      setError(result.error.message);
      return;
    }

    const { customer, project } = result.data;
    setCustomerName(customer.name ?? '');
    setPhone(customer.phone ?? '');
    setEmail(customer.email ?? '');
    setStreet(customer.street ?? '');
    setZip(customer.zip ?? '');
    setCity(customer.city ?? '');
    setMatchSearch(customer.name ?? '');
    setProjectTitle(project.title ?? '');
    setExtractedSiteAddress(project.siteAddress);
    setExtracted(true);
  };

  // Customer address fed to SiteAddressGroup as the disabled-toggle-ON
  // preview. Reflects either the matched existing customer's address or
  // the operator's typed draft for a new customer. Reactive — switching
  // matches or editing the typed address updates the preview live.
  const customerAddressPreview = useMemo<Address | null>(() => {
    if (selectedCustomerId) {
      return effectiveMatchResults.find((c) => c.id === selectedCustomerId)?.address ?? null;
    }
    const s = street.trim();
    const z = zip.trim();
    const c = city.trim();
    return s && z && c ? { street: s, zip: z, city: c } : null;
  }, [selectedCustomerId, effectiveMatchResults, street, zip, city]);

  const handleSave = async () => {
    setError(null);

    // AC-485: all-or-none on the Baustelle group. Read the draft *before*
    // any network call so a partial fill blocks the save without creating
    // a stranded customer row from step 1.
    const siteResult = siteAddressRef.current?.read() ?? { kind: 'valid' as const, value: null };
    if (siteResult.kind === 'partial') {
      setSiteAddressError(STRINGS.projects.siteAddressPartial);
      return;
    }
    setSiteAddressError(null);

    // AC-866: without a title no project is stored, so the inquiry of an
    // existing customer or the Baustelle would be lost. A customer this form
    // has just stored itself, before its project failed, may stay without one.
    const existingSelected =
      selectedCustomerId !== null && selectedCustomerId !== customerCreateIdRef.current;
    if (!projectTitle.trim() && (existingSelected || siteResult.value)) {
      setError(STRINGS.projects.titleRequired);
      return;
    }
    // AC-866: checked before the customer is stored.
    if (projectTitle.trim() && !projectNumber) {
      setError(STRINGS.projects.numberRequired);
      return;
    }

    const failure = await run(
      async (hasLeft) => {
        let custId = selectedCustomerId;

        // Step 1: create customer if no existing match selected
        if (!custId) {
          if (!customerName.trim()) {
            return { message: STRINGS.customers.nameRequired };
          }

          const addressDraft = readAddressDraft(street, zip, city);
          if (addressDraft.kind === 'partial') {
            return { message: STRINGS.customers.addressPartial };
          }

          const check = await confirmNewCustomerName(customerName, customerCreateIdRef.current, {
            onAsking: setAskingAboutName,
            hasLeft,
          });
          if (!check.proceed) {
            return { message: check.error };
          }

          const custResult = await createCustomerFromExtraction({
            id: customerCreateIdRef.current,
            name: customerName.trim(),
            phone: phone.trim() || null,
            email: email.trim() || null,
            address: addressDraft.value,
          });

          if (!custResult.ok) {
            return { message: custResult.error.message };
          }

          custId = custResult.data.id;
          // Record the committed id so a subsequent retry (e.g. project step
          // below failed transiently) skips the customer-create branch and
          // uses the existing row instead of replaying the create — which
          // would either waste an idempotent call or, if the user edited a
          // field between attempts, provoke an IDEMPOTENCY_CONFLICT.
          setSelectedCustomerId(custId);
        }

        // Step 2: create project if title is provided
        if (projectTitle.trim()) {
          const projResult = await createProjectFromExtraction({
            id: projectCreateIdRef.current,
            number: projectNumber,
            title: projectTitle.trim(),
            customerId: custId,
            siteAddress: siteResult.value,
          });

          if (!projResult.ok) {
            setError(projResult.error.message);
            if (isNumberTaken(projResult.error)) await numberField.replaceTaken();
            // Customer was already created — that's fine, it's a real customer
            return { message: projResult.error.message };
          }
        }

        // Refresh stores
        fetchCustomers();
        fetchMgmtProjects();
        useProjectStore.getState().fetchProjects();
        return null;
      },
      (late) => late?.message ?? null,
    );

    if (failure === undefined) return; // refused, or this dialog was left
    if (failure) setError(failure.message);
    else onClose();
  };

  return (
    <div className={styles.formOverlay}>
      <form
        className={`${styles.formPanel} ${styles.formPanelTall}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!extracted) {
            if (!emailText.trim()) return;
            void handleExtract();
          } else {
            if (!selectedCustomerId && !customerName.trim()) return;
            void handleSave();
          }
        }}
      >
        <LockFieldset locked={inFlight && extracted}>
          <h2 className={styles.formTitle}>{STRINGS.ui.extractEmail}</h2>

          {!extracted ? (
            <>
              <div className={styles.formGroup}>
                <textarea
                  className={styles.formTextarea}
                  value={emailText}
                  onChange={(e) => setEmailText(e.target.value)}
                  placeholder={STRINGS.ui.extractPlaceholder}
                  rows={10}
                  disabled={extracting}
                  autoFocus
                  data-testid="extract-email-input"
                />
              </div>

              {error && <div className={styles.error}>{error}</div>}

              <div className={styles.formActions}>
                <button type="button" className={styles.cancelButton} onClick={safeClose}>
                  {STRINGS.ui.cancel}
                </button>
                <button
                  type="submit"
                  className={styles.submitButton}
                  disabled={extracting || !emailText.trim()}
                  data-testid="extract-submit"
                >
                  {extracting ? (
                    <>
                      <span className={styles.spinner} />
                      {STRINGS.ui.extracting}
                    </>
                  ) : (
                    <>
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{ verticalAlign: 'middle', marginRight: 6 }}
                      >
                        <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3z" />
                        <path d="M5 3v4" />
                        <path d="M19 17v4" />
                        <path d="M3 5h4" />
                        <path d="M17 19h4" />
                      </svg>
                      {STRINGS.ui.extractButton}
                    </>
                  )}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className={styles.formFields}>
                {/* Customer section */}
                <h3>{STRINGS.ui.customerData}</h3>

                {/* Existing customer search */}
                <div className={styles.formGroup}>
                  <label className={styles.formLabel} htmlFor={`${fieldId}-existingCustomer`}>
                    {STRINGS.ui.existingCustomer}
                  </label>
                  <div className={styles.selectWrapper}>
                    <input
                      id={`${fieldId}-existingCustomer`}
                      className={styles.formInput}
                      value={
                        selectedCustomerId
                          ? (effectiveMatchResults.find((c) => c.id === selectedCustomerId)?.name ??
                            matchSearch)
                          : matchSearch
                      }
                      onChange={(e) => {
                        setMatchSearch(e.target.value);
                        setSelectedCustomerId(null);
                        setMatchDropdownOpen(true);
                      }}
                      onKeyDown={ignoreEnter}
                      onClick={() => effectiveMatchResults.length > 0 && setMatchDropdownOpen(true)}
                      placeholder={STRINGS.ui.search}
                      data-testid="extract-customer-search"
                    />
                    {matchListOpen && (
                      <>
                        <MenuBackdrop onClose={() => setMatchDropdownOpen(false)} />
                        <div className={styles.selectDropdown}>
                          {effectiveMatchResults.map((c) => (
                            <div
                              key={c.id}
                              className={styles.selectOption}
                              onClick={() => {
                                setSelectedCustomerId(c.id);
                                setMatchSearch(c.name);
                                setMatchDropdownOpen(false);
                              }}
                            >
                              {c.name}
                              {c.phone ? ` — ${c.phone}` : ''}
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {!selectedCustomerId && (
                  <>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel} htmlFor={`${fieldId}-name`}>
                        {STRINGS.ui.name} *
                      </label>
                      <input
                        id={`${fieldId}-name`}
                        className={styles.formInput}
                        value={customerName}
                        onChange={(e) => setCustomerName(e.target.value)}
                        data-testid="extract-customer-name"
                      />
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel} htmlFor={`${fieldId}-street`}>
                        {STRINGS.ui.street}
                      </label>
                      <input
                        id={`${fieldId}-street`}
                        className={styles.formInput}
                        value={street}
                        onChange={(e) => setStreet(e.target.value)}
                      />
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel} htmlFor={`${fieldId}-zip`}>
                        {STRINGS.ui.zip}
                      </label>
                      <input
                        id={`${fieldId}-zip`}
                        className={styles.formInput}
                        value={zip}
                        onChange={(e) => setZip(e.target.value)}
                      />
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel} htmlFor={`${fieldId}-city`}>
                        {STRINGS.ui.city}
                      </label>
                      <input
                        id={`${fieldId}-city`}
                        className={styles.formInput}
                        value={city}
                        onChange={(e) => setCity(e.target.value)}
                      />
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel} htmlFor={`${fieldId}-phone`}>
                        {STRINGS.ui.phone}
                      </label>
                      <input
                        id={`${fieldId}-phone`}
                        className={styles.formInput}
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                      />
                    </div>
                    <div className={styles.formGroup}>
                      <label className={styles.formLabel} htmlFor={`${fieldId}-email`}>
                        {STRINGS.ui.email}
                      </label>
                      <input
                        id={`${fieldId}-email`}
                        className={styles.formInput}
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </div>
                  </>
                )}

                {/* Project section */}
                <h3>{STRINGS.ui.projectData}</h3>

                <div className={styles.formGroup}>
                  <label className={styles.formLabel} htmlFor={`${fieldId}-number`}>
                    {STRINGS.ui.number}
                  </label>
                  <input
                    id={`${fieldId}-number`}
                    className={styles.formInput}
                    value={numberField.number}
                    onChange={(e) => numberField.type(e.target.value)}
                    onBlur={numberField.check}
                    data-testid="extract-project-number"
                  />
                  <ProjectNumberVerdict status={numberField.status} number={projectNumber} />
                </div>

                <div className={styles.formGroup}>
                  <label className={styles.formLabel} htmlFor={`${fieldId}-title`}>
                    {STRINGS.ui.title}
                  </label>
                  <input
                    id={`${fieldId}-title`}
                    className={styles.formInput}
                    value={projectTitle}
                    onChange={(e) => setProjectTitle(e.target.value)}
                    data-testid="extract-project-title"
                  />
                </div>

                <SiteAddressGroup
                  initial={extractedSiteAddress}
                  customerAddress={customerAddressPreview}
                  handleRef={siteAddressRef}
                />
              </div>

              {siteAddressError && (
                <div
                  className={styles.error}
                  data-testid="extract-project-site-address-error"
                  role="status"
                >
                  {siteAddressError}
                </div>
              )}

              {error && <div className={styles.error}>{error}</div>}

              <div className={styles.formActions}>
                <button type="button" className={styles.cancelButton} onClick={safeClose}>
                  {STRINGS.ui.cancel}
                </button>
                <button
                  type="submit"
                  className={styles.submitButton}
                  disabled={!selectedCustomerId && !customerName.trim()}
                  data-testid="extract-save"
                >
                  {STRINGS.ui.save}
                </button>
              </div>
            </>
          )}
        </LockFieldset>
      </form>
    </div>
  );
}
