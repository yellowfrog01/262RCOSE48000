"""0024_clinic_auto.sql 이 계약된 테이블·열·상태값을 모두 갖췄는지 정적으로 확인한다."""
import re
import unittest
from pathlib import Path

SQL = Path(__file__).resolve().parents[1] / "dashboard" / "supabase" / "migrations" / "0024_clinic_auto.sql"

TABLES = [
    "password_reset_tokens", "inquiry_uploads", "inquiry_summaries", "content_confirmations",
    "site_fix_status", "support_log", "worker_heartbeat", "spend_ledger", "signup_attempts",
]
COLUMNS = [
    "prompts_locked_at", "held_reason", "last_site_audit_at", "last_content_batch_at",
    "inquiry_enabled", "content_hold_reason",
    "token_hash", "expires_at", "used_at", "consented_by", "consented_at", "row_count",
    "masked_rows", "processed_at", "source_rows", "content_hash", "confirmed_at",
    "issue_key", "minutes", "last_seen_at", "cost_usd", "ip_hash",
    "content_kind", "rationale", "image_prompts", "published_url", "batch_month",
    "batch_slate_id", "visible_at", "qa_passed_version",
    "claimed_at", "claimed_by", "attempts", "retry_at", "last_failure_at",
]
STRINGS = [
    "'gate'", "'held'", "'start_research'", "'send_password_reset'", "'process_inquiries'",
    "'release_hold'", "'generate_content'", "'gap'", "'strength'",
    "openai,gemini,searchapi",
]


class ClinicSchemaTest(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SQL.exists(), f"missing {SQL}")
        self.sql = SQL.read_text(encoding="utf-8")

    def test_prompts_keep_value_axis(self):
        self.assertRegex(self.sql, r"alter table public\.prompts\s+add column if not exists value_axis text")

    def test_prompts_are_guarded_once_locked(self):
        self.assertRegex(self.sql, r"create trigger prompts_locked_guard\s+before insert or update or delete on public\.prompts")
        self.assertIn("prompts_locked_at is not null", self.sql)
        self.assertIn("app.prompts_unlock", self.sql)

    def test_migration_has_required_objects(self):
        for t in TABLES:
            self.assertRegex(self.sql, rf"create table if not exists {t}\b", t)
        for c in COLUMNS:
            self.assertIn(c, self.sql, c)
        for s in STRINGS:
            self.assertIn(s, self.sql, s)

    def test_defaults_and_constraints(self):
        sql = self.sql
        for frag in ["audit_interval_days set default 15", "max_calls set default 180",
                     "max_cost_usd set default 8", "inquiry_enabled boolean not null default false"]:
            self.assertIn(frag, sql, frag)
        self.assertIn("drop constraint if exists brand_onboarding_status_check", sql)
        self.assertIn("drop constraint if exists ops_requests_kind_check", sql)
        # 기존 값 보존
        for old in ["'created'", "'live'", "'run_audit'", "'set_limits'"]:
            self.assertIn(old, sql, old)

    def test_masked_rows_nullable_and_no_raw_storage(self):
        m = re.search(r"masked_rows\s+jsonb([^,\n]*)", self.sql)
        self.assertIsNotNone(m)
        self.assertNotIn("not null", m.group(1))
        self.assertNotRegex(self.sql, r"raw_rows|raw_text|raw_content")

    def test_rls_on_every_new_table(self):
        for t in TABLES:
            self.assertIn(f"alter table public.{t} enable row level security", self.sql, t)
            self.assertIn(f"revoke all on table public.{t} from anon, authenticated", self.sql, t)
            self.assertIn(f"grant all on table public.{t} to service_role", self.sql, t)

    def test_ops_requests_has_claim_columns(self):
        block = re.search(r"alter table public\.ops_requests\s+add column[^;]*;", self.sql)
        self.assertIsNotNone(block)
        for frag in ["claimed_at timestamptz", "claimed_by text", "attempts integer not null default 0",
                     "retry_at timestamptz"]:
            self.assertIn(frag, block.group(0), frag)

    def test_signup_attempts_index(self):
        self.assertRegex(self.sql, r"on signup_attempts \(ip_hash, created_at\)")


if __name__ == "__main__":
    unittest.main()
