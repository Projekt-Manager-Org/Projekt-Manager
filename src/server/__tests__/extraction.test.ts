/**
 * Unit tests: ExtractionService — LLM response parsing and error handling.
 *
 * These tests mock global `fetch` and `getEnv` to test the service logic
 * without hitting OpenRouter. They verify JSON parsing, markdown fence
 * stripping, null-coalescing, and error propagation.
 *
 * The LLM's extraction quality is NOT tested here — that requires manual
 * testing with real API calls (use sample emails from test/fixtures).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExtractionService } from '../services/ExtractionService.js';
import { SAMPLE_EMAILS } from '../../test/fixtures/sample-emails.js';

// Mock getEnv to control OPENROUTER_API_KEY presence
vi.mock('../config/env.js', () => ({
  getEnv: vi.fn(),
}));

import { getEnv } from '../config/env.js';
const mockGetEnv = vi.mocked(getEnv);

const mockLog = {
  info: vi.fn(),
  error: vi.fn(),
};

function mockFetchResponse(content: string, ok = true, status = 200) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: async () => ({
      choices: [{ message: { content } }],
    }),
  });
}

function mockFetchEmptyResponse() {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ choices: [] }),
  });
}

describe('ExtractionService', () => {
  let service: ExtractionService;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    service = new ExtractionService();
    mockGetEnv.mockReturnValue({
      OPENROUTER_API_KEY: 'test-key',
      OPENROUTER_MODEL: 'test-model',
    } as ReturnType<typeof getEnv>);
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // ---------------------------------------------------------------
  // Validation
  // ---------------------------------------------------------------
  describe('input validation', () => {
    it('AC-738: refuses as a server error naming no configuration, and logs why, when not configured', async () => {
      mockGetEnv.mockReturnValue({
        OPENROUTER_API_KEY: undefined,
      } as ReturnType<typeof getEnv>);
      const upstream = vi.fn();
      globalThis.fetch = upstream;

      const err = await service.extract('some email', mockLog).catch((e: unknown) => e);

      expect(err).toMatchObject({ code: 'SERVER_ERROR' });
      expect((err as Error).message).not.toMatch(/OPENROUTER|konfiguriert/i);
      expect(mockLog.error).toHaveBeenCalledWith({}, 'extraction_not_configured');
      expect(upstream).not.toHaveBeenCalled();
    });

    it('AC-102: refuses blank input as a validation error even when not configured', async () => {
      mockGetEnv.mockReturnValue({
        OPENROUTER_API_KEY: undefined,
      } as ReturnType<typeof getEnv>);

      await expect(service.extract('   ', mockLog)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    });

    it('AC-102: throws on blank input', async () => {
      await expect(service.extract('   ', mockLog)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('nicht leer'),
      });
    });
  });

  // ---------------------------------------------------------------
  // JSON parsing
  // ---------------------------------------------------------------
  describe('response parsing', () => {
    it('parses clean JSON response', async () => {
      const json = JSON.stringify(SAMPLE_EMAILS[0]!.expected);
      globalThis.fetch = mockFetchResponse(json);

      const result = await service.extract('test email', mockLog);

      expect(result.customer.name).toBe(SAMPLE_EMAILS[0]!.expected.customer.name);
      expect(result.customer.phone).toBe(SAMPLE_EMAILS[0]!.expected.customer.phone);
      expect(result.project.title).toBe(SAMPLE_EMAILS[0]!.expected.project.title);
    });

    it('strips ```json ... ``` markdown fences', async () => {
      const json = JSON.stringify(SAMPLE_EMAILS[1]!.expected);
      globalThis.fetch = mockFetchResponse('```json\n' + json + '\n```');

      const result = await service.extract('test email', mockLog);

      expect(result.customer.name).toBe(SAMPLE_EMAILS[1]!.expected.customer.name);
    });

    it('strips ``` ... ``` fences without json tag', async () => {
      const json = JSON.stringify(SAMPLE_EMAILS[2]!.expected);
      globalThis.fetch = mockFetchResponse('```\n' + json + '\n```');

      const result = await service.extract('test email', mockLog);

      expect(result.customer.name).toBe(SAMPLE_EMAILS[2]!.expected.customer.name);
    });

    it('null-coalesces missing fields', async () => {
      globalThis.fetch = mockFetchResponse(
        JSON.stringify({
          customer: { name: 'Test' },
          project: {},
        }),
      );

      const result = await service.extract('test email', mockLog);

      expect(result.customer.name).toBe('Test');
      expect(result.customer.phone).toBeNull();
      expect(result.customer.email).toBeNull();
      expect(result.customer.street).toBeNull();
      expect(result.customer.zip).toBeNull();
      expect(result.customer.city).toBeNull();
      expect(result.project.title).toBeNull();
      expect(result.project.siteAddress).toBeNull();
    });

    it('handles null customer/project objects gracefully', async () => {
      globalThis.fetch = mockFetchResponse(JSON.stringify({ customer: null, project: null }));

      const result = await service.extract('test email', mockLog);

      expect(result.customer.name).toBeNull();
      expect(result.project.title).toBeNull();
      expect(result.project.siteAddress).toBeNull();
    });

    it('returns siteAddress as a full triple when the LLM emits all three fields', async () => {
      globalThis.fetch = mockFetchResponse(
        JSON.stringify({
          customer: { name: 'Schmidt HV' },
          project: {
            title: 'Treppenhaus',
            siteAddress: { street: 'Goethestr. 18', zip: '51103', city: 'Köln' },
          },
        }),
      );

      const result = await service.extract('test email', mockLog);

      expect(result.project.siteAddress).toEqual({
        street: 'Goethestr. 18',
        zip: '51103',
        city: 'Köln',
      });
    });

    it.each([
      ['a missing part', { street: 'Goethestr. 18', zip: null, city: 'Köln' }],
      ['a part that is no text', { street: 'Goethestr. 18', zip: 51103, city: 'Köln' }],
      ['a blank part', { street: 'Goethestr. 18', zip: ' ', city: 'Köln' }],
    ])('AC-732: returns the found parts of a siteAddress with %s', async (_, siteAddress) => {
      globalThis.fetch = mockFetchResponse(
        JSON.stringify({ customer: { name: 'Test' }, project: { title: 'X', siteAddress } }),
      );

      const result = await service.extract('test email', mockLog);

      expect(result.project.siteAddress).toEqual({
        street: 'Goethestr. 18',
        zip: null,
        city: 'Köln',
      });
    });

    it('AC-732: returns no siteAddress when none of its parts was found', async () => {
      globalThis.fetch = mockFetchResponse(
        JSON.stringify({
          customer: { name: 'Test' },
          project: { title: 'X', siteAddress: { street: null, zip: '', city: null } },
        }),
      );

      const result = await service.extract('test email', mockLog);

      expect(result.project.siteAddress).toBeNull();
    });

    // An extracted address fills the review form as is; past the
    // data-model.md §5.1 / §5.6 limits the save would be refused.
    it('cuts extracted address components to the address limits', async () => {
      const long = { street: 's'.repeat(300), zip: 'z'.repeat(30), city: 'c'.repeat(300) };
      const cut = { street: 's'.repeat(200), zip: 'z'.repeat(20), city: 'c'.repeat(200) };
      globalThis.fetch = mockFetchResponse(
        JSON.stringify({
          customer: { name: 'Test', ...long },
          project: { title: 'X', siteAddress: long },
        }),
      );

      const result = await service.extract('test email', mockLog);

      expect(result.project.siteAddress).toEqual(cut);
      const { street, zip, city } = result.customer;
      expect({ street, zip, city }).toEqual(cut);
    });
  });

  // ---------------------------------------------------------------
  // Error handling
  // ---------------------------------------------------------------
  describe('error handling', () => {
    it('throws a server error, unwrapped, on non-OK HTTP response', async () => {
      globalThis.fetch = mockFetchResponse('', false, 401);

      await expect(service.extract('test email', mockLog)).rejects.toMatchObject({
        code: 'SERVER_ERROR',
        statusCode: 500,
      });
      expect(mockLog.error).toHaveBeenCalledWith({ status: 401 }, 'openrouter_api_error');
    });

    it('throws on empty choices array', async () => {
      globalThis.fetch = mockFetchEmptyResponse();

      await expect(service.extract('test email', mockLog)).rejects.toThrow();
      expect(mockLog.error).toHaveBeenCalledWith({}, 'openrouter_empty_response');
    });

    it('throws on unparseable response (not JSON)', async () => {
      globalThis.fetch = mockFetchResponse('This is not JSON at all');

      await expect(service.extract('test email', mockLog)).rejects.toThrow();
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(SyntaxError) }),
        'extraction_json_parse_failed',
      );
    });
  });

  // ---------------------------------------------------------------
  // API call structure
  // ---------------------------------------------------------------
  describe('API call', () => {
    it('AC-737: sends the email text and a fixed prompt, nothing else, to OpenRouter', async () => {
      const mockFetch = mockFetchResponse(
        JSON.stringify({ customer: { name: 'Test' }, project: { title: 'Test' } }),
      );
      globalThis.fetch = mockFetch;

      await service.extract('email body here', mockLog);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, opts] = mockFetch.mock.calls[0]!;
      expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(opts.method).toBe('POST');
      expect(opts.headers['Authorization']).toBe('Bearer test-key');

      const body = JSON.parse(opts.body);
      expect(body.model).toBe('test-model');
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0].role).toBe('system');
      expect(body.messages[1].role).toBe('user');
      expect(body.messages[1].content).toBe('email body here');

      // The system message is a fixed prompt: no stored data rides along.
      await service.extract('another email', mockLog);
      const second = JSON.parse(mockFetch.mock.calls[1]![1].body);
      expect(second.messages[0].content).toBe(body.messages[0].content);
    });

    it('logs success on completed extraction', async () => {
      globalThis.fetch = mockFetchResponse(
        JSON.stringify({ customer: { name: 'X' }, project: {} }),
      );

      await service.extract('test', mockLog);

      expect(mockLog.info).toHaveBeenCalledWith({}, 'extraction_completed');
    });
  });
});
