import type { LegalDocument } from "@/lib/legal/documents";

/** 로그인 없이 보는 약관·처리방침 화면. 가입 화면에서 새 탭으로 연다. */
export function LegalDocumentView({ doc }: { doc: LegalDocument }) {
  return (
    <main className="min-h-screen bg-bg px-4 py-10 sm:px-6">
      <article className="mx-auto w-full max-w-[720px] rounded-xl border border-hairline bg-surface px-5 py-7 sm:px-8">
        <h1 className="text-[20px] font-bold tracking-tight text-ink-900">{doc.title}</h1>
        <p className="mt-1 text-[12px] text-ink-500">시행일 {doc.version}</p>
        {doc.sections.map((section) => (
          <section key={section.heading} className="mt-6">
            <h2 className="text-[14px] font-semibold text-ink-900">{section.heading}</h2>
            {section.paragraphs.map((paragraph) => (
              <p key={paragraph} className="mt-2 text-[13px] leading-6 text-ink-700">
                {paragraph}
              </p>
            ))}
            {section.items && (
              <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[13px] leading-6 text-ink-700">
                {section.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </section>
        ))}
        <p className="mt-8 text-[12px] text-ink-500">
          <a href="/signup" className="font-medium text-accent hover:underline">
            가입 화면으로
          </a>
        </p>
      </article>
    </main>
  );
}
