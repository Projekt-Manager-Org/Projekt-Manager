<!-- READ-ONLY for AI -->

# Test Conventions

Rules for tests (non-negotiable):

- **T-TAUT** — The test fails for a plausible implementation that violates its requirement, and its pass condition follows from the requirement alone.
- **T-NEED** — Each test cites its reason for existing (an AC, a defect's issue, an ARCHITECTURE.md rule).
- **T-ACBS** — Each test covers exactly and only its T-NEED.
- **T-SSOT** — Each test fails on a bug that the rest of the suite lets through.

Guidelines for tests (judgement is required):

- **T-COMM** — Comments are correct and can't be removed or reduced without losing important information.

Note: All tests in the project are written by AI agents and may contain errors, inaccuracies and/or omissions.
