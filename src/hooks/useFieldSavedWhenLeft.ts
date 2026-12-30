/**
 * A field that saves when the user leaves it: going back, switching the view
 * and signing out leave it too, and a reload asks (AC-878, AC-879). What the
 * user typed stays until it is saved: another user's change shows below it
 * (AC-881), and a failed save marks it (AC-882). `FieldSaveState` shows both,
 * that leaving saves, that a save takes long, and that it is done.
 */

import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { holdInput, isAskingToDiscard, type RunningSave } from '@/state/unsavedInput';

interface Options {
  /** The stored value as the field shows it. */
  stored: string;
  /** Saves the text as `normalize` returns it; resolves to `false` if that failed. */
  save: (text: string) => Promise<boolean>;
  normalize?: (text: string) => string;
  /** Leaving the field empty shows the stored value again. */
  required?: boolean;
}

/** A save that takes longer than this says so. */
const LONG_SAVE_MS = 500;

export function useFieldSavedWhenLeft(
  ref: RefObject<HTMLElement | null>,
  { stored, save, normalize = (text) => text.trim(), required = false }: Options,
) {
  /** `null` while the field shows the stored value. */
  const [draft, setDraft] = useState<string | null>(null);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState<{ text: string } | null>(null);
  const [savingLong, setSavingLong] = useState(false);
  /** The text of the last save that worked. */
  const [saved, setSaved] = useState<string | null>(null);
  const stateId = useId();
  /** The latest save; `edited` once the text changed after it. */
  const attempt = useRef<RunningSave & { running: boolean; edited: boolean }>(undefined);

  const differsFrom = (value: string) =>
    draft !== null && draft !== value && normalize(draft) !== value;
  // A running save replaces the stored value, so putting that back is a change too.
  const changed = saving !== null || differsFrom(stored);

  const showStored = () => {
    setDraft(null);
    setChangedElsewhere(false);
    setFailed(false);
  };

  const [seen, setSeen] = useState(stored);
  if (stored !== seen) {
    setSeen(stored);
    if (saving !== null) {
      if (stored !== saving.text) setChangedElsewhere(true);
    } else if (differsFrom(stored) && differsFrom(seen)) setChangedElsewhere(true);
    else showStored();
  }

  const send = () => {
    if (draft === null) return;
    const sent = { text: normalize(draft) };
    const current = {
      outcome: save(sent.text),
      startedAt: Date.now(),
      running: true,
      edited: false,
    };
    attempt.current = current;
    setSaving(sent);
    current.outcome = current.outcome.then((worked) => {
      current.running = false;
      setSaving((now) => (now === sent ? null : now));
      if (attempt.current === current && !current.edited) setFailed(!worked);
      if (worked) {
        setSaved(sent.text);
        // The change that arrived was this one, or this one replaced it.
        setChangedElsewhere(false);
        setDraft((now) => (now === draft ? null : now));
      }
      return worked;
    });
  };

  useEffect(() => {
    if (!changed) return;
    return holdInput({
      leave: () => {
        ref.current?.blur();
        return attempt.current;
      },
    });
  }, [ref, changed]);

  useEffect(() => {
    if (!saving) return;
    const timer = setTimeout(() => setSavingLong(true), LONG_SAVE_MS);
    return () => {
      clearTimeout(timer);
      setSavingLong(false);
    };
  }, [saving]);
  const showSaving = saving !== null && savingLong;

  const isRefusedEmpty = required && !normalize(draft ?? stored);
  // Stays until the save has an answer or takes long: a line that goes away on
  // leaving would move the button the user is just pressing.
  const showSavedOnLeave = changed && !failed && !showSaving && !isRefusedEmpty;
  const showSaved = !changed && saved === stored;

  const hasState =
    showSavedOnLeave || showSaved || (changed && (changedElsewhere || failed || showSaving));

  return {
    value: draft ?? stored,
    /** What another user stored while the field holds other text. */
    storedElsewhere: changed && changedElsewhere ? stored : undefined,
    failed: changed && failed,
    /** Leaving the field saves its text. */
    savedOnLeave: showSavedOnLeave,
    /** The stored value is the one saved here. */
    saved: showSaved,
    /** A save has been running for a while. */
    saving: showSaving,
    /** Names `FieldSaveState` while it shows something. */
    describedBy: hasState ? stateId : undefined,
    edit: (text: string) => {
      if (attempt.current) attempt.current.edited = true;
      setDraft(text);
      if (text === stored || normalize(text) === stored) {
        setChangedElsewhere(false);
        setFailed(false);
      }
    },
    onBlur: () => {
      if (isAskingToDiscard()) return;
      if (!changed || isRefusedEmpty) showStored();
      else if (attempt.current?.edited !== false) send();
    },
    retry: () => {
      if (!attempt.current?.running) send();
    },
    isTyping: () => changed && document.activeElement === ref.current,
  };
}

export type FieldSavedWhenLeft = ReturnType<typeof useFieldSavedWhenLeft>;
