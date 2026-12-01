import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ApiMember } from '../lib/api';
import { roleAtLeast } from '../lib/api';
import { ApiError } from '../lib/client';
import { errorText, fieldErrorText } from '../lib/errors';
import type { FieldError } from '../lib/errors';
import { changeOwnPassword, signInAgt, signInLocal, signOut } from '../lib/memberApi';
import type { MemberEventList } from '../lib/memberApi';
import { LIMITS, validateIamCredentials, validateNewPassword } from '../lib/validation';
import { formatTranslation, getTranslations } from '../translations';
import { UserIcon, XIcon } from './Icons';
import { useDialog } from './useDialog';

interface AccountModalProps {
  locale: string;
  member: ApiMember | null;
  /** AGT sign-in is on and configured (spec IAM-1): offer the account-type choice. */
  agtSignIn: boolean;
  onMemberChange: (member: ApiMember | null) => void;
  onOpenList: (list: MemberEventList) => void;
  onClose: () => void;
}

type Status = { kind: 'idle' | 'busy' | 'success' | 'error'; message: string };

/**
 * The member's account (spec MEM-8): signed out, the sign-in form, with a labelled radio group choosing a local or an
 * AGT account while AGT sign-in is available (IAM-10); signed in, who they are, their lists, the password change of
 * local members, and Sign out. Passwords are never kept anywhere in the browser (IAM-9).
 */
