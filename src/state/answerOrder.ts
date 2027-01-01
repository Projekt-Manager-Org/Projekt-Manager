/** Counts sign-outs: an answer belongs to the session its request was sent in. */
let session = 0;

/** Signed out: no answer still under way may reach the next user. */
export function dropPendingAnswers(): void {
  session++;
}

/**
 * Keeps an older answer from replacing a newer one, per key (e.g. project id).
 *
 * Call the returned function when a request starts, and what it returns once
 * the answer is there: `false` means the answer must not be used, because a
 * later request was answered first, the user signed out, or `question` — the
 * current search and filters — no longer returns what it did at the start. An
 * answer that is only overtaken by a request still running is used, so a
 * caller awaiting its own fetch finds its result in the store, and steady
 * reloads cannot keep a list from ever showing one (AC-952).
 *
 * The response to a change of this user counts as an answer, too: start and
 * finish one (`answers(key)()`), and no list from before the change brings the
 * old state back. Whether a list under way holds the change is unknown, so ask
 * for a new one right after.
 */
export function createAnswerOrder(): (key: string, question?: () => string) => () => boolean {
  let started = 0;
  const newestAnswered = new Map<string, number>();
  return (key, question) => {
    const request = ++started;
    const startedIn = session;
    const asked = question?.();
    return () => {
      if (startedIn !== session || asked !== question?.()) return false;
      if (request < (newestAnswered.get(key) ?? 0)) return false;
      newestAnswered.set(key, request);
      return true;
    };
  };
}
