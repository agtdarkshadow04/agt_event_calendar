import AxeBuilder from '@axe-core/playwright';
import type { Browser, Page } from '@playwright/test';
import { ADMIN_STATE, WIDTHS, expect, hasHorizontalScroll, test } from './fixtures';

// Member accounts and AGT sign-in (#79, spec §9.4 and §9.5) in the browser: the Admin's Members tab, local and AGT
// sign-in through the account dialog, a member's submission without a captcha, editing and withdrawing it, and a
// Moderator's review. The fake AGT IAM in fake-iam.ts answers the AGT sign-ins.

const EDITOR = { username: 'e2e-editor', password: 'editor password 123' };
const MODERATOR = { username: 'e2e-moderator', password: 'moderator password 123' };
const AGT_MODERATOR = { name: 'Vega Ranger', password: 'Vega "Star", +1\\' };

async function expectNoAxeViolations(page: Page, label: string) {
  await page.waitForFunction(() => document.getAnimations()
    .every((animation) => animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity));
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const summary = results.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(', ')}`);
  expect(summary, `axe violations on ${label}`).toEqual([]);
}

async function adminPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ storageState: ADMIN_STATE });
  return context.newPage();
}

async function openAdminTab(page: Page, name: string) {
  await page.goto('/admin');
  await page.getByRole('tab', { name }).click();
  await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
}

async function signInLocal(page: Page, member: { username: string; password: string }) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in or open your account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await dialog.getByLabel('Username').fill(member.username);
  await dialog.getByLabel('Password').fill(member.password);
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('dialog', { name: 'Account' })).toContainText(`Signed in as ${member.username}`);
}

test.describe.serial('member accounts and AGT sign-in', () => {
  test('the Admin creates local members in the Members tab', async ({ browser }) => {
    const page = await adminPage(browser);
    await openAdminTab(page, 'Members');
    for (const [member, role] of [[EDITOR, 'Editor'], [MODERATOR, 'Moderator']] as const) {
      const form = page.locator('form.members-create');
      await form.getByLabel('Username').fill(member.username);
      await form.getByLabel('Role').selectOption(role);
      await form.getByLabel('Password').fill(member.password);
      await form.getByRole('button', { name: 'Create member' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'The member was created.' })).toBeVisible();
      await expect(page.locator('.member-card').filter({ hasText: member.username })).toBeVisible();
    }
    // The shared validator refuses a bad username before the server is asked (FE-6).
    await page.locator('form.members-create').getByLabel('Username').fill('no spaces');
    await page.locator('form.members-create').getByLabel('Password').fill('a long enough password');
    await page.getByRole('button', { name: 'Create member' }).click();
    await expect(page.locator('form.members-create .field-error')).toContainText('Username has an invalid format.');
    await expectNoAxeViolations(page, 'the Members tab');
  });

  test('the account dialog is a proper dialog, and ?page=login opens it', async ({ page }) => {
    await page.goto('/?page=login');
    const dialog = page.getByRole('dialog', { name: 'Sign in' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('group', { name: 'Account type' })).toHaveCount(0);
    await expectNoAxeViolations(page, 'the sign-in dialog');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);
    // Opened from the header button, Escape returns focus there (A11Y-2).
    const opener = page.getByRole('button', { name: 'Sign in or open your account' });
    await opener.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\?page=login$/);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test('an Editor submits without a captcha, edits and withdraws their pending event', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in or open your account' }).click();
    const signIn = page.getByRole('dialog', { name: 'Sign in' });
    await signIn.getByLabel('Username').fill(EDITOR.username);
    await signIn.getByLabel('Password').fill('not the password');
    await signIn.getByRole('button', { name: 'Sign in' }).click();
    await expect(signIn.getByRole('alert')).toContainText('The username or password is incorrect.');
    await signIn.getByLabel('Password').fill(EDITOR.password);
    await signIn.getByRole('button', { name: 'Sign in' }).click();
    const account = page.getByRole('dialog', { name: 'Account' });
    await expect(account).toContainText(`Signed in as ${EDITOR.username}`);
    await expect(account.getByRole('button', { name: 'Moderation' })).toHaveCount(0);
    await expectNoAxeViolations(page, 'the account dialog');
    await page.keyboard.press('Escape');

    for (const name of ['Member Star Party', 'Member Draft']) {
      await page.getByRole('button', { name: 'Add an Event', exact: true }).click();
      const submit = page.getByRole('dialog', { name: 'Add an Event' });
      await expect(submit).toContainText(`Signed in as ${EDITOR.username}: no verification is needed.`);
      await expect(submit.locator('altcha-widget')).toHaveCount(0);
      await submit.getByLabel('Event name').fill(name);
      await submit.getByLabel('Start date and time').fill('2031-05-04T19:00');
      await submit.getByLabel('Event type').fill('Community');
      await submit.getByLabel('Region').fill('Ogatakor Fringe');
      await submit.getByLabel('System').fill('Hadrez');
      await submit.getByLabel('Portal code').fill('0123ABCD4567');
      await submit.getByRole('button', { name: 'Submit' }).click();
      await expect(submit.getByRole('status')).toContainText('Your event was submitted');
      await page.keyboard.press('Escape');
    }

    await page.goto('/?page=submissions');
    const list = page.getByRole('dialog', { name: 'My submissions' });
    await expect(list.locator('.member-event-card')).toHaveCount(2);
    await expect(list).toContainText('Status: Pending');
    await expectNoAxeViolations(page, 'My submissions');

    const draft = list.locator('.member-event-card').filter({ hasText: 'Member Draft' });
    await draft.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByLabel('Event name').fill('Member Draft, renamed');
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog').getByRole('status')).toContainText('The event was saved.');
    const renamed = list.locator('.member-event-card').filter({ hasText: 'Member Draft, renamed' });
    await renamed.getByRole('button', { name: 'Withdraw' }).click();
    await renamed.getByRole('button', { name: 'Confirm' }).click();
    await expect(list.getByRole('status')).toContainText('The event was withdrawn.');
    await expect(list.locator('.member-event-card')).toHaveCount(1);
  });

  test('a Moderator approves the event, which appears on the calendar, and unpublishes it again', async ({ page }) => {
    await signInLocal(page, MODERATOR);
    await page.getByRole('dialog', { name: 'Account' }).getByRole('button', { name: 'Moderation' }).click();
    const queue = page.getByRole('dialog', { name: 'Moderation' });
    const card = queue.locator('.member-event-card').filter({ hasText: 'Member Star Party' });
    await expect(card).toContainText(`Submitted by ${EDITOR.username}`);
    await expectNoAxeViolations(page, 'the moderation queue');
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(queue.getByRole('status')).toContainText('The event was published.');
    await page.keyboard.press('Escape');

    const event = await page.request.get('/api/events');
    const published = (await event.json() as { id: string; name: string }[]).find((item) => item.name === 'Member Star Party');
    expect(published, 'the approved event is public').toBeTruthy();
    await page.goto(`/?event_id=${published!.id}`);
    const details = page.getByRole('dialog', { name: 'Member Star Party' });
    await details.getByRole('button', { name: 'Unpublish' }).click();
    await details.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByRole('dialog', { name: 'Member Star Party' })).toHaveCount(0);
    const after = await (await page.request.get('/api/events')).json() as { name: string }[];
    expect(after.some((item) => item.name === 'Member Star Party')).toBe(false);
  });

  test('the Admin turns AGT sign-in on, and an AGT Moderator signs in', async ({ browser, page }) => {
    const admin = await adminPage(browser);
    await openAdminTab(admin, 'Settings');
    await expect(admin.getByText('AGT sign-in is off.')).toBeVisible();
    await admin.getByRole('checkbox', { name: 'iam.enabled' }).check();
    await admin.getByRole('button', { name: 'Save settings' }).click();
    await expect(admin.getByText('AGT sign-in is on and configured.')).toBeVisible();

    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in or open your account' }).click();
    const dialog = page.getByRole('dialog', { name: 'Sign in' });
    const type = dialog.getByRole('group', { name: 'Account type' });
    await expect(type.getByRole('radio', { name: 'Local account' })).toBeChecked();
    await type.getByRole('radio', { name: 'AGT account' }).check();
    await expect(dialog.getByLabel('Traveller Name')).toBeVisible();
    await expectNoAxeViolations(page, 'the AGT sign-in form');

    await dialog.getByLabel('Traveller Name').fill('Locked Out');
    await dialog.getByLabel('Password').fill('Locked-Out-1');
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Your AGT account is not authorized for the AGT Event Calendar.');

    await dialog.getByLabel('Traveller Name').fill('someone@example.com');
    await dialog.getByLabel('Password').fill('whatever');
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    await expect(dialog.locator('.field-error')).toContainText('Enter your Traveller Name, not an email address.');

    await dialog.getByLabel('Traveller Name').fill(AGT_MODERATOR.name);
    await dialog.getByLabel('Password').fill(AGT_MODERATOR.password);
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    const account = page.getByRole('dialog', { name: 'Account' });
    await expect(account).toContainText(`Signed in as ${AGT_MODERATOR.name}`);
    await expect(account).toContainText('Role: Moderator');
    await expect(account).toContainText('change your password there');
    await expect(account.getByRole('button', { name: 'Change password' })).toHaveCount(0);

    await openAdminTab(admin, 'Members');
    const card = admin.locator('.member-card').filter({ hasText: AGT_MODERATOR.name });
    await expect(card).toContainText('AGT tier: SUBADMIN1');
    await expect(card.getByLabel('Role')).toBeDisabled();
    await expect(card.getByRole('button', { name: 'Set password' })).toHaveCount(0);

    // Turning AGT sign-in off ends the AGT member's session and removes the choice (spec IAM-8).
    await openAdminTab(admin, 'Settings');
    await admin.getByRole('checkbox', { name: 'iam.enabled' }).uncheck();
    await admin.getByRole('button', { name: 'Save settings' }).click();
    await expect(admin.getByText('AGT sign-in is off.')).toBeVisible();
    expect((await page.request.get('/api/member/session')).status()).toBe(401);
    await page.goto('/?page=login');
    await expect(page.getByRole('dialog', { name: 'Sign in' }).getByRole('group', { name: 'Account type' })).toHaveCount(0);
  });

  test('the member dialogs fit every width without horizontal scrolling (UI-12)', async ({ page }) => {
    await signInLocal(page, EDITOR);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/?page=submissions');
      await expect(page.getByRole('dialog', { name: 'My submissions' })).toBeVisible();
      expect(await hasHorizontalScroll(page), `scroll at ${width} px`).toBe(false);
    }
  });
});
