import { NextResponse } from "next/server";
import { getSession, type Session } from "./auth";
import { canUseBrandCapability, type BrandCapability } from "./access";

export type BrandAuthorization =
  | { ok: true; session: Session }
  | { ok: false; response: NextResponse };

/** Server-side defense in depth for tenant-scoped API routes. */
export async function authorizeBrand(
  brand: string,
  capability: BrandCapability,
): Promise<BrandAuthorization> {
  const session = await getSession();
  if (!session) {
    return { ok: false, response: new NextResponse("unauthorized", { status: 401 }) };
  }
  if (!canUseBrandCapability(session, brand, capability)) {
    return { ok: false, response: new NextResponse("forbidden", { status: 403 }) };
  }
  return { ok: true, session };
}
