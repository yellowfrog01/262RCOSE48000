import { notFound } from "next/navigation";
import { FactbookEditor } from "@/components/factbook/FactbookEditor";
import { getSession } from "@/lib/auth";
import { loadBrandConfig } from "@/lib/report/data";
import {
  FactbookStorageUnavailableError,
  loadFactbook,
  type FactbookState,
} from "@/lib/brands/factbook";
import { isValidSlug } from "@/lib/paths";
import { EMPTY_FACTBOOK_PAYLOAD } from "@/lib/brands/factbook-contracts";

export const dynamic = "force-dynamic";

async function loadState(brand: string): Promise<FactbookState> {
  try {
    return await loadFactbook(brand);
  } catch (error) {
    if (error instanceof FactbookStorageUnavailableError) {
      console.error("[factbook-page] storage unavailable", error.cause);
    } else {
      console.error("[factbook-page] load failed", error);
    }
    return {
      availability: false,
      factbook: {
        payload: EMPTY_FACTBOOK_PAYLOAD,
        version: 1,
        updated_at: null,
        confirmed_version: null,
        confirmed_at: null,
      },
    };
  }
}

export default async function FactbookPage({
  params,
}: {
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const [session, config, state] = await Promise.all([
    getSession(),
    loadBrandConfig(params.brand),
    loadState(params.brand),
  ]);

  return (
    <FactbookEditor
      brand={params.brand}
      brandName={config?.brand_name || params.brand}
      initialState={state}
      isAdmin={Boolean(session?.admin)}
    />
  );
}
