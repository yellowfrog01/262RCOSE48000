import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { getOnboardingState } from "@/lib/onboarding";
import { sanitizeResearchForCustomer } from "@/lib/onboarding/customer-research";
import { isValidSlug } from "@/lib/paths";
import { missingRequiredFields } from "@/lib/clinic/auto-design";
import { loadOpenInfoChangeRequests, type OpenInfoChangeRequest } from "@/lib/clinic/info-change";
import { clinicInfoRows, inquiryUploadNotice, inquiryUploadOpen, onboardingPageMode } from "@/lib/clinic/info-summary";
import { getServiceClient } from "@/lib/supabase";
import { ClinicInfoSummary } from "@/components/clinic/ClinicInfoSummary";
import { OnboardingForm } from "@/components/onboarding/OnboardingForm";
import { OnboardingProgress } from "@/components/onboarding/OnboardingProgress";

export const dynamic = "force-dynamic";

export default async function OnboardingPage({
  params,
}: {
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const state = await getOnboardingState(params.brand);
  if (!state) notFound();
  const session = await getSession();
  const isAdmin = Boolean(session?.admin);

  const mode = onboardingPageMode(state.status, isAdmin);

  // 고객 입력 단계 — 3섹션 폼 (submitted 상태에서는 제출본 수정 재제출 가능).
  if (mode === "form") {
    return <OnboardingForm present={process.env.NODE_ENV === "development" && process.env.CLINIC_DEMO_PRESENT === "1"} brand={params.brand} state={{ ...state, research: sanitizeResearchForCustomer(state.research) }} missingRequired={missingRequiredFields(state)} />;
  }

  // 제출을 마친 고객 — 메뉴의 "병원 정보"가 막다른 길이 되지 않게 확인한 내용과 변경 요청 창구를 보여 준다.
  if (mode === "summary") {
    const openRequests = await loadOpenInfoChangeRequests(params.brand, getServiceClient()).catch((error): OpenInfoChangeRequest[] | null => {
      console.error("[onboarding] 변경 요청을 못 읽음", error instanceof Error ? error.message : error);
      return null;
    });
    return (
      <ClinicInfoSummary
        brand={params.brand}
        rows={clinicInfoRows(state)}
        openRequests={openRequests}
        inquiryOpen={inquiryUploadOpen(state)}
        inquiryNotice={inquiryUploadNotice(state)}
      />
    );
  }

  // 그 외(고객: 계정 전달 전 준비 단계 / admin: 전체 진행 상태 + 오류 상세).
  return <OnboardingProgress state={state} isAdmin={isAdmin} />;
}
