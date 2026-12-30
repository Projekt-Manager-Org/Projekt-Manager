/**
 * SW → page: show the page of the push the user opened (AC-652). Shared by the
 * SW (`pushHandlers.ts`) and the page (`src/ui/common/OpenedPush.tsx`).
 */

const OPEN_PAGE_MESSAGE = 'open-page';

export function openPageMessage(url: string) {
  return { type: OPEN_PAGE_MESSAGE, url };
}

/** The page to show, or null for any other message. */
export function pageToOpen(data: unknown): string | null {
  const message = data as Partial<ReturnType<typeof openPageMessage>> | null;
  return message?.type === OPEN_PAGE_MESSAGE ? (message.url ?? null) : null;
}
