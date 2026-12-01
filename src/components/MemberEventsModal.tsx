import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ApiMember, MemberApiEvent } from '../lib/api';
import { ApiError } from '../lib/client';
import { formatAtUtcOffset } from '../lib/date';
import { errorText } from '../lib/errors';
import type { FieldError } from '../lib/errors';
import { canEditMemberEvent, canWithdrawMemberEvent, nextModerationStatus } from '../lib/memberEvents';
import { listMemberEvents, moderateEvent, updateMemberEvent, withdrawMemberEvent } from '../lib/memberApi';
import type { MemberEventList } from '../lib/memberApi';
import { validateEventInput } from '../lib/validation';
import type { EventStatus } from '../lib/validation';
import { formatTranslation, getTranslations } from '../translations';
import type { Translations } from '../translations';
import { EventFormFields, eventFormFromApi, eventPayload } from './EventFormFields';
import type { EventFormState } from './EventFormFields';
import { HistoryIcon, XIcon } from './Icons';
import { useDialog } from './useDialog';

interface MemberEventsModalProps {
  list: MemberEventList;
  member: ApiMember;
  locale: string;
  timeZone: string;
  timeZoneOffset: number;
  /** Called after a change the public calendar shows (an approval or an unpublish), so it reloads. */
  onCalendarChanged: () => void;
  onClose: () => void;
}

type Status = { kind: 'idle' | 'busy' | 'success' | 'error'; message: string };

export const statusLabel = (status: EventStatus, t: Translations): string => ({
  pending: t.statusPending, published: t.statusPublished, unpublished: t.statusUnpublished, rejected: t.statusRejected,
})[status];

/**
 * A member's own submissions (`mine`) or the Moderators' queue of pending events (`moderation`), #79. Only the
 * actions `src/lib/memberEvents.ts` allows are shown; the server checks them again.
 */
