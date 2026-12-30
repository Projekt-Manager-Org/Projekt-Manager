-- ---------------------------------------------------------------
-- Invoices — issued-row immutability (data-model.md §6.14, AC-708).
--
-- Backstop below the services, whose own checks answer the user
-- (INVOICE_FROZEN, PROJECT_HAS_INVOICES, CUSTOMER_HAS_INVOICES).
-- Drafts are unconstrained; the services manage their lifecycle.
--
-- UPDATE — permitted on an issued row: the cancellation flip, status
-- 'issued' → 'cancelled', with updated_at / updated_by riding along.
-- Without the flip, both stay frozen too, so an FK
-- `ON DELETE SET NULL` on updated_by fails instead of rewriting.
-- Every other column is rejected, except `version`:
-- `invoices_version_bump_fn` (50-row-version.sql) resets it to its old
-- value instead. A 'cancelled' row is fully frozen.
--
-- `cancellation_reason` is frozen as well: the Storno carries it
-- (data-model.md §5.15), and that row is a fresh INSERT.
--
-- DELETE — rejected on issued and cancelled rows, also when it arrives
-- through the FK cascade from `projects`. TRUNCATE passes: the seed's wipe
-- uses it. Removing rows on purpose: docs/ops/remove-protected-data.md.
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION invoices_enforce_immutability_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  -- Drafts: every column is mutable; the route layer is the only
  -- gate. Short-circuit before the per-column comparisons.
  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;

  -- Cancelled rows: write-once, no further mutation. The cancel
  -- transaction flips status on the original; once cancelled, the
  -- row is fully frozen.
  IF OLD.status = 'cancelled' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'invoices: cancelled rows are write-once at the persistence layer (data-model.md §6.14)',
      ERRCODE = 'P0001';
  END IF;

  -- Issued rows: only the cancellation-flip path (status, updated_at,
  -- updated_by) may mutate. Every other column must be byte-equal
  -- between OLD and NEW.
  IF OLD.status = 'issued' THEN
    -- Status: must stay 'issued' OR flip to 'cancelled'.
    IF NEW.status NOT IN ('issued', 'cancelled') THEN
      RAISE EXCEPTION USING
        MESSAGE = 'invoices: issued rows may only transition status to cancelled (data-model.md §6.14)',
        ERRCODE = 'P0001';
    END IF;

    -- Pin every snapshot column. A regression that adds a new
    -- snapshot column without listing it here would silently
    -- mutate; the column-by-column equality check is the strictest
    -- shape the mechanism can take.
    IF NEW.id              <> OLD.id              THEN RAISE EXCEPTION 'invoices: id frozen on issued rows'              USING ERRCODE = 'P0001'; END IF;
    IF NEW.project_id      <> OLD.project_id      THEN RAISE EXCEPTION 'invoices: project_id frozen on issued rows'      USING ERRCODE = 'P0001'; END IF;
    IF NEW.type            <> OLD.type            THEN RAISE EXCEPTION 'invoices: type frozen on issued rows'            USING ERRCODE = 'P0001'; END IF;
    IF NEW.number          <> OLD.number          THEN RAISE EXCEPTION 'invoices: number frozen on issued rows'          USING ERRCODE = 'P0001'; END IF;
    IF NEW.issue_date      <> OLD.issue_date      THEN RAISE EXCEPTION 'invoices: issue_date frozen on issued rows'      USING ERRCODE = 'P0001'; END IF;
    IF NEW.performance_date IS DISTINCT FROM OLD.performance_date
       THEN RAISE EXCEPTION 'invoices: performance_date frozen on issued rows' USING ERRCODE = 'P0001'; END IF;
    IF NEW.tax_mode        <> OLD.tax_mode        THEN RAISE EXCEPTION 'invoices: tax_mode frozen on issued rows'        USING ERRCODE = 'P0001'; END IF;
    IF NEW.profile         <> OLD.profile         THEN RAISE EXCEPTION 'invoices: profile frozen on issued rows'         USING ERRCODE = 'P0001'; END IF;
    IF NEW.issuer::text    <> OLD.issuer::text    THEN RAISE EXCEPTION 'invoices: issuer frozen on issued rows'          USING ERRCODE = 'P0001'; END IF;
    IF NEW.recipient::text <> OLD.recipient::text THEN RAISE EXCEPTION 'invoices: recipient frozen on issued rows'       USING ERRCODE = 'P0001'; END IF;
    IF NEW.lines::text     <> OLD.lines::text     THEN RAISE EXCEPTION 'invoices: lines frozen on issued rows'           USING ERRCODE = 'P0001'; END IF;
    IF NEW.deductions::text <> OLD.deductions::text THEN RAISE EXCEPTION 'invoices: deductions frozen on issued rows'    USING ERRCODE = 'P0001'; END IF;
    IF NEW.totals::text    <> OLD.totals::text    THEN RAISE EXCEPTION 'invoices: totals frozen on issued rows'          USING ERRCODE = 'P0001'; END IF;
    IF NEW.cancellation_of IS DISTINCT FROM OLD.cancellation_of
       THEN RAISE EXCEPTION 'invoices: cancellation_of frozen on issued rows' USING ERRCODE = 'P0001'; END IF;
    IF NEW.cancellation_reason IS DISTINCT FROM OLD.cancellation_reason
       THEN RAISE EXCEPTION 'invoices: cancellation_reason frozen on the original (written only on the Storno sibling, a fresh INSERT)' USING ERRCODE = 'P0001'; END IF;
    IF NEW.rendered_pdf_binary_descriptor_id IS DISTINCT FROM OLD.rendered_pdf_binary_descriptor_id
       THEN RAISE EXCEPTION 'invoices: rendered_pdf_binary_descriptor_id frozen on issued rows' USING ERRCODE = 'P0001'; END IF;
    IF NEW.created_at      <> OLD.created_at      THEN RAISE EXCEPTION 'invoices: created_at frozen on issued rows'      USING ERRCODE = 'P0001'; END IF;
    IF NEW.created_by      IS DISTINCT FROM OLD.created_by
       THEN RAISE EXCEPTION 'invoices: created_by frozen on issued rows' USING ERRCODE = 'P0001'; END IF;
    -- Audit metadata changes only with the issued→cancelled flip.
    IF NEW.status = 'issued' AND (NEW.updated_at IS DISTINCT FROM OLD.updated_at
                                  OR NEW.updated_by IS DISTINCT FROM OLD.updated_by)
       THEN RAISE EXCEPTION 'invoices: updated_at / updated_by change only with the cancellation flip' USING ERRCODE = 'P0001'; END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER invoices_enforce_immutability
BEFORE UPDATE ON invoices
FOR EACH ROW
EXECUTE FUNCTION invoices_enforce_immutability_fn();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invoices_block_delete_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION USING
    MESSAGE = format('invoices: %s rows cannot be deleted (data-model.md §6.14, AC-708)', OLD.status),
    ERRCODE = 'P0001';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER invoices_block_delete
BEFORE DELETE ON invoices
FOR EACH ROW
WHEN (OLD.status <> 'draft')
EXECUTE FUNCTION invoices_block_delete_fn();
