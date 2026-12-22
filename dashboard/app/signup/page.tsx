"use client";

import { useState } from "react";
import Image from "next/image";
import { PRIVACY_VERSION, TERMS_VERSION } from "@/lib/legal/documents";

export const dynamic = "force-dynamic";

export default function SignupPage() {
  const [clinicName, setClinicName] = useState("");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [agreePrivacy, setAgreePrivacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clinicName,
          websiteUrl,
          email,
          password,
          agreeTerms,
          agreePrivacy,
          termsVersion: TERMS_VERSION,
          privacyVersion: PRIVACY_VERSION,
        }),
      });
      if (!res.ok) {
        setError(await res.text());
        setBusy(false);
        return;
      }
      const data = (await res.json().catch(() => null)) as { brand?: string | null } | null;
      // 새 세션 쿠키로 전체 페이지 이동 (로그인 페이지와 같은 이유).
      window.location.replace(data?.brand ? `/${data.brand}` : "/");
    } catch {
      setError("가입 중 오류가 발생했습니다");
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg px-6">
      <div className="w-full max-w-[360px]">
        <div className="mb-7 flex items-center gap-2">
          <Image src="/clinic-auto.svg" alt="클리닉 오토" width={164} height={36} className="h-9 w-auto object-contain" priority />
          <span className="ml-1 rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent">
            GEO 진단
          </span>
        </div>

        <h1 className="text-[20px] font-bold tracking-tight text-ink-900">무료로 시작하기</h1>
        <p className="mt-1 text-[13px] text-ink-500">
          병원 정보를 입력하면 AI 검색에서의 노출 현황 분석을 시작합니다.
        </p>

        <form onSubmit={submit} className="mt-6 flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-600">병원 이름</span>
            <input
              type="text"
              autoComplete="organization"
              autoFocus
              value={clinicName}
              onChange={(e) => setClinicName(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-600">홈페이지 주소</span>
            <input
              type="url"
              autoComplete="url"
              placeholder="https://"
              value={websiteUrl}
              onChange={(e) => setWebsiteUrl(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-600">이메일</span>
            <input
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-600">비밀번호 (8자 이상)</span>
            <input
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
            />
          </label>


          <fieldset className="mt-1 rounded-lg border border-hairline bg-surface px-3 py-2.5">
            <legend className="sr-only">약관 동의</legend>
            <label className="flex items-center gap-2 border-b border-hairline pb-2 text-[13px] font-semibold text-ink-900">
              <input
                type="checkbox"
                checked={agreeTerms && agreePrivacy}
                onChange={(e) => {
                  setAgreeTerms(e.target.checked);
                  setAgreePrivacy(e.target.checked);
                }}
                className="h-4 w-4 accent-accent"
              />
              모두 동의합니다
            </label>
            <label className="mt-2 flex items-center gap-2 text-[12px] text-ink-700">
              <input
                type="checkbox"
                checked={agreeTerms}
                onChange={(e) => setAgreeTerms(e.target.checked)}
                className="h-4 w-4 accent-accent"
              />
              <span>
                <span className="font-medium text-accent">(필수)</span> 이용약관 동의
              </span>
              <a href="/terms" target="_blank" rel="noopener" className="ml-auto text-ink-500 underline">
                보기
              </a>
            </label>
            <label className="mt-1.5 flex items-center gap-2 text-[12px] text-ink-700">
              <input
                type="checkbox"
                checked={agreePrivacy}
                onChange={(e) => setAgreePrivacy(e.target.checked)}
                className="h-4 w-4 accent-accent"
              />
              <span>
                <span className="font-medium text-accent">(필수)</span> 개인정보 수집·이용 동의
              </span>
              <a href="/privacy" target="_blank" rel="noopener" className="ml-auto text-ink-500 underline">
                보기
              </a>
            </label>
            <p className="mt-2 text-[11px] leading-4 text-ink-500">
              이메일·병원 정보를 서비스 제공에 쓰며, AI 측정과 콘텐츠 작성을 위해 병원 정보가 미국의 AI 서비스로
              전송됩니다. 자세한 내용은 개인정보 처리방침을 확인해 주세요.
            </p>
          </fieldset>

          {error && (
            <div className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-600">{error}</div>
          )}

          <button
            type="submit"
            disabled={busy || !clinicName || !websiteUrl || !email || !password || !agreeTerms || !agreePrivacy}
            className="mt-1 w-full rounded-lg bg-accent py-2.5 text-[14px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "가입 중…" : "가입하고 시작하기"}
          </button>
        </form>

        <p className="mt-5 text-[12px] text-ink-500">
          이미 계정이 있으신가요?{" "}
          <a href="/login" className="font-medium text-accent hover:underline">
            로그인
          </a>
        </p>
      </div>
    </main>
  );
}
