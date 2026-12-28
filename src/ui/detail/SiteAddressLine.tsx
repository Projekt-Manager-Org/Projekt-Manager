/**
 * `Baustelle` line — shared between the quick-glance Project Detail
 * Panel ([workflow-views.md §8.4]) and the Project Detail Page
 * ([project-detail.md §8.15.2]), so that both show the same address. On the
 * page the address is a button for a user who may change it.
 *
 * Render rules (AC-489, AC-490, AC-283):
 *   - `project.siteAddress` non-null → `street, zip city` from
 *     `project.siteAddress`. No fallback hint.
 *   - `project.siteAddress` null + `customer.address` present →
 *     customer's `street, zip city` followed by inline German hint
 *     `(Kundenadresse)`.
 *   - Both absent → `Keine Adresse`. No map link.
 *
 * The map link is rendered exactly once on whichever address is
 * displayed; it is omitted when neither address is present.
 */

import { STRINGS } from '@/config/strings';
import type { Address, Project } from '@/domain/types';
import { DetailFieldButton } from './DetailFieldButton';
import panelStyles from './ProjectDetailPanel.module.css';
import pageStyles from './ProjectDetail.module.css';

type Variant = 'panel' | 'page';

interface Props {
  project: Project;
  /**
   * Surface picker — drives the wrapper testid AND which CSS-module
   * classnames the line uses (panel = `.section/.sectionLabel/...`,
   * page = `.coreField/.coreLabel/...`).
   */
  variant: Variant;
  /** Makes the address the button that opens its dialog. */
  onEdit?: () => void;
}

interface SurfaceClasses {
  wrapper: string;
  label: string;
  value: string;
  link: string;
  hint?: string;
}

const PANEL_CLASSES: SurfaceClasses = {
  wrapper: panelStyles.section,
  label: panelStyles.sectionLabel,
  value: panelStyles.fieldValue,
  link: panelStyles.link,
};

const PAGE_CLASSES: SurfaceClasses = {
  wrapper: pageStyles.coreField,
  label: pageStyles.coreLabel,
  value: pageStyles.coreValue,
  link: pageStyles.coreContactLink,
};

const TEST_IDS: Record<Variant, string> = {
  panel: 'detail-site-address',
  page: 'project-detail-site-address',
};

function mapsUrlFor(address: Address): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${address.street} ${address.zip} ${address.city}`,
  )}`;
}

export function SiteAddressLine({ project, variant, onEdit }: Props) {
  const classes = variant === 'panel' ? PANEL_CLASSES : PAGE_CLASSES;
  const testId = TEST_IDS[variant];

  const site = project.siteAddress;
  const customerAddress = project.customer?.address ?? null;

  // Pick the address actually shown — siteAddress wins when present;
  // otherwise the customer's billing address stands in as a fallback.
  const shown: Address | null = site ?? customerAddress;
  const isFallback = site === null && customerAddress !== null;

  const text = shown ? (
    <>
      {shown.street}, {shown.zip} {shown.city}
      {isFallback && <> {STRINGS.projects.siteAddressFallbackHint}</>}
    </>
  ) : (
    STRINGS.projects.siteAddressNone
  );
  const mapLink = shown && (
    <a className={classes.link} href={mapsUrlFor(shown)} target="_blank" rel="noopener noreferrer">
      {STRINGS.ui.openMaps}
    </a>
  );

  return (
    <div className={classes.wrapper} data-testid={testId}>
      <div className={classes.label}>{STRINGS.projects.siteAddressLabel}</div>
      {onEdit ? (
        <>
          <DetailFieldButton onClick={onEdit} testId={`${testId}-edit`}>
            {text}
          </DetailFieldButton>
          {mapLink}
        </>
      ) : (
        <div className={classes.value}>
          {text} {mapLink}
        </div>
      )}
    </div>
  );
}
