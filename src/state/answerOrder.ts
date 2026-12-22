/**
 * Keeps an older answer from replacing a newer one, per key (e.g. project id).
 *
 * Call the returned function when a request starts, and what it returns once
 * the answer is there: `false` means a later request was answered first. An
 * answer that is only overtaken by a request still running is used, so a
 * caller awaiting its own fetch finds its result in the store.
 */
export function createAnswerOrder(): (key: string) => () => boolean {
  let started = 0;
  const newestAnswered = new Map<string, number>();
  return (key) => {
    const request = ++started;
    return () => {
      if (request < (newestAnswered.get(key) ?? 0)) return false;
      newestAnswered.set(key, request);
      return true;
    };
  };
}
