const FINAL_CITATION_STAGES = new Set([
  "inline_citation",
  "provider_reference",
  "grounding_chunk",
]);

export interface StageAwareSourceRecord {
  observation_contract_version?: string;
  source_observations?: Array<{
    url?: string;
    title?: string;
    stage?: string;
  }>;
  citations?: Array<{
    url?: string;
    title?: string;
  }>;
}

/**
 * New M0-B records use stage-aware observations as the citation source of
 * truth. Only records without that contract fall back to the historical,
 * stage-less `citations` array.
 */
export function finalCitationsForRawResponse(
  row: StageAwareSourceRecord,
): Array<{ url: string; title: string }> {
  const observations = row.source_observations ?? [];
  const hasObservationContract = Boolean(row.observation_contract_version?.trim());
  const staged = observations
    .filter((source) => FINAL_CITATION_STAGES.has(String(source.stage ?? "").trim()))
    .map((source) => ({
      url: String(source.url ?? "").trim(),
      title: String(source.title ?? "").trim(),
    }))
    .filter((source) => source.url);
  const candidates = hasObservationContract || observations.length > 0
    ? staged
    : (row.citations ?? []).map((citation) => ({
        url: String(citation.url ?? "").trim(),
        title: String(citation.title ?? "").trim(),
      }));
  const unique = new Map<string, { url: string; title: string }>();
  for (const citation of candidates) {
    if (!citation.url) continue;
    const existing = unique.get(citation.url);
    if (!existing || (!existing.title && citation.title)) {
      unique.set(citation.url, citation);
    }
  }
  return [...unique.values()];
}
