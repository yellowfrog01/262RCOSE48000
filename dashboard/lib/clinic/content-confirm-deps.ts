// 라우트용 실제 의존성(세션·서비스 클라이언트·병원 도메인). 시험은 content-confirm.ts 의 handle* 에 대역을 넣는다.
import { authorizeBrand } from "../route-access";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { getBrandSettings } from "../brands/settings";
import { loadBrandConfig } from "../report/data";
import { ContentStorageUnavailableError } from "../content";
import { clinicDomainsFromUrl, clinicPrefixesFrom, type ContentConfirmDeps } from "./content-confirm";

export const liveConfirmDeps: ContentConfirmDeps = {
  authorize: async (brand, capability) => {
    const result = await authorizeBrand(brand, capability);
    return result.ok ? { ok: true, session: result.session } : { ok: false, status: result.response.status };
  },
  client: () => {
    if (!supabaseEnabled()) throw new ContentStorageUnavailableError();
    return getServiceClient();
  },
  clinicDomains: async (brand) => clinicDomainsFromUrl((await loadBrandConfig(brand))?.brand_url),
  clinicPrefixes: async (brand) => {
    const settings = await getBrandSettings(brand);
    return clinicPrefixesFrom(settings.brand_url, settings.owned_url_prefixes);
  },
};