export function MemberEventsModal({ list, member, locale, timeZone, timeZoneOffset, onCalendarChanged, onClose }: MemberEventsModalProps) {
  const t = getTranslations(locale);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [events, setEvents] = useState<MemberApiEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ event: MemberApiEvent; form: EventFormState; keepCover: boolean } | null>(null);
  const [confirming, setConfirming] = useState<{ id: string; action: 'withdraw' | 'unpublish' } | null>(null);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [status, setStatus] = useState<Status>({ kind: 'idle', message: '' });
  useDialog(dialogRef, closeButtonRef, onClose);

  const load = useCallback(async (cursor: string | null) => {
    setLoading(true);
    try {
      const page = await listMemberEvents(list, cursor);
      setEvents((current) => (cursor ? [...current, ...page.items] : page.items));
      setNextCursor(page.nextCursor);
    } catch (error) {
      setStatus({ kind: 'error', message: errorText(error, t) });
    } finally {
      setLoading(false);
    }
  }, [list, t]);

  useEffect(() => {
    void load(null);
  }, [load]);

  const replaceEvent = (updated: MemberApiEvent) =>
    setEvents((current) => current.map((event) => (event.id === updated.id ? updated : event)));

  const moderate = async (event: MemberApiEvent, next: 'published' | 'rejected' | 'unpublished') => {
    setStatus({ kind: 'busy', message: '' });
    try {
      const result = await moderateEvent(event.id, next);
      setConfirming(null);
      if (list === 'moderation') setEvents((current) => current.filter((item) => item.id !== event.id));
      else replaceEvent(result.event);
      setStatus({ kind: 'success', message: next === 'published' ? t.eventApproved : next === 'rejected' ? t.eventRejected : t.eventUnpublished });
      if (next !== 'rejected') onCalendarChanged();
    } catch (error) {
      setStatus({ kind: 'error', message: errorText(error, t) });
    }
  };

  const withdraw = async (event: MemberApiEvent) => {
    setStatus({ kind: 'busy', message: '' });
    try {
      await withdrawMemberEvent(event.id);
      setConfirming(null);
      setEvents((current) => current.filter((item) => item.id !== event.id));
      setStatus({ kind: 'success', message: t.eventWithdrawn });
    } catch (error) {
      setStatus({ kind: 'error', message: errorText(error, t) });
    }
  };

  const save = async (submitEvent: FormEvent) => {
    submitEvent.preventDefault();
    if (!editing) return;
    const payload = eventPayload(editing.form, timeZoneOffset);
    const checked = validateEventInput(payload, t);
    setErrors(checked.ok ? [] : checked.errors);
    if (!checked.ok) {
      setStatus({ kind: 'error', message: t.checkHighlightedFields });
      return;
    }
    setStatus({ kind: 'busy', message: t.savingEvent });
    try {
      const coverImageId = editing.keepCover ? editing.event.coverImageId : null;
      const result = await updateMemberEvent(editing.event.id, { ...payload, coverImageId });
      replaceEvent(result.event);
      setEditing(null);
      setStatus({ kind: 'success', message: t.eventSaved });
    } catch (error) {
      if (error instanceof ApiError && error.fields) setErrors(error.fields);
      setStatus({ kind: 'error', message: errorText(error, t) });
    }
  };

  const own = (event: MemberApiEvent) => list === 'mine' || event.submittedBy === member.username;
  const title = list === 'mine' ? t.mySubmissions : t.moderation;

  return (
    <div className="modal-backdrop" onMouseDown={(mouseEvent) => { if (mouseEvent.target === mouseEvent.currentTarget) onClose(); }}>
      <div id="member-events-dialog" className="settings-modal member-events-modal" role="dialog" aria-modal="true"
        aria-labelledby="member-events-title" ref={dialogRef}>
        <header className="settings-modal-header">
          <div className="settings-modal-title">
            <HistoryIcon />
            <h2 id="member-events-title">{editing ? editing.event.name : title}</h2>
          </div>
          <button ref={closeButtonRef} className="button button-icon settings-close" type="button" onClick={onClose}
            aria-label={formatTranslation(t.closeNamed, { name: title })} title={formatTranslation(t.closeNamed, { name: title })}>
            <XIcon />
          </button>
        </header>

        {editing ? (
          <form className="submit-form" onSubmit={(event) => void save(event)} noValidate>
            <div className="settings-scroll-region">
              <EventFormFields value={editing.form} onChange={(form) => setEditing({ ...editing, form })} errors={errors}
                translations={t} timeZone={timeZone} timeZoneOffset={timeZoneOffset} />
              {editing.event.coverImageId && (
                <label className="member-keep-cover">
                  <input type="checkbox" checked={editing.keepCover} onChange={(change) => setEditing({ ...editing, keepCover: change.target.checked })} />
                  {t.keepCover}
                </label>
              )}
            </div>
            <footer className="settings-modal-footer">
              <div className={`settings-import-status${status.kind === 'error' ? ' error-note' : ''}`}
                role={status.kind === 'error' ? 'alert' : 'status'} aria-live="polite">{status.message}</div>
              <button className="button button-secondary" type="button" onClick={() => { setEditing(null); setErrors([]); }}>{t.backToList}</button>
              <button className="button button-primary" type="submit" disabled={status.kind === 'busy'}>
                {status.kind === 'busy' ? t.savingEvent : t.saveEvent}
              </button>
            </footer>
          </form>
        ) : (
          <>
            <div className="settings-scroll-region">
              {loading && events.length === 0 && <p role="status">{t.loadingList}</p>}
              {!loading && events.length === 0 && <p>{list === 'mine' ? t.noSubmissions : t.moderationEmpty}</p>}
              <ul className="member-event-list">
                {events.map((event) => {
                  const isOwn = own(event);
                  return (
                    <li key={event.id} className="member-event-card">
                      <div className="member-event-heading">
                        <strong>{event.name}</strong>
                        <span className={`member-event-status status-${event.status}`}>
                          {formatTranslation(t.eventStatusLabel, { status: statusLabel(event.status, t) })}
                        </span>
                      </div>
                      <p className="field-help">
                        <time dateTime={event.start}>
                          {formatAtUtcOffset(new Date(event.start), locale, timeZoneOffset, { dateStyle: 'medium', timeStyle: 'short' })}
                        </time>
                        {' · '}
                        {event.submittedBy ? formatTranslation(t.submittedByMember, { username: event.submittedBy }) : t.submittedAnonymously}
                      </p>
                      {confirming?.id === event.id ? (
                        <div className="member-event-actions" role="group" aria-label={event.name}>
                          <span>{formatTranslation(confirming.action === 'withdraw' ? t.withdrawConfirm : t.unpublishConfirm, { name: event.name })}</span>
                          <button className="button button-primary" type="button"
                            onClick={() => void (confirming.action === 'withdraw' ? withdraw(event) : moderate(event, 'unpublished'))}>
                            {t.confirmAction}
                          </button>
                          <button className="button button-secondary" type="button" onClick={() => setConfirming(null)}>{t.cancelAction}</button>
                        </div>
                      ) : (
                        <div className="member-event-actions" role="group" aria-label={event.name}>
                          {canEditMemberEvent(member.role, isOwn, event.status) && (
                            <button className="button button-secondary" type="button" onClick={() => {
                              setErrors([]);
                              setStatus({ kind: 'idle', message: '' });
                              setEditing({ event, form: eventFormFromApi(event, timeZoneOffset), keepCover: true });
                            }}>{t.editEvent}</button>
                          )}
                          {canWithdrawMemberEvent(isOwn, event.status) && (
                            <button className="button button-secondary" type="button" onClick={() => setConfirming({ id: event.id, action: 'withdraw' })}>
                              {t.withdrawEvent}
                            </button>
                          )}
                          {member.role === 'Moderator' && nextModerationStatus(event.status, 'published') && (
                            <button className="button button-primary" type="button" onClick={() => void moderate(event, 'published')}>{t.approveEvent}</button>
                          )}
                          {member.role === 'Moderator' && nextModerationStatus(event.status, 'rejected') && (
                            <button className="button button-secondary" type="button" onClick={() => void moderate(event, 'rejected')}>{t.rejectEvent}</button>
                          )}
                          {member.role === 'Moderator' && nextModerationStatus(event.status, 'unpublished') && (
                            <button className="button button-secondary" type="button" onClick={() => setConfirming({ id: event.id, action: 'unpublish' })}>
                              {t.unpublishEvent}
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {nextCursor && (
                <button className="button button-secondary" type="button" disabled={loading} onClick={() => void load(nextCursor)}>{t.loadMore}</button>
              )}
            </div>
            <footer className="settings-modal-footer">
              <div className={`settings-import-status${status.kind === 'error' ? ' error-note' : ''}`}
                role={status.kind === 'error' ? 'alert' : 'status'} aria-live="polite">{status.message}</div>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
