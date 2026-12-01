import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { MEMBER_ROLES } from '../lib/api';
import type { AdminApiMember, MemberRole, Page } from '../lib/api';
import { ApiError, apiRequest } from '../lib/client';
import type { FieldError } from '../lib/errors';
import { validateMemberUsername, validateNewPassword } from '../lib/validation';
import { errorMessage, fieldMessage, useAdmin } from './context';

/**
 * The Members tab (spec MEM-7): the Admin creates local members, changes roles and the active state, sets passwords
 * and deletes members. AGT members (spec IAM-8) can only be activated, deactivated or deleted. Every change that ends
 * a member's access ends their sessions on the server.
 */
export function MembersPanel() {
  const admin = useAdmin();
  const { t, pt } = admin;
  const [members, setMembers] = useState<AdminApiMember[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState<{ error: boolean; text: string }>({ error: false, text: '' });
  const [form, setForm] = useState({ username: '', role: 'Editor' as MemberRole, password: '' });
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [passwordFor, setPasswordFor] = useState<{ id: string; value: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const load = useCallback(async (cursor: string | null, search: string) => {
    try {
      const params = new URLSearchParams({ limit: '50' });
      if (cursor) params.set('cursor', cursor);
      if (search.trim()) params.set('q', search.trim());
      const page = await apiRequest<Page<AdminApiMember>>(`/api/admin/members?${params}`);
      setMembers((current) => (cursor ? [...current, ...page.items] : page.items));
      setNextCursor(page.nextCursor);
    } catch (error) {
      setMessage({ error: true, text: errorMessage(error, admin) });
    }
  }, []);

  useEffect(() => {
    void load(null, '');
  }, [load]);

  const done = (text: string) => {
    setMessage({ error: false, text });
    void load(null, query);
  };
  const failed = (error: unknown) => setMessage({ error: true, text: errorMessage(error, admin) });

  const create = async (event: FormEvent) => {
    event.preventDefault();
    const username = validateMemberUsername(form.username, pt);
    const password = validateNewPassword(form.password, 'password', pt);
    const problems = [...(username.ok ? [] : username.errors), ...(password.ok ? [] : password.errors)];
    setErrors(problems);
    if (problems.length > 0) return;
    try {
      await apiRequest('/api/admin/members', { method: 'POST', json: form });
      setForm({ username: '', role: 'Editor', password: '' });
      done(t.memberCreated);
    } catch (error) {
      if (error instanceof ApiError && error.fields) setErrors(error.fields);
      failed(error);
    }
  };

  const replace = async (member: AdminApiMember, change: { role?: MemberRole; isActive?: boolean }) => {
    try {
      await apiRequest(`/api/admin/members/${member.id}`, { method: 'PUT', json: { role: member.role, isActive: member.isActive, ...change } });
      done(t.memberSaved);
    } catch (error) {
      failed(error);
    }
  };

  const setPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!passwordFor) return;
    const checked = validateNewPassword(passwordFor.value, 'password', pt);
    if (!checked.ok) {
      setMessage({ error: true, text: fieldMessage(checked.errors[0], pt.memberPassword, admin) });
      return;
    }
    try {
      await apiRequest(`/api/admin/members/${passwordFor.id}/password`, { method: 'POST', json: { password: passwordFor.value } });
      setPasswordFor(null);
      done(t.memberPasswordSet);
    } catch (error) {
      failed(error);
    }
  };

  const remove = async (member: AdminApiMember) => {
    try {
      await apiRequest(`/api/admin/members/${member.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      done(t.memberDeleted);
    } catch (error) {
      failed(error);
    }
  };

  const errorFor = (field: string, label: string) => errors
    .filter((error) => error.field === field).map((error) => fieldMessage(error, label, admin)).join(' ');
  const roleLabel = (role: MemberRole) => (role === 'Moderator' ? pt.roleModerator : pt.roleEditor);
  const usernameError = errorFor('username', pt.memberUsername);
  const passwordError = errorFor('password', pt.memberPassword);

  return (
    <section className="admin-panel" aria-labelledby="members-title">
      <h2 id="members-title">{t.tabMembers}</h2>
      <p>{t.membersIntro}</p>

      <form className="members-create" onSubmit={(event) => void create(event)} noValidate>
        <h3>{t.createMember}</h3>
        <div className="form-grid">
          <label className="field">
            <span>{pt.memberUsername}</span>
            <input value={form.username} autoComplete="off" maxLength={64} aria-invalid={usernameError ? true : undefined}
              aria-describedby="member-username-help member-username-error"
              onChange={(change) => setForm({ ...form, username: change.target.value })} />
            <small id="member-username-help" className="field-help">{t.memberUsernameHelp}</small>
            {usernameError && <small id="member-username-error" className="field-error">{usernameError}</small>}
          </label>
          <label className="field">
            <span>{t.memberRole}</span>
            <select value={form.role} onChange={(change) => setForm({ ...form, role: change.target.value as MemberRole })}>
              {MEMBER_ROLES.map((role) => <option key={role} value={role}>{roleLabel(role)}</option>)}
            </select>
          </label>
          <label className="field">
            <span>{pt.memberPassword}</span>
            <input type="password" value={form.password} autoComplete="new-password" aria-invalid={passwordError ? true : undefined}
              aria-describedby="member-password-error"
              onChange={(change) => setForm({ ...form, password: change.target.value })} />
            {passwordError && <small id="member-password-error" className="field-error">{passwordError}</small>}
          </label>
        </div>
        <div className="admin-toolbar">
          <button className="button button-primary" type="submit">{t.createMember}</button>
        </div>
      </form>

      <form className="admin-toolbar" role="search" onSubmit={(event) => { event.preventDefault(); void load(null, query); }}>
        <label className="field">
          <span>{t.searchMembers}</span>
          <input type="search" value={query} onChange={(change) => setQuery(change.target.value)} />
        </label>
        <button className="button button-secondary" type="submit">{t.search}</button>
      </form>

      <p className={message.error ? 'error-note' : 'settings-import-status'} role={message.error ? 'alert' : 'status'} aria-live="polite">
        {message.text}
      </p>

      {members.length === 0 ? <p>{t.noMembers}</p> : (
        <ul className="member-list">
          {members.map((member) => {
            const agt = member.authSource === 'agt_iam';
            return (
              <li key={member.id} className="member-card">
                <div className="member-card-heading">
                  <strong>{member.username}</strong>
                  <span className="admin-badge">{agt ? pt.agtAccount : pt.localAccount}</span>
                  {!member.isActive && <span className="admin-badge danger">{t.memberInactive}</span>}
                </div>
                {agt && (
                  <p className="field-help">
                    {t.memberTravellerId.replace('{{id}}', member.agtTravellerId ?? '')}
                    {' · '}
                    {t.memberTier.replace('{{tier}}', member.iamPermission ?? '')}
                  </p>
                )}
                {agt && <p className="field-help">{t.memberManagedByIam}</p>}
                <div className="admin-toolbar">
                  <label className="field">
                    <span>{t.memberRole}</span>
                    <select value={member.role} disabled={agt}
                      onChange={(change) => void replace(member, { role: change.target.value as MemberRole })}>
                      {MEMBER_ROLES.map((role) => <option key={role} value={role}>{roleLabel(role)}</option>)}
                    </select>
                  </label>
                  <button className="button button-secondary" type="button" onClick={() => void replace(member, { isActive: !member.isActive })}>
                    {member.isActive ? t.deactivateMember : t.activateMember}
                  </button>
                  {!agt && (
                    <button className="button button-secondary" type="button" aria-expanded={passwordFor?.id === member.id}
                      onClick={() => setPasswordFor(passwordFor?.id === member.id ? null : { id: member.id, value: '' })}>
                      {t.setMemberPassword}
                    </button>
                  )}
                  {confirmDelete === member.id ? (
                    <>
                      <span>{t.confirmDeleteMember.replace('{{username}}', member.username)}</span>
                      <button className="button button-primary" type="button" onClick={() => void remove(member)}>{t.deleteMember}</button>
                      <button className="button button-secondary" type="button" onClick={() => setConfirmDelete(null)}>{pt.cancelAction}</button>
                    </>
                  ) : (
                    <button className="button button-secondary" type="button" onClick={() => setConfirmDelete(member.id)}>{t.deleteMember}</button>
                  )}
                </div>
                {passwordFor?.id === member.id && (
                  <form className="admin-toolbar" onSubmit={(event) => void setPassword(event)} noValidate>
                    <label className="field">
                      <span>{pt.newPassword}</span>
                      <input type="password" autoComplete="new-password" value={passwordFor.value}
                        onChange={(change) => setPasswordFor({ id: member.id, value: change.target.value })} />
                    </label>
                    <button className="button button-primary" type="submit">{t.setMemberPassword}</button>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {nextCursor && (
        <button className="button button-secondary" type="button" onClick={() => void load(nextCursor, query)}>{pt.loadMore}</button>
      )}
    </section>
  );
}
