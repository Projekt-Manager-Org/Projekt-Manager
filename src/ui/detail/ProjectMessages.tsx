/** Messages on the project page (ui/project-detail.md §8.15.12). */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { STRINGS } from '@/config/strings';
import { formatMessageTimeDE } from '@/domain/dateFormat';
import { isMessageText, isOverMessageLimit, MESSAGE_TEXT_MAX } from '@/domain/projectMessages';
import type { ProjectMessage } from '@/domain/types';
import { useInFlight } from '@/hooks/useInFlight';
import { usePermission } from '@/hooks/usePermission';
import { useUnsavedInput } from '@/hooks/useUnsavedInput';
import { useAuthStore } from '@/state/authStore';
import { useMessageStore } from '@/state/messageStore';
import { ListLoadError } from './ListLoadError';
import styles from './ProjectDetail.module.css';

interface ProjectMessagesProps {
  projectId: string;
  /** Archived: the messages show, but none can be added (AC-901). */
  archived: boolean;
}

export function ProjectMessages({ projectId, archived }: ProjectMessagesProps) {
  const headingId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const canWrite = usePermission('message:write');
  const messages = useMessageStore((s) => s.byProject[projectId]);
  const loadError = useMessageStore((s) => s.loadErrorByProject[projectId]);
  const fetchForProject = useMessageStore((s) => s.fetchForProject);

  useEffect(() => {
    void fetchForProject(projectId);
  }, [fetchForProject, projectId]);

  return (
    <section
      aria-labelledby={headingId}
      className={styles.messagesSection}
      data-testid="project-messages"
    >
      <h3 id={headingId} className={styles.regionHeading}>
        {STRINGS.messages.heading}
      </h3>
      {loadError !== undefined ? (
        <ListLoadError message={loadError} onRetry={() => void fetchForProject(projectId)} />
      ) : (
        <MessageList messages={messages} labelledBy={headingId} scrollRef={scrollRef} />
      )}
      {canWrite && !archived && (
        <MessageForm
          projectId={projectId}
          onSent={() => {
            // 0 is the newest message: `.messageScroll` counts from the bottom.
            if (scrollRef.current) scrollRef.current.scrollTop = 0;
          }}
        />
      )}
    </section>
  );
}

function MessageList({
  messages,
  labelledBy,
  scrollRef,
}: {
  messages: ProjectMessage[] | undefined;
  labelledBy: string;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const userId = useAuthStore((s) => s.authUser?.id);
  if (!messages) return <p className={styles.messagesEmpty}>{STRINGS.ui.loading}</p>;
  if (messages.length === 0) {
    return <p className={styles.messagesEmpty}>{STRINGS.messages.empty}</p>;
  }
  return (
    <div ref={scrollRef} className={styles.messageScroll}>
      <ol className={styles.messageList} aria-labelledby={labelledBy}>
        {messages.map(({ id, text, createdAt, createdBy }) => {
          const own = createdBy !== null && createdBy.id === userId;
          return (
            <li key={id} className={own ? styles.ownMessage : styles.message}>
              <div className={styles.messageMeta}>
                <strong>{createdBy?.displayName ?? STRINGS.audit.userNeutral}</strong>
                {own && ` ${STRINGS.messages.own}`}
                {' · '}
                <time dateTime={createdAt}>{formatMessageTimeDE(createdAt)}</time>
              </div>
              <div className={styles.messageText}>{text}</div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function MessageForm({ projectId, onSent }: { projectId: string; onSent: () => void }) {
  const hintId = useId();
  const send = useMessageStore((s) => s.send);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { inFlight, run } = useInFlight();
  // The answer to a failed attempt may just be lost: the same text goes out
  // under the same ID, so that it is stored once (AC-811).
  const lastAttempt = useRef<{ id: string; text: string } | null>(null);

  const text = input.trim();
  const tooLong = isOverMessageLimit(text);
  useUnsavedInput(text, { stored: '', saving: inFlight });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isMessageText(text)) return;
    void run(
      async () => {
        setError(null);
        if (lastAttempt.current?.text !== text) {
          lastAttempt.current = { id: crypto.randomUUID(), text };
        }
        const failure = await send(projectId, lastAttempt.current);
        setError(failure);
        if (failure !== null) return failure;
        lastAttempt.current = null;
        setInput('');
        onSent();
        return null;
      },
      (failure) => failure,
    );
  };

  const sendOnShortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  return (
    <form className={styles.messageForm} onSubmit={submit}>
      <textarea
        className={styles.messageInput}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={sendOnShortcut}
        readOnly={inFlight}
        rows={2}
        placeholder={STRINGS.messages.write}
        aria-label={STRINGS.messages.write}
        aria-invalid={tooLong}
        aria-describedby={hintId}
        data-testid="project-message-input"
      />
      <button
        type="submit"
        className={styles.messageSend}
        disabled={inFlight || !isMessageText(text)}
        data-testid="project-message-send"
      >
        {STRINGS.messages.send}
      </button>
      <div id={hintId} className={styles.messageHint}>
        {tooLong && STRINGS.messages.tooLong(MESSAGE_TEXT_MAX, [...text].length)}
        {!tooLong && error !== null && <span role="alert">{error}</span>}
        {!tooLong && error === null && (
          <span className={styles.messageShortcut}>{STRINGS.messages.sendShortcut}</span>
        )}
      </div>
    </form>
  );
}
