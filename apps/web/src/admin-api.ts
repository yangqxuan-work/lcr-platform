import type {
  AdminAuditResponse,
  AdminInvite,
  AdminInvitesResponse,
  AdminOverview,
  AdminUser,
  AdminUsersResponse,
  AuthConfig,
  CreateInviteRequest,
  CreateInviteResponse,
  RegistrationSettingsResponse,
  ResetPasswordResponse,
} from "@lcr/shared";
import { call } from "./api.ts";

const enc = encodeURIComponent;

export const adminApi = {
  overview: () => call<AdminOverview>("GET", "/api/admin/overview"),
  users: () => call<AdminUsersResponse>("GET", "/api/admin/users"),
  setStatus: (id: string, status: "active" | "disabled") => call<{ user: AdminUser }>("POST", `/api/admin/users/${enc(id)}/status`, { status }),
  setRole: (id: string, role: "admin" | "user") => call<{ user: AdminUser }>("POST", `/api/admin/users/${enc(id)}/role`, { role }),
  logoutUser: (id: string) => call<{ user: AdminUser }>("POST", `/api/admin/users/${enc(id)}/logout`),
  resetPassword: (id: string) => call<ResetPasswordResponse>("POST", `/api/admin/users/${enc(id)}/password`),
  registration: () => call<RegistrationSettingsResponse>("GET", "/api/admin/registration"),
  saveRegistration: (settings: AuthConfig) => call<RegistrationSettingsResponse>("PUT", "/api/admin/registration", settings),
  invites: () => call<AdminInvitesResponse>("GET", "/api/admin/invites"),
  createInvite: (body: CreateInviteRequest) => call<CreateInviteResponse>("POST", "/api/admin/invites", body),
  revokeInvite: (id: string) => call<{ invite: AdminInvite }>("POST", `/api/admin/invites/${enc(id)}/revoke`),
  audit: (params: { category?: string; limit?: number; before?: number }) => {
    const query = new URLSearchParams();
    if (params.category) query.set("category", params.category);
    if (params.limit) query.set("limit", String(params.limit));
    if (params.before) query.set("before", String(params.before));
    const suffix = query.toString() ? `?${query}` : "";
    return call<AdminAuditResponse>("GET", `/api/admin/audit${suffix}`);
  },
};
