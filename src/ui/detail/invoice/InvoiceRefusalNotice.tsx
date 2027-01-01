/** Why `Ausstellen` or `Verwerfen` was refused (AC-837, AC-948). */

import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { STRINGS } from '@/config/strings';
import { missingDraftFields, missingProfileFields, type InvoiceRefusal } from './invoiceRefusal';
import styles from './InvoiceSection.module.css';

export function InvoiceRefusalNotice({ refusal }: { refusal: InvoiceRefusal }) {
  const ref = useRef<HTMLDivElement>(null);
  // The clicked button may stand at the edge of the screen.
  useEffect(() => {
    // Without a return value: Chromium's is a promise, not a cleanup function.
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [refusal]);

  const inDraft = missingDraftFields(refusal);
  const inProfile = missingProfileFields(refusal);

  return (
    <div ref={ref} className={styles.refusal}>
      {inProfile.length > 0 ? (
        <div
          className={styles.companyProfileBanner}
          role="status"
          data-testid="invoice-company-profile-required-banner"
        >
          <h4 className={styles.companyProfileBannerHeading}>
            {STRINGS.invoices.companyProfileBannerHeading}
          </h4>
          <p>{STRINGS.invoices.companyProfileBannerBody(inProfile.join(', '))}</p>
          <Link
            to="/rechnungen"
            className={styles.companyProfileBannerLink}
            data-testid="invoice-company-profile-link"
          >
            {STRINGS.invoices.companyProfileBannerLink}
          </Link>
        </div>
      ) : (
        <div className={styles.errorBanner} role="alert">
          {inDraft.length > 0
            ? STRINGS.invoices.issueMissingDraftFields(inDraft.join(', '))
            : refusal.message}
        </div>
      )}
    </div>
  );
}
