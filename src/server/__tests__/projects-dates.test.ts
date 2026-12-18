/**
 * API integration tests: Project date updates.
 *
 * Runs against a real test database via Fastify inject (no network).
 *
 * All project operations require authentication. Tests use the `login` helper
 * to obtain a session token before making requests.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startApp, stopApp, login, authGet, authPatch } from '../../test/api-helpers.js';

/** ISO 8601 date-time regex (loose — allows date-only or full timestamp) */
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z?)?$/;

describe('Project Operations — Dates', () => {
  let token: string;

  beforeAll(async () => {
    await startApp();
    token = await login('inhaber', 'changeme');
  });

  afterAll(async () => {
    await stopApp();
  });

  // ---------------------------------------------------------------
  // AC-7: Update dates changes plannedStart/plannedEnd and updatedAt
  //        but not statusChangedAt
  // ---------------------------------------------------------------
  describe('AC-7: Update dates', () => {
    // A single PATCH pins every date-update invariant in one shot:
    //   - plannedStart / plannedEnd are persisted on the row
    //   - updatedAt changes (mutation stamps audit-row time)
    //   - statusChangedAt does NOT change (date edit is not a transition)
    //   - updatedBy is the authenticated user (mutate() stamping)
    // Splitting these across three tests gave no extra coverage —
    // identical setup, identical PATCH shape, identical service path.
    it('persists dates, stamps updatedAt+updatedBy, leaves statusChangedAt', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const project = projects.find(
        (p: Record<string, unknown>) => p.plannedStart != null && p.plannedEnd != null,
      );
      expect(project).toBeDefined();

      const originalStatusChangedAt = project.statusChangedAt;
      const originalUpdatedAt = project.updatedAt;

      const meRes = await authGet(token, '/api/auth/me');
      const me = meRes.json().user;

      const newStart = '2026-05-01';
      const newEnd = '2026-05-10';

      const res = await authPatch(token, `/api/projects/${project.id}/dates`, {
        plannedStart: newStart,
        plannedEnd: newEnd,
      });

      expect(res.statusCode).toBe(200);

      const updated = res.json();
      expect(updated.plannedStart).toContain(newStart);
      expect(updated.plannedEnd).toContain(newEnd);
      // statusChangedAt must NOT change — date edits are not state transitions.
      expect(updated.statusChangedAt).toBe(originalStatusChangedAt);
      // updatedAt MUST change.
      expect(updated.updatedAt).not.toBe(originalUpdatedAt);
      expect(updated.updatedAt).toMatch(ISO_DATE_REGEX);
      // updatedBy stamps the authenticated user.
      expect(updated.updatedBy).toBe(me.id);
    });
  });

  // ---------------------------------------------------------------
  // AC-482: an end without a start, or before it, is refused
  // ---------------------------------------------------------------
  describe('AC-482: Update dates with invalid range', () => {
    it('rejects when plannedEnd is before plannedStart', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const project = projects.find((p: Record<string, unknown>) => p.plannedStart != null);
      expect(project).toBeDefined();

      const res = await authPatch(token, `/api/projects/${project.id}/dates`, {
        plannedStart: '2026-06-15',
        plannedEnd: '2026-06-01', // end before start
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');

      // Changes nothing.
      const after = (await authGet(token, `/api/projects/${project.id}`)).json();
      expect(after.plannedStart).toBe(project.plannedStart);
      expect(after.plannedEnd).toBe(project.plannedEnd);
    });

    it('rejects when only plannedEnd is set without plannedStart', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const project = projects.find(
        (p: Record<string, unknown>) => p.plannedStart == null && p.plannedEnd == null,
      );
      expect(project).toBeDefined();

      const res = await authPatch(token, `/api/projects/${project.id}/dates`, {
        plannedEnd: '2026-06-15',
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('VALIDATION_ERROR');

      // Changes nothing.
      const after = (await authGet(token, `/api/projects/${project.id}`)).json();
      expect(after.plannedStart ?? null).toBeNull();
      expect(after.plannedEnd ?? null).toBeNull();
    });
  });

  // ---------------------------------------------------------------
  // AC-480: date edits are stored
  // ---------------------------------------------------------------
  describe('AC-480: date edits are stored', () => {
    it('stores a plannedStart alone (no plannedEnd)', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const project = projects.find(
        (p: Record<string, unknown>) => p.plannedStart == null && p.plannedEnd == null,
      );
      expect(project).toBeDefined();

      const res = await authPatch(token, `/api/projects/${project.id}/dates`, {
        plannedStart: '2026-09-01',
      });
      expect(res.statusCode).toBe(200);

      const stored = (await authGet(token, `/api/projects/${project.id}`)).json();
      expect(stored.plannedStart).toContain('2026-09-01');
      expect(stored.plannedEnd ?? null).toBeNull();
    });

    it('PATCH of plannedStart alone preserves an existing plannedEnd (partial PATCH)', async () => {
      // Regression guard: the repo once cleared plannedEnd whenever
      // plannedStart was sent alone, wiping it on every start-date edit.
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const project = projects.find(
        (p: Record<string, unknown>) => p.plannedStart != null && p.plannedEnd != null,
      );
      expect(project).toBeDefined();

      const originalEnd = project.plannedEnd as string;

      // Move start earlier so end >= start still holds.
      const res = await authPatch(token, `/api/projects/${project.id}/dates`, {
        plannedStart: '2026-03-01',
      });
      expect(res.statusCode).toBe(200);

      const stored = (await authGet(token, `/api/projects/${project.id}`)).json();
      expect(stored.plannedStart).toContain('2026-03-01');
      expect(stored.plannedEnd).toContain(originalEnd.slice(0, 10));
    });

    it('clears plannedStart and plannedEnd when null values are sent explicitly', async () => {
      const listRes = await authGet(token, '/api/projects');
      const projects = listRes.json().data;
      const project = projects.find(
        (p: Record<string, unknown>) => p.plannedStart != null && p.plannedEnd != null,
      );
      expect(project).toBeDefined();

      const res = await authPatch(token, `/api/projects/${project.id}/dates`, {
        plannedStart: null,
        plannedEnd: null,
      });
      expect(res.statusCode).toBe(200);

      const stored = (await authGet(token, `/api/projects/${project.id}`)).json();
      expect(stored.plannedStart).toBeNull();
      expect(stored.plannedEnd).toBeNull();
    });
  });
});
