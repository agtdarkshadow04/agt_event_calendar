/**
 * The public UI's member calls (spec MEM-6, IAM-6, #79), all through `apiRequest()` (FE-2). The member session is
 * an HttpOnly cookie: nothing about it is kept in the browser (FE-3, IAM-9).
 */
import type { ApiMember, MemberApiEvent, Page } from './api';
import { ApiError, apiRequest } from './client';
import type { EventStatus } from './validation';

/** The signed-in member, or null when signed out. */
export async function currentMember(): Promise<ApiMember | null> {
  try {
    return await apiRequest<ApiMember>('/api/member/session');
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

export const signInLocal = (username: string, password: string) =>
  apiRequest<ApiMember>('/api/member/login', { method: 'POST', json: { username, password } });

export const signInAgt = (travellerName: string, password: string) =>
  apiRequest<ApiMember>('/api/member/iam/login', { method: 'POST', json: { travellerName, password } });

export const signOut = () => apiRequest<null>('/api/member/logout', { method: 'POST' });

export const changeOwnPassword = (currentPassword: string, password: string) =>
  apiRequest<ApiMember>('/api/member/password', { method: 'POST', json: { currentPassword, password } });

export type MemberEventList = 'mine' | 'moderation';

export function listMemberEvents(list: MemberEventList, cursor: string | null): Promise<Page<MemberApiEvent>> {
  const params = new URLSearchParams({ limit: '20' });
  if (cursor) params.set('cursor', cursor);
  return apiRequest<Page<MemberApiEvent>>(`${list === 'mine' ? '/api/member/events' : '/api/member/moderation'}?${params}`);
}

export const submitMemberEvent = (body: FormData) =>
  apiRequest<{ event: MemberApiEvent }>('/api/member/events', { method: 'POST', body });

export const updateMemberEvent = (id: string, event: Record<string, unknown>) =>
  apiRequest<{ event: MemberApiEvent }>(`/api/member/events/${encodeURIComponent(id)}`, { method: 'PUT', json: event });

export const withdrawMemberEvent = (id: string) =>
  apiRequest<null>(`/api/member/events/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const moderateEvent = (id: string, status: Extract<EventStatus, 'published' | 'rejected' | 'unpublished'>) =>
  apiRequest<{ event: MemberApiEvent }>(`/api/member/events/${encodeURIComponent(id)}/status`, { method: 'POST', json: { status } });
