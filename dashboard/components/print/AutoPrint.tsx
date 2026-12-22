"use client";

import { useEffect, useRef } from "react";

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

// /print 진입 시 PDF 저장 대화창을 자동으로 띄운다.
// - 파일명에 브랜드·오늘 날짜 반영 (document.title 임시 변경)
// - 차트·폰트 렌더 여유로 약간 지연, 1회만 실행
export function AutoPrint({ brand, brandName }: { brand: string; brandName: string }) {
  const fired = useRef(false);
  useEffect(() => {
    if (fired.current) return;
    fired.current = true;
    const original = document.title;
    const d = new Date();
    const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
    const safe = (brandName || brand).replace(/[\\/:*?"<>|]/g, "");
    document.title = `${safe}_GEO진단_${ymd}`;
    const restore = () => {
      document.title = original;
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    const t = setTimeout(() => window.print(), 700);
    return () => {
      clearTimeout(t);
      document.title = original;
      window.removeEventListener("afterprint", restore);
    };
  }, [brand, brandName]);
  return null;
}
