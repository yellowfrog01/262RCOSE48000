import type { Metadata } from "next";
import { LegalDocumentView } from "@/components/legal/LegalDocumentView";
import { TERMS } from "@/lib/legal/documents";

export const metadata: Metadata = { title: "이용약관" };

export default function TermsPage() {
  return <LegalDocumentView doc={TERMS} />;
}
