import type { CustomProviderSummary, MyModelsResponse, SaveCustomProviderRequest } from "@lcr/shared";
import { call } from "../api.ts";

// 用户自己的模型服务接口（ADR D14），见 server/src/agent/model-routes.ts。

export const modelsApi = {
  custom: () => call<MyModelsResponse>("GET", "/api/models/custom"),
  testCustom: (body: SaveCustomProviderRequest) => call<{ ok: true }>("POST", "/api/models/custom/test", body),
  testSavedCustom: (id: string, body: SaveCustomProviderRequest) =>
    call<{ ok: true }>("POST", `/api/models/custom/${encodeURIComponent(id)}/test`, body),
  discoverCustom: (body: { api: string; baseUrl: string; key?: string; id?: string }) =>
    call<{ models: { id: string; name?: string }[] }>("POST", "/api/models/custom/discover", body),
  createCustom: (body: SaveCustomProviderRequest) => call<{ ok: true; id: string }>("POST", "/api/models/custom", body),
  updateCustom: (id: string, body: SaveCustomProviderRequest) => call<{ ok: true }>("PUT", `/api/models/custom/${encodeURIComponent(id)}`, body),
  deleteCustom: (id: string) => call<{ ok: true }>("DELETE", `/api/models/custom/${encodeURIComponent(id)}`),
};

export type { CustomProviderSummary };