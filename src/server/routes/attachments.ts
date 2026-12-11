/**
 * Attachment routes — control plane only. No byte traffic through the
 * app; uploads and downloads go directly to object storage via
 * presigned URLs (ADR-0024).
 *
 * Under ADR-0024 an upload is init (DEK material in, body headers out),
 * sign (body MD5s in, presigned PUTs out), PUT, complete; the bulk path
 * returns per-file presigned-GETs + DEK material for browser-side
 * streaming-zip assembly.
 *
 * The route shape is pinned by the structural check in
 * `attachments-architecture.test.ts` — do not add a 10th route on
 * `/api/projects/:id/attachments/**` without updating that check first.
 *
 * Every route requires a valid session cookie and the listed permission.
 * Auth is wired per-route (not via a plugin-wide
 * `app.addHook('preHandler', ...)`) so each route states its own gate.
 */

import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/connection.js';
import { createAuthMiddleware, requirePermission } from '../middleware/auth.js';
import { AttachmentService, type DownloadVariant } from '../services/AttachmentService.js';
import { createStorageClientFromEnv } from '../storage/fromEnv.js';
import { getEnv } from '../config/env.js';
import { ATTACHMENT_CONFIG } from '../../config/attachmentConfig.js';

export function attachmentRoutes(db: Database) {
  return async function (app: FastifyInstance): Promise<void> {
    const authenticate = createAuthMiddleware(db);
    const env = getEnv();
    const storage = createStorageClientFromEnv(env);
    const service = new AttachmentService({
      db,
      storage,
      // Both BINARY_AGE_* values are fail-open in env zod; the boot
      // probe (`assertBinaryIdentityLoaded`) refuses to start the app
      // without them, so by the time a route handler runs they are
      // populated. The `?? ''` collapse satisfies tsc — the service
      // itself rejects empty inputs in its constructor.
      binaryAgeRecipient: env.BINARY_AGE_RECIPIENT ?? '',
      binaryAgeIdentityPath: env.BINARY_AGE_IDENTITY_PATH,
      // Same value the orphan reaper runs with (start.ts).
      orphanReaperTtlMinutes:
        env.ATTACHMENT_ORPHAN_REAPER_TTL_MINUTES ?? ATTACHMENT_CONFIG.orphanReaperTtlMinutes,
    });

    // ---------------------------------------------------------------
    // GET /api/projects/:id/attachments — list (status=ready only)
    // ---------------------------------------------------------------
    app.get(
      '/api/projects/:id/attachments',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:read')],
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const rows = await service.listForProject(request.user!, id);
        return reply.code(200).send({ data: rows });
      },
    );

    // ---------------------------------------------------------------
    // POST /api/projects/:id/attachments/init — create pending row
    //
    // ADR-0024 § Init flow: the body carries plaintext metadata (cap
    // checks, download Content-Disposition) and each blob's DEK; the
    // answer carries each object's body header. `additionalProperties:
    // false` is load-bearing — a stray client-supplied `originalKey` /
    // `wrappedDek` / size must not bypass the server's owned fields.
    // ---------------------------------------------------------------
    app.post(
      '/api/projects/:id/attachments/init',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
          body: {
            type: 'object',
            required: ['fileName', 'mimeType', 'sizeBytes', 'label', 'dekMaterial'],
            additionalProperties: false,
            properties: {
              fileName: { type: 'string', minLength: 1 },
              mimeType: { type: 'string', minLength: 1 },
              sizeBytes: { type: 'integer', minimum: 1 },
              label: { type: 'string' },
              hasThumbnail: { type: 'boolean' },
              dekMaterial: { type: 'string', minLength: 1 },
              // Photo-only thumbnail pair — schema-optional so binaries
              // do not have to send the fields. Service layer enforces
              // the photos-with-thumbnail invariant after MIME classification.
              thumbDekMaterial: { type: 'string', minLength: 1 },
              thumbSizeBytes: { type: 'integer', minimum: 1 },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:write')],
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as {
          fileName: string;
          mimeType: string;
          sizeBytes: number;
          label: string;
          hasThumbnail?: boolean;
          dekMaterial: string;
          thumbDekMaterial?: string;
          thumbSizeBytes?: number;
        };
        const result = await service.initUpload(
          request.user!,
          id,
          {
            fileName: body.fileName,
            mimeType: body.mimeType,
            sizeBytes: body.sizeBytes,
            // Validated by the service (AC-398 422 VALIDATION_ERROR).
            label: body.label,
            hasThumbnail: Boolean(body.hasThumbnail),
            dekMaterial: body.dekMaterial,
            thumbDekMaterial: body.thumbDekMaterial,
            thumbSizeBytes: body.thumbSizeBytes,
          },
          request.log,
        );
        return reply.code(201).send(result);
      },
    );

    // ---------------------------------------------------------------
    // POST /api/projects/:id/attachments/:attId/sign — presigned PUTs
    //
    // ADR-0024 § Init flow: signs each PUT against the MD5 of the body
    // the browser built. Only the caller's own pending upload, once, at
    // least a minute before the orphan-reaper TTL; anything else is 404
    // (AC-798).
    // ---------------------------------------------------------------
    app.post(
      '/api/projects/:id/attachments/:attId/sign',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id', 'attId'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              attId: { type: 'string', format: 'uuid' },
            },
          },
          body: {
            type: 'object',
            required: ['contentMd5'],
            additionalProperties: false,
            properties: {
              contentMd5: { type: 'string', pattern: '^[A-Za-z0-9+/]{21}[AQgw]==$' },
              thumbContentMd5: { type: 'string', pattern: '^[A-Za-z0-9+/]{21}[AQgw]==$' },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:write')],
      },
      async (request, reply) => {
        const { id, attId } = request.params as { id: string; attId: string };
        const body = request.body as { contentMd5: string; thumbContentMd5?: string };
        const result = await service.signUpload(
          request.user!,
          id,
          attId,
          { contentMd5: body.contentMd5, thumbContentMd5: body.thumbContentMd5 },
          request.log,
        );
        return reply.code(200).send(result);
      },
    );

    // ---------------------------------------------------------------
    // POST /api/projects/:id/attachments/:attId/complete — finalize
    // ---------------------------------------------------------------
    app.post(
      '/api/projects/:id/attachments/:attId/complete',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id', 'attId'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              attId: { type: 'string', format: 'uuid' },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:write')],
      },
      async (request, reply) => {
        const { id, attId } = request.params as { id: string; attId: string };
        const attachment = await service.completeUpload(
          request.user!,
          id,
          attId,
          request.log,
          request.id ?? null,
        );
        return reply.code(200).send(attachment);
      },
    );

    // ---------------------------------------------------------------
    // DELETE /api/projects/:id/attachments/:attId — soft-hide
    // (ADR-0022; the row moves to status='hidden' and is recoverable
    // via the Papierkorb restore endpoint until lifecycle reap.)
    // ---------------------------------------------------------------
    app.delete(
      '/api/projects/:id/attachments/:attId',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id', 'attId'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              attId: { type: 'string', format: 'uuid' },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:hide')],
      },
      async (request, reply) => {
        const { id, attId } = request.params as { id: string; attId: string };
        await service.hideAttachment(request.user!, id, attId, request.log, request.id ?? null);
        return reply.code(204).send();
      },
    );

    // ---------------------------------------------------------------
    // GET /api/projects/:id/attachments/trash — Papierkorb listing.
    // Owner / office only via attachment:trash. Returns the same shape
    // as the live list, with hiddenAt populated.
    // ---------------------------------------------------------------
    app.get(
      '/api/projects/:id/attachments/trash',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:trash')],
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const data = await service.listHiddenForProject(request.user!, id);
        return reply.code(200).send({ data });
      },
    );

    // ---------------------------------------------------------------
    // POST /api/projects/:id/attachments/:attId/restore — pull the row
    // back from the Papierkorb. Owner / office only via attachment:trash.
    // copyFromVersion runs server-side; the row's persisted version_id
    // pair is the source.
    // ---------------------------------------------------------------
    app.post(
      '/api/projects/:id/attachments/:attId/restore',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id', 'attId'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              attId: { type: 'string', format: 'uuid' },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:trash')],
      },
      async (request, reply) => {
        const { id, attId } = request.params as { id: string; attId: string };
        const attachment = await service.restoreAttachment(
          request.user!,
          id,
          attId,
          request.log,
          request.id ?? null,
        );
        return reply.code(200).send(attachment);
      },
    );

    // ---------------------------------------------------------------
    // GET /api/projects/:id/attachments/:attId/download-url — presigned
    // GET + unwrapped DEK material (ADR-0024). The
    // server unwraps `wrappedDek` (or `wrappedThumbDek` for
    // variant=thumbnail) per request; the unwrapped DEK is never
    // persisted server-side. Per-row unwrap failure surfaces as 422
    // with code DEK_UNWRAP_FAILED.
    // ---------------------------------------------------------------
    app.get(
      '/api/projects/:id/attachments/:attId/download-url',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id', 'attId'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              attId: { type: 'string', format: 'uuid' },
            },
          },
          querystring: {
            type: 'object',
            properties: {
              variant: { type: 'string' },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:read')],
      },
      async (request, reply) => {
        const { id, attId } = request.params as { id: string; attId: string };
        const q = request.query as { variant?: string };
        const variant = (q.variant ?? 'original') as DownloadVariant;
        const result = await service.issueDownloadUrl(request.user!, id, attId, variant);
        return reply.code(200).send(result);
      },
    );

    // ---------------------------------------------------------------
    // POST /api/projects/:id/attachments/bulk-fetch — per-file
    // presigned GETs + unwrapped DEK material. Replaces the retired
    // bulk-download zip path (ADR-0024); browser assembles the
    // streaming zip locally.
    // ---------------------------------------------------------------
    app.post(
      '/api/projects/:id/attachments/bulk-fetch',
      {
        schema: {
          params: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string', format: 'uuid' } },
          },
          body: {
            type: 'object',
            required: ['attachmentIds'],
            additionalProperties: false,
            properties: {
              attachmentIds: {
                type: 'array',
                // Length caps are enforced in the service so the
                // BULK_LIMIT_EXCEEDED branch has the spec'd shape.
                items: { type: 'string', format: 'uuid' },
              },
            },
          },
        },
        preHandler: [authenticate, requirePermission('attachment:read')],
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const body = request.body as { attachmentIds: string[] };
        const result = await service.bulkFetch(request.user!, id, body.attachmentIds);
        return reply.code(200).send(result);
      },
    );
  };
}
