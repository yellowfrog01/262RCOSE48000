-- Atomically publish one audit run and replace all run-owned child rows.
--
-- 07_publish.py uploads immutable Storage objects first, then calls this RPC.
-- PostgreSQL executes the function in one transaction, so dashboards observe
-- either the previous published run or the complete replacement, never a
-- partially deleted/inserted child set.
--
-- This migration assumes 0006, 0007, 0008, and 0010 have already run.

create or replace function public.publish_audit_run(
  p_brand jsonb,
  p_audit_run jsonb,
  p_report_files jsonb,
  p_prompt_results jsonb,
  p_run_metrics jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_run_id text;
  v_brand_slug text;
  v_existing_brand_slug text;
  v_existing_status text;
  v_existing_content_hash text;
  v_content_hash text;
  v_published_at timestamptz := clock_timestamp();
begin
  if jsonb_typeof(p_brand) is distinct from 'object'
     or jsonb_typeof(p_audit_run) is distinct from 'object' then
    raise exception using
      errcode = '22023',
      message = 'p_brand and p_audit_run must be JSON objects';
  end if;

  if jsonb_typeof(p_report_files) is distinct from 'array'
     or jsonb_typeof(p_prompt_results) is distinct from 'array'
     or jsonb_typeof(p_run_metrics) is distinct from 'array' then
    raise exception using
      errcode = '22023',
      message = 'publish child payloads must be JSON arrays';
  end if;

  v_run_id := nullif(btrim(p_audit_run->>'run_id'), '');
  v_brand_slug := nullif(btrim(p_audit_run->>'brand_slug'), '');
  if v_run_id is null or v_brand_slug is null then
    raise exception using
      errcode = '22023',
      message = 'audit run_id and brand_slug are required';
  end if;
  if nullif(btrim(p_brand->>'slug'), '') is distinct from v_brand_slug then
    raise exception using
      errcode = '22023',
      message = 'brand.slug must match audit_run.brand_slug';
  end if;
  v_content_hash := nullif(btrim(p_audit_run->'config_snapshot'->>'publish_content_hash'), '');
  if v_content_hash is null then
    raise exception using
      errcode = '22023',
      message = 'config_snapshot.publish_content_hash is required';
  end if;

  if coalesce(jsonb_typeof(p_brand->'name_variants'), 'array') <> 'array'
     or coalesce(jsonb_typeof(p_brand->'domains'), 'array') <> 'array'
     or coalesce(jsonb_typeof(p_brand->'brand_keywords'), 'array') <> 'array'
     or coalesce(jsonb_typeof(p_audit_run->'engines'), 'array') <> 'array' then
    raise exception using
      errcode = '22023',
      message = 'brand list fields and audit_run.engines must be JSON arrays';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_report_files || p_prompt_results || p_run_metrics) as item(value)
     where jsonb_typeof(value) is distinct from 'object'
  ) then
    raise exception using
      errcode = '22023',
      message = 'publish child arrays may contain only JSON objects';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_report_files || p_prompt_results || p_run_metrics) as item(value)
     where nullif(btrim(value->>'run_id'), '') is distinct from v_run_id
        or nullif(btrim(value->>'brand_slug'), '') is distinct from v_brand_slug
  ) then
    raise exception using
      errcode = '22023',
      message = 'every child row must match the audit run_id and brand_slug';
  end if;

  -- Serialize replacement and latest-pointer updates for this brand. The run
  -- lock also makes same-run retries deterministic if two workers race.
  perform pg_advisory_xact_lock(hashtextextended('publish-brand:' || v_brand_slug, 0));
  perform pg_advisory_xact_lock(hashtextextended('publish-run:' || v_run_id, 0));

  select brand_slug, status, config_snapshot->>'publish_content_hash'
    into v_existing_brand_slug, v_existing_status, v_existing_content_hash
    from public.audit_runs
   where run_id = v_run_id;
  if found and v_existing_brand_slug is distinct from v_brand_slug then
    raise exception using
      errcode = '23514',
      message = format('run_id %s already belongs to brand %s', v_run_id, v_existing_brand_slug);
  end if;
  if found
     and v_existing_status = 'published'
     and v_existing_content_hash is distinct from v_content_hash then
    raise exception using
      errcode = '23514',
      message = format('published run %s is immutable; publish changed content with a new run_id', v_run_id);
  end if;

  insert into public.brands (
    slug,
    name,
    name_variants,
    domains,
    category,
    brand_url,
    brand_keywords,
    status
  ) values (
    v_brand_slug,
    coalesce(nullif(p_brand->>'name', ''), v_brand_slug),
    coalesce(array(select jsonb_array_elements_text(p_brand->'name_variants')), '{}'::text[]),
    coalesce(array(select jsonb_array_elements_text(p_brand->'domains')), '{}'::text[]),
    nullif(p_brand->>'category', ''),
    nullif(p_brand->>'brand_url', ''),
    coalesce(array(select jsonb_array_elements_text(p_brand->'brand_keywords')), '{}'::text[]),
    coalesce(nullif(p_brand->>'status', ''), 'active')
  )
  on conflict (slug) do update set
    name = excluded.name,
    name_variants = excluded.name_variants,
    domains = excluded.domains,
    category = excluded.category,
    brand_url = excluded.brand_url,
    brand_keywords = excluded.brand_keywords,
    status = excluded.status;

  insert into public.audit_runs (
    run_id,
    brand_slug,
    status,
    "trigger",
    engines,
    config_snapshot,
    parse_version,
    schema_version,
    calls_planned,
    calls_done,
    calls_failed,
    published_at,
    failed_at,
    error_message,
    notes
  ) values (
    v_run_id,
    v_brand_slug,
    'publishing',
    coalesce(nullif(p_audit_run->>'trigger', ''), 'manual'),
    coalesce(array(select jsonb_array_elements_text(p_audit_run->'engines')), '{}'::text[]),
    coalesce(nullif(p_audit_run->'config_snapshot', 'null'::jsonb), '{}'::jsonb),
    coalesce(nullif(p_audit_run->>'parse_version', '')::int, 1),
    nullif(p_audit_run->>'schema_version', ''),
    nullif(p_audit_run->>'calls_planned', '')::int,
    nullif(p_audit_run->>'calls_done', '')::int,
    nullif(p_audit_run->>'calls_failed', '')::int,
    null,
    null,
    null,
    nullif(p_audit_run->>'notes', '')
  )
  on conflict (run_id) do update set
    brand_slug = excluded.brand_slug,
    status = 'publishing',
    "trigger" = excluded."trigger",
    engines = excluded.engines,
    config_snapshot = excluded.config_snapshot,
    parse_version = excluded.parse_version,
    schema_version = excluded.schema_version,
    calls_planned = excluded.calls_planned,
    calls_done = excluded.calls_done,
    calls_failed = excluded.calls_failed,
    published_at = null,
    failed_at = null,
    error_message = null,
    notes = excluded.notes;

  delete from public.prompt_results where run_id = v_run_id;
  delete from public.run_metrics where run_id = v_run_id;
  delete from public.report_files where run_id = v_run_id;

  insert into public.report_files (
    brand_slug,
    run_id,
    kind,
    storage_bucket,
    storage_key,
    bytes,
    content_hash
  )
  select
    value->>'brand_slug',
    value->>'run_id',
    value->>'kind',
    coalesce(nullif(value->>'storage_bucket', ''), 'aieo-artifacts'),
    value->>'storage_key',
    nullif(value->>'bytes', '')::bigint,
    nullif(value->>'content_hash', '')
  from jsonb_array_elements(p_report_files) as item(value);

  insert into public.prompt_results (
    run_id,
    brand_slug,
    prompt_id,
    engine,
    run_number,
    category_code,
    category,
    subcategory,
    target_competitor,
    surfacing_outcome,
    h2h_verdict,
    our_brand_recommended,
    our_brand_rank,
    evasion,
    off_topic,
    insufficient_info,
    cited_domains,
    prompt_text_hash,
    raw_ref,
    payload
  )
  select
    value->>'run_id',
    value->>'brand_slug',
    value->>'prompt_id',
    value->>'engine',
    nullif(value->>'run_number', '')::int,
    nullif(value->>'category_code', ''),
    nullif(value->>'category', ''),
    nullif(value->>'subcategory', ''),
    nullif(value->>'target_competitor', ''),
    nullif(value->>'surfacing_outcome', ''),
    nullif(value->>'h2h_verdict', ''),
    nullif(value->>'our_brand_recommended', '')::boolean,
    nullif(value->>'our_brand_rank', '')::int,
    nullif(value->>'evasion', '')::boolean,
    nullif(value->>'off_topic', '')::boolean,
    nullif(value->>'insufficient_info', '')::boolean,
    nullif(value->'cited_domains', 'null'::jsonb),
    nullif(value->>'prompt_text_hash', ''),
    nullif(value->'raw_ref', 'null'::jsonb),
    coalesce(nullif(value->'payload', 'null'::jsonb), '{}'::jsonb)
  from jsonb_array_elements(p_prompt_results) as item(value);

  insert into public.run_metrics (
    run_id,
    brand_slug,
    scope,
    n_calls,
    brand_only_rate,
    positive_rate,
    comp_only_rate,
    neutral_rate,
    insufficient_info_rate,
    wilson_low,
    wilson_high,
    payload
  )
  select
    value->>'run_id',
    value->>'brand_slug',
    value->>'scope',
    nullif(value->>'n_calls', '')::int,
    nullif(value->>'brand_only_rate', '')::numeric,
    nullif(value->>'positive_rate', '')::numeric,
    nullif(value->>'comp_only_rate', '')::numeric,
    nullif(value->>'neutral_rate', '')::numeric,
    nullif(value->>'insufficient_info_rate', '')::numeric,
    nullif(value->>'wilson_low', '')::numeric,
    nullif(value->>'wilson_high', '')::numeric,
    coalesce(nullif(value->'payload', 'null'::jsonb), '{}'::jsonb)
  from jsonb_array_elements(p_run_metrics) as item(value);

  update public.audit_runs
     set status = 'published',
         published_at = v_published_at,
         failed_at = null,
         error_message = null
   where run_id = v_run_id;

  update public.brands
     set latest_published_run_id = v_run_id
   where slug = v_brand_slug;

  return jsonb_build_object(
    'run_id', v_run_id,
    'brand_slug', v_brand_slug,
    'status', 'published',
    'published_at', v_published_at,
    'report_files', jsonb_array_length(p_report_files),
    'prompt_results', jsonb_array_length(p_prompt_results),
    'run_metrics', jsonb_array_length(p_run_metrics)
  );
end;
$$;

comment on function public.publish_audit_run(jsonb, jsonb, jsonb, jsonb, jsonb) is
  'Service-role RPC that atomically replaces one run child set, marks it published, and advances the brand latest pointer.';

revoke all on function public.publish_audit_run(jsonb, jsonb, jsonb, jsonb, jsonb) from public;
revoke all on function public.publish_audit_run(jsonb, jsonb, jsonb, jsonb, jsonb) from anon;
revoke all on function public.publish_audit_run(jsonb, jsonb, jsonb, jsonb, jsonb) from authenticated;
grant execute on function public.publish_audit_run(jsonb, jsonb, jsonb, jsonb, jsonb) to service_role;

notify pgrst, 'reload schema';