export function AccountModal({ locale, member, agtSignIn, onMemberChange, onOpenList, onClose }: AccountModalProps) {
  const t = getTranslations(locale);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [accountType, setAccountType] = useState<'local' | 'agt'>('local');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [status, setStatus] = useState<Status>({ kind: 'idle', message: '' });
  useDialog(dialogRef, closeButtonRef, onClose);

  const agt = agtSignIn && accountType === 'agt';
  const failed = (error: unknown) => {
    if (error instanceof ApiError && error.fields) setErrors(error.fields);
    setStatus({ kind: 'error', message: errorText(error, t) });
  };

  const signIn = async (event: FormEvent) => {
    event.preventDefault();
    if (agt) {
      // Sent to AGT IAM unchanged and untrimmed (spec IAM-6); checked with the server's own rules first (FE-6).
      const checked = validateIamCredentials(name, password, t);
      setErrors(checked.ok ? [] : checked.errors);
      if (!checked.ok) return;
    } else {
      const missing = [
        ...(name.trim() ? [] : [{ field: 'username', code: 'required' as const, message: '' }]),
        ...(password ? [] : [{ field: 'password', code: 'required' as const, message: '' }]),
      ];
      setErrors(missing);
      if (missing.length) return;
    }
    setStatus({ kind: 'busy', message: t.signingIn });
    try {
      const signedIn = agt ? await signInAgt(name, password) : await signInLocal(name, password);
      setPassword('');
      setErrors([]);
      setStatus({ kind: 'idle', message: '' });
      onMemberChange(signedIn);
    } catch (error) {
      setPassword('');
      failed(error);
    }
  };

  const leave = async () => {
    try {
      await signOut();
    } catch {
      // The session may already have ended; the member is signed out either way.
    }
    onMemberChange(null);
  };

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    const checked = validateNewPassword(newPassword, 'password', t);
    const missing = currentPassword ? [] : [{ field: 'currentPassword', code: 'required' as const, message: '' }];
    const problems = [...missing, ...(checked.ok ? [] : checked.errors)];
    setErrors(problems);
    if (problems.length) return;
    setStatus({ kind: 'busy', message: t.savingEvent });
    try {
      await changeOwnPassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setStatus({ kind: 'success', message: t.passwordChanged });
    } catch (error) {
      failed(error);
    }
  };

  const fieldText = (field: string, label: string) => errors
    .filter((error) => error.field === field).map((error) => fieldErrorText(error, label, t)).join(' ');
  const nameLabel = agt ? t.travellerName : t.memberUsername;
  const nameError = fieldText(agt ? 'travellerName' : 'username', nameLabel);
  const passwordError = fieldText('password', t.memberPassword);
  const currentError = fieldText('currentPassword', t.currentPassword);
  const roleName = member?.role === 'Moderator' ? t.roleModerator : t.roleEditor;

  return (
    <div className="modal-backdrop" onMouseDown={(mouseEvent) => { if (mouseEvent.target === mouseEvent.currentTarget) onClose(); }}>
      <div id="account-dialog" className="settings-modal account-modal" role="dialog" aria-modal="true" aria-labelledby="account-title" ref={dialogRef}>
        <header className="settings-modal-header">
          <div className="settings-modal-title">
            <UserIcon />
            <h2 id="account-title">{member ? t.account : t.signIn}</h2>
          </div>
          <button ref={closeButtonRef} className="button button-icon settings-close" type="button" onClick={onClose} aria-label={t.closeAccount} title={t.closeAccount}>
            <XIcon />
          </button>
        </header>

        <div className="settings-scroll-region">
          {member === null ? (
            <form className="account-form" onSubmit={(event) => void signIn(event)} noValidate>
              {agtSignIn && (
                <fieldset className="account-type">
                  <legend>{t.accountType}</legend>
                  <label>
                    <input type="radio" name="account-type" value="local" checked={accountType === 'local'}
                      onChange={() => { setAccountType('local'); setErrors([]); }} />
                    {t.localAccount}
                  </label>
                  <label>
                    <input type="radio" name="account-type" value="agt" checked={accountType === 'agt'}
                      onChange={() => { setAccountType('agt'); setErrors([]); }} />
                    {t.agtAccount}
                  </label>
                </fieldset>
              )}
              {agt && <p className="field-help">{t.agtSignInHelp}</p>}
              <label className="field">
                <span>{nameLabel}</span>
                <input value={name} onChange={(change) => setName(change.target.value)} autoComplete="username"
                  maxLength={agt ? LIMITS.iamCredential : 1024} aria-invalid={nameError ? true : undefined}
                  aria-describedby={nameError ? 'account-name-error' : undefined} />
                {nameError && <small id="account-name-error" className="field-error">{nameError}</small>}
              </label>
              <label className="field">
                <span>{t.memberPassword}</span>
                <input type="password" value={password} onChange={(change) => setPassword(change.target.value)} autoComplete="current-password"
                  maxLength={agt ? LIMITS.iamCredential : 1024} aria-invalid={passwordError ? true : undefined}
                  aria-describedby={passwordError ? 'account-password-error' : undefined} />
                {passwordError && <small id="account-password-error" className="field-error">{passwordError}</small>}
              </label>
              <button className="button button-primary" type="submit" disabled={status.kind === 'busy'}>
                {status.kind === 'busy' ? t.signingIn : t.signIn}
              </button>
            </form>
          ) : (
            <div className="account-summary">
              <p><strong>{formatTranslation(t.signedInAs, { username: member.username })}</strong></p>
              <p className="field-help">
                {formatTranslation(t.roleLabel, { role: roleName })}
                {' · '}
                {member.authSource === 'agt_iam' ? t.agtAccount : t.localAccount}
              </p>
              <div className="account-actions">
                <button className="button button-secondary" type="button" onClick={() => onOpenList('mine')}>{t.mySubmissions}</button>
                {roleAtLeast(member.role, 'Moderator') && (
                  <button className="button button-secondary" type="button" onClick={() => onOpenList('moderation')}>{t.moderation}</button>
                )}
                <button className="button button-secondary" type="button" onClick={() => void leave()}>{t.signOut}</button>
              </div>
              {member.authSource === 'agt_iam' ? (
                <p className="field-help">{t.agtPasswordNote}</p>
              ) : (
                <form className="account-form" onSubmit={(event) => void changePassword(event)} noValidate>
                  <h3>{t.changePassword}</h3>
                  <label className="field">
                    <span>{t.currentPassword}</span>
                    <input type="password" value={currentPassword} onChange={(change) => setCurrentPassword(change.target.value)}
                      autoComplete="current-password" aria-invalid={currentError ? true : undefined}
                      aria-describedby={currentError ? 'account-current-error' : undefined} />
                    {currentError && <small id="account-current-error" className="field-error">{currentError}</small>}
                  </label>
                  <label className="field">
                    <span>{t.newPassword}</span>
                    <input type="password" value={newPassword} onChange={(change) => setNewPassword(change.target.value)}
                      autoComplete="new-password" aria-invalid={passwordError ? true : undefined}
                      aria-describedby={passwordError ? 'account-new-error' : undefined} />
                    {passwordError && <small id="account-new-error" className="field-error">{passwordError}</small>}
                  </label>
                  <button className="button button-secondary" type="submit" disabled={status.kind === 'busy'}>{t.changePassword}</button>
                </form>
              )}
            </div>
          )}
        </div>

        <footer className="settings-modal-footer">
          <div className={`settings-import-status${status.kind === 'error' ? ' error-note' : ''}`}
            role={status.kind === 'error' ? 'alert' : 'status'} aria-live="polite">
            {status.kind === 'busy' ? '' : status.message}
          </div>
        </footer>
      </div>
    </div>
  );
}
