"use client";

import { useState } from "react";
import Image from "next/image";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (!res.ok) {
        setError(await res.text());
        setBusy(false);
        return;
      }
      // 클라이언트 라우터 내비게이션(replace+refresh)은 로그인 직후 라우터
      // 캐시·리다이렉트와 경합해 흰 화면이 남는다 — 새 세션 쿠키로 전체
      // 페이지 이동해 서버 렌더부터 다시 시작한다. 고객은 본인 브랜드 직행.
      const data = (await res.json().catch(() => null)) as { brand?: string | null } | null;
      window.location.replace(data?.brand ? `/${data.brand}` : "/");
    } catch {
      setError("로그인 중 오류가 발생했습니다");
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

        <h1 className="text-[20px] font-bold tracking-tight text-ink-900">로그인</h1>
        <p className="mt-1 text-[13px] text-ink-500">계정 정보를 입력하세요.</p>

        <form onSubmit={submit} className="mt-6 flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-600">아이디 (이메일 또는 발급받은 ID)</span>
            <input
              type="text"
              autoComplete="username"
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-600">비밀번호</span>
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[14px] text-ink-900 outline-none focus:border-accent"
            />
          </label>

          {error && (
            <div className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-600">{error}</div>
          )}

          <button
            type="submit"
            disabled={busy || !email || !password}
            className="mt-1 w-full rounded-lg bg-accent py-2.5 text-[14px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "로그인 중…" : "로그인"}
          </button>
        </form>

        <p className="mt-5 flex items-center justify-between text-[12px] text-ink-500">
          <a href="/signup" className="font-medium text-accent hover:underline">
            무료로 시작하기
          </a>
          <a href="/reset-password" className="hover:underline">
            비밀번호를 잊으셨나요?
          </a>
        </p>
      </div>
    </main>
  );
}
