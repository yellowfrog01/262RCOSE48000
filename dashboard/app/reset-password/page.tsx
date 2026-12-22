"use client";

import { useEffect, useState } from "react";
import Image from "next/image";

export const dynamic = "force-dynamic";

export default function ResetPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"sent" | "changed" | null>(null);

  // useSearchParams 는 Suspense 경계를 요구하므로 마운트 후 직접 읽는다.
  useEffect(() => {
    setToken(new URLSearchParams(window.location.search).get("token"));
  }, []);

  async function post(payload: Record<string, string>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/password-reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        setError(await res.text());
        return false;
      }
      return true;
    } catch {
      setError("처리 중 오류가 발생했습니다");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function submitEmail(e: React.FormEvent) {
    e.preventDefault();
    if (await post({ email })) setDone("sent");
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    if (await post({ token: token ?? "", password })) setDone("changed");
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

        <h1 className="text-[20px] font-bold tracking-tight text-ink-900">비밀번호 재설정</h1>

        {done === "sent" && (
          <p className="mt-3 text-[13px] leading-relaxed text-ink-600">
            입력하신 이메일로 가입된 계정이 있다면 재설정 링크를 보냈습니다. 링크는 1시간 동안 유효합니다.
          </p>
        )}
        {done === "changed" && (
          <p className="mt-3 text-[13px] leading-relaxed text-ink-600">
            비밀번호를 변경했습니다. 새 비밀번호로 로그인해 주세요.
          </p>
        )}

        {!done && !token && (
          <>
            <p className="mt-1 text-[13px] text-ink-500">가입한 이메일로 재설정 링크를 보내드립니다.</p>
            <form onSubmit={submitEmail} className="mt-6 flex flex-col gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-ink-600">이메일</span>
              <input
                type="email"
                autoComplete="email"
                autoFocus
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
              />
            </label>

              {error && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-600">{error}</div>
              )}
              <button type="submit" disabled={busy || !email} className="mt-1 w-full rounded-lg bg-accent py-2.5 text-[14px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50">
                {busy ? "보내는 중…" : "재설정 링크 받기"}
              </button>
            </form>
          </>
        )}

        {!done && token && (
          <>
            <p className="mt-1 text-[13px] text-ink-500">새 비밀번호를 입력하세요.</p>
            <form onSubmit={submitPassword} className="mt-6 flex flex-col gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-medium text-ink-600">새 비밀번호 (8자 이상)</span>
              <input
                type="password"
                autoComplete="new-password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
              />
            </label>

              {error && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-600">{error}</div>
              )}
              <button type="submit" disabled={busy || !password} className="mt-1 w-full rounded-lg bg-accent py-2.5 text-[14px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50">
                {busy ? "변경 중…" : "비밀번호 변경"}
              </button>
            </form>
          </>
        )}

        <p className="mt-5 text-[12px] text-ink-500">
          <a href="/login" className="font-medium text-accent hover:underline">
            로그인으로 돌아가기
          </a>
        </p>
      </div>
    </main>
  );
}
