-- ============================================================================
-- Telo-Campus v0.19 Production Schema (MySQL 8.0+ / Dameng Compatible)
-- Engine: InnoDB | Charset: utf8mb4_unicode_ci
-- Idempotent: every statement is CREATE TABLE IF NOT EXISTS (safe to re-run via
-- mysql-adapter.ts ensureSchema() with 0 non-benign warnings; schema changes on
-- pre-existing production tables should be applied via explicit ALTER migrations).
-- Integer columns avoid display width (MySQL 8.0.17+ deprecation warning 1681).
-- ============================================================================

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS tenants (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(191) NOT NULL,
  sso_enabled TINYINT NOT NULL DEFAULT 0,
  sso_config_json MEDIUMTEXT NULL,
  created_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  username VARCHAR(128) NOT NULL,
  display_name VARCHAR(128) NOT NULL,
  password_hash TEXT NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'teacher',
  auth_source VARCHAR(32) NOT NULL DEFAULT 'local',
  disabled TINYINT NOT NULL DEFAULT 0,
  allowed_expert_ids_json MEDIUMTEXT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  external_user_id VARCHAR(128) NULL,
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_users_tenant_username (tenant_id, username),
  KEY idx_users_dept_major (tenant_id, dept_id, major_id),
  KEY idx_users_external (tenant_id, external_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_sessions (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  token_hash VARCHAR(128) NOT NULL,
  expires_at VARCHAR(40) NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_auth_sessions_token (token_hash),
  KEY idx_auth_sessions_user (tenant_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_settings (
  user_id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  settings_json MEDIUMTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS model_providers (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  base_url VARCHAR(512) NOT NULL,
  api_key_enc TEXT NOT NULL,
  models_json MEDIUMTEXT NOT NULL,
  model_meta_json MEDIUMTEXT NULL,
  is_default TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT '待配置',
  auth_type VARCHAR(32) NOT NULL DEFAULT 'api-key',
  category VARCHAR(32) NOT NULL DEFAULT 'llm',
  preset_id VARCHAR(64) NOT NULL DEFAULT '',
  subscription_account VARCHAR(128) NOT NULL DEFAULT '',
  created_at VARCHAR(40) NOT NULL,
  KEY idx_model_providers_owner (tenant_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Higher-Ed Organization Hierarchy (School -> Department -> Major -> Members)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS org_departments (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_org_dept_code (tenant_id, code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS org_majors (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  dept_id VARCHAR(64) NOT NULL,
  code VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  degree_level VARCHAR(64) NOT NULL DEFAULT '职业本科',
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_org_major_code (tenant_id, code),
  KEY idx_org_majors_dept (tenant_id, dept_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS org_group_members (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  org_role VARCHAR(32) NOT NULL DEFAULT 'teacher',
  created_at VARCHAR(40) NOT NULL,
  KEY idx_org_members_user (tenant_id, user_id),
  KEY idx_org_members_dept_major (tenant_id, dept_id, major_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Projects, Shared Spaces & Handoffs (3-Tier Visibility)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS project_groups (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  collapsed TINYINT NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS projects (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  group_id VARCHAR(64) NULL,
  name VARCHAR(191) NOT NULL,
  description TEXT NOT NULL,
  is_bot_workspace TINYINT NOT NULL DEFAULT 0,
  owner_bot_id VARCHAR(64) NULL,
  local_path VARCHAR(512) NULL,
  pinned TINYINT NOT NULL DEFAULT 0,
  visibility VARCHAR(32) NOT NULL DEFAULT 'private',
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  KEY idx_projects_owner (tenant_id, user_id),
  KEY idx_projects_scope (tenant_id, visibility, dept_id, major_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_files (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  storage_rel_path VARCHAR(512) NOT NULL,
  mime_type VARCHAR(128) NOT NULL DEFAULT 'text/plain',
  ext VARCHAR(32) NOT NULL DEFAULT 'TXT',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  source_type VARCHAR(32) NOT NULL DEFAULT 'upload',
  source_id VARCHAR(64) NULL,
  source_title VARCHAR(255) NOT NULL DEFAULT '',
  updater_name VARCHAR(128) NOT NULL DEFAULT '',
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_project_files_name (project_id, name),
  KEY idx_project_files_project (tenant_id, project_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_handoffs (
  project_id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  visibility VARCHAR(32) NOT NULL DEFAULT 'private',
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  content LONGTEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_attachments (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  ext VARCHAR(32) NOT NULL DEFAULT 'FILE',
  mime_type VARCHAR(128) NOT NULL DEFAULT 'application/octet-stream',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  storage_rel_path VARCHAR(512) NOT NULL,
  extracted_text LONGTEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  KEY idx_chat_attachments_owner (tenant_id, user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Sessions, Messages, Channels, Bots & Personal Memories (Strictly Private)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_sessions (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NULL,
  title VARCHAR(255) NOT NULL,
  mode VARCHAR(32) NOT NULL DEFAULT 'agent',
  permission VARCHAR(32) NOT NULL DEFAULT 'ask',
  model VARCHAR(128) NOT NULL DEFAULT 'deepseek-flash',
  thinking_level VARCHAR(32) NOT NULL DEFAULT 'default',
  selected_kb_ids_json TEXT NOT NULL,
  selected_expert_id VARCHAR(64) NULL,
  pinned TINYINT NOT NULL DEFAULT 0,
  archived TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_chat_sessions_user (tenant_id, user_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_messages (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  role VARCHAR(32) NOT NULL,
  content LONGTEXT NOT NULL,
  thinking LONGTEXT NOT NULL,
  model VARCHAR(128) NOT NULL DEFAULT '',
  token_stats_json TEXT NOT NULL,
  tool_events_json MEDIUMTEXT NOT NULL,
  wiki_notices_json TEXT NULL,
  attachments_json MEDIUMTEXT NULL,
  delegate_traces_json MEDIUMTEXT NULL,
  created_at VARCHAR(40) NOT NULL,
  KEY idx_chat_messages_session (session_id, user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bots (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  slug VARCHAR(128) NOT NULL,
  name VARCHAR(128) NOT NULL,
  short_title VARCHAR(255) NOT NULL DEFAULT '',
  avatar_style VARCHAR(64) NOT NULL DEFAULT 'bot-blue',
  avatar_text VARCHAR(16) NOT NULL DEFAULT 'T',
  avatar_config_json TEXT NULL,
  role_type VARCHAR(32) NOT NULL DEFAULT 'specialist',
  duty TEXT NOT NULL,
  background_notes TEXT NOT NULL,
  workflow_hint TEXT NOT NULL,
  model VARCHAR(128) NOT NULL DEFAULT '',
  thinking_level VARCHAR(32) NOT NULL DEFAULT 'default',
  credit_source VARCHAR(32) NOT NULL DEFAULT 'auto',
  visibility VARCHAR(32) NOT NULL DEFAULT 'all',
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  default_project_id VARCHAR(64) NULL,
  allowed_delegate_ids_json TEXT NOT NULL,
  skill_ids_json TEXT NOT NULL,
  tool_mode VARCHAR(32) NOT NULL DEFAULT 'all',
  tool_ids_json TEXT NOT NULL,
  kb_ids_json TEXT NOT NULL,
  validator_name VARCHAR(64) NULL,
  role_asset_slug VARCHAR(128) NULL,
  max_turns INT NOT NULL DEFAULT 12,
  enabled TINYINT NOT NULL DEFAULT 1,
  installed TINYINT NOT NULL DEFAULT 0,
  is_builtin TINYINT NOT NULL DEFAULT 0,
  deprecated TINYINT NOT NULL DEFAULT 0,
  required_premises TEXT NULL,
  done_means TEXT NULL,
  prompt_version INT NOT NULL DEFAULT 0,
  capability_policy_json TEXT NULL,
  mcp_policy_json TEXT NULL,
  created_by VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_bots_tenant_slug (tenant_id, slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_channels (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT 'dm',
  name VARCHAR(191) NOT NULL,
  description TEXT NOT NULL,
  avatar_style VARCHAR(64) NOT NULL DEFAULT 'bot-blue',
  avatar_text VARCHAR(16) NOT NULL DEFAULT 'T',
  member_bot_ids_json TEXT NOT NULL,
  project_id VARCHAR(64) NULL,
  kb_ids_json TEXT NOT NULL,
  group_summary TEXT NOT NULL,
  last_message_preview VARCHAR(255) NOT NULL DEFAULT '',
  last_message_at VARCHAR(40) NOT NULL,
  pinned TINYINT NOT NULL DEFAULT 0,
  pinned_at VARCHAR(40) NULL,
  unread_count INT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_chat_channels_user (tenant_id, user_id, last_message_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS channel_messages (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  channel_id VARCHAR(64) NOT NULL,
  parent_message_id VARCHAR(64) NULL,
  sender_type VARCHAR(32) NOT NULL DEFAULT 'user',
  sender_name VARCHAR(128) NOT NULL DEFAULT '',
  sender_bot_id VARCHAR(64) NULL,
  sender_avatar_style VARCHAR(64) NOT NULL DEFAULT 'bot-blue',
  sender_avatar_text VARCHAR(16) NOT NULL DEFAULT 'T',
  content LONGTEXT NOT NULL,
  thinking LONGTEXT NOT NULL,
  model VARCHAR(128) NOT NULL DEFAULT '',
  duration_ms INT NOT NULL DEFAULT 0,
  tool_events_json MEDIUMTEXT NOT NULL,
  delegate_traces_json MEDIUMTEXT NOT NULL,
  attachments_json MEDIUMTEXT NOT NULL,
  token_stats_json TEXT NOT NULL,
  wiki_notices_json TEXT NULL,
  reply_to_json TEXT NULL,
  run_id VARCHAR(64) NULL,
  task_session_id VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  KEY idx_channel_messages_chan (channel_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_memories (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  content TEXT NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT 'explicit',
  source_session_id VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_user_memories_owner (tenant_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bot_notes (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  bot_id VARCHAR(64) NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT 'rule',
  content TEXT NOT NULL,
  source_quote TEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_bot_notes_lookup (tenant_id, user_id, bot_id, kind, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Knowledge Bases, Skills, MCP Connectors & Runs
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS user_skills (
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  skill_id VARCHAR(128) NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (tenant_id, user_id, skill_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS knowledge_bases (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  name VARCHAR(191) NOT NULL,
  description TEXT NOT NULL,
  scope VARCHAR(32) NOT NULL DEFAULT 'personal',
  visibility VARCHAR(32) NOT NULL DEFAULT 'private',
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  has_ontology TINYINT NOT NULL DEFAULT 0,
  readonly_builtin TINYINT NOT NULL DEFAULT 0,
  major_code VARCHAR(32) NOT NULL DEFAULT '',
  external_kb_id VARCHAR(128) NULL,
  engine VARCHAR(32) NOT NULL DEFAULT 'local',
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_files (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  file_type VARCHAR(64) NOT NULL,
  ext VARCHAR(32) NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  uploader_name VARCHAR(128) NOT NULL DEFAULT '',
  folder_path VARCHAR(255) NOT NULL DEFAULT '/',
  tags_json TEXT NULL,
  storage_rel_path VARCHAR(512) NOT NULL,
  external_doc_id VARCHAR(128) NULL,
  chunk_count INT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'ready',
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_kb_files_kb (tenant_id, kb_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_chunks (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  file_id VARCHAR(64) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  chunk_index INT NOT NULL DEFAULT 1,
  content LONGTEXT NOT NULL,
  KEY idx_kb_chunks_lookup (tenant_id, kb_id, file_id, chunk_index)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS mcp_connectors (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  preset_id VARCHAR(64) NOT NULL DEFAULT '',
  name VARCHAR(128) NOT NULL,
  description TEXT NOT NULL,
  category VARCHAR(64) NOT NULL DEFAULT '通用工具',
  transport VARCHAR(16) NOT NULL DEFAULT 'http',
  endpoint_url VARCHAR(512) NOT NULL,
  auth_type VARCHAR(32) NOT NULL DEFAULT 'none',
  auth_header_name VARCHAR(128) NOT NULL DEFAULT 'Authorization',
  secret_enc TEXT NOT NULL,
  custom_headers_enc TEXT NOT NULL,
  visibility VARCHAR(32) NOT NULL DEFAULT 'private',
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  status VARCHAR(32) NOT NULL DEFAULT 'idle',
  tools_json MEDIUMTEXT NOT NULL,
  last_error TEXT NOT NULL,
  last_tested_at VARCHAR(40) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_mcp_connectors_scope (tenant_id, visibility, dept_id, major_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS agent_runs (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  bot_id VARCHAR(64) NULL,
  bot_name VARCHAR(128) NOT NULL DEFAULT 'Telo Bot',
  avatar_style VARCHAR(64) NOT NULL DEFAULT 'bot-blue',
  source_type VARCHAR(32) NOT NULL DEFAULT 'session',
  source_id VARCHAR(64) NOT NULL DEFAULT '',
  source_title VARCHAR(255) NOT NULL DEFAULT '',
  task_preview TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'running',
  model VARCHAR(128) NOT NULL DEFAULT '',
  steps_count INT NOT NULL DEFAULT 0,
  prompt_tokens INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  duration_ms INT NOT NULL DEFAULT 0,
  validator_report TEXT NOT NULL,
  harness_events_json TEXT NOT NULL,
  result_summary TEXT NULL,
  channel_id VARCHAR(64) NULL,
  task_session_id VARCHAR(64) NULL,
  hidden_in_notes TINYINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  cache_write_tokens BIGINT NOT NULL DEFAULT 0,
  error_message TEXT NOT NULL,
  started_at VARCHAR(40) NOT NULL,
  finished_at VARCHAR(40) NULL,
  KEY idx_agent_runs_user (tenant_id, user_id, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tenant_governance (
  tenant_id VARCHAR(64) PRIMARY KEY,
  config_json MEDIUMTEXT NOT NULL,
  sso_secret_enc TEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_access_grants (
  kb_id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  access_mode VARCHAR(32) NOT NULL DEFAULT 'all',
  allowed_user_ids_json TEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tool_approvals (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  tool_name VARCHAR(128) NOT NULL,
  summary TEXT NOT NULL,
  args_preview TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  created_at VARCHAR(40) NOT NULL,
  resolved_at VARCHAR(40) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS clarity_requests (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  source_type VARCHAR(32) NOT NULL DEFAULT 'messages',
  source_id VARCHAR(64) NOT NULL,
  title VARCHAR(255) NOT NULL,
  subtitle TEXT NOT NULL,
  questions_json MEDIUMTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  answers_json MEDIUMTEXT NOT NULL,
  custom_notes_json MEDIUMTEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  resolved_at VARCHAR(40) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Telo-Campus Core Tables: Open Task Queue, Quota Pool, Asset Distribution, Audit
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS campus_tasks (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  project_id VARCHAR(64) NULL,
  bot_slug VARCHAR(128) NOT NULL DEFAULT 'telo-bot',
  skill_slug VARCHAR(128) NOT NULL DEFAULT '',
  title VARCHAR(255) NOT NULL,
  prompt LONGTEXT NOT NULL,
  input_context_json MEDIUMTEXT NOT NULL,
  model_tier VARCHAR(32) NOT NULL DEFAULT 'default',
  model_used VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'queued',
  current_phase VARCHAR(255) NOT NULL DEFAULT '排队等待执行',
  step_count INT NOT NULL DEFAULT 0,
  elapsed_ms BIGINT NOT NULL DEFAULT 0,
  prompt_tokens INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  artifacts_json MEDIUMTEXT NOT NULL,
  pending_clarification_json MEDIUMTEXT NULL,
  pending_approval_json MEDIUMTEXT NULL,
  result_summary TEXT NOT NULL,
  result_content LONGTEXT NOT NULL,
  error_message TEXT NOT NULL,
  callback_url VARCHAR(512) NOT NULL DEFAULT '',
  session_id VARCHAR(64) NULL,
  run_id VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  finished_at VARCHAR(40) NULL,
  KEY idx_campus_tasks_scope (tenant_id, dept_id, major_id, created_at),
  KEY idx_campus_tasks_user_status (tenant_id, user_id, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS campus_task_logs (
  id VARCHAR(64) PRIMARY KEY,
  task_id VARCHAR(64) NOT NULL,
  seq INT NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  message TEXT NOT NULL,
  payload_json MEDIUMTEXT NULL,
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_campus_task_logs_seq (task_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS token_quota_policies (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  scope_type VARCHAR(32) NOT NULL,
  scope_id VARCHAR(64) NOT NULL,
  period VARCHAR(32) NOT NULL DEFAULT 'monthly',
  token_limit BIGINT NOT NULL DEFAULT 0,
  warn_ratio DOUBLE NOT NULL DEFAULT 0.8,
  enabled TINYINT NOT NULL DEFAULT 1,
  updated_by VARCHAR(64) NOT NULL DEFAULT '',
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_token_quota_scope (tenant_id, scope_type, scope_id, period)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS token_usage_ledger (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  task_id VARCHAR(64) NULL,
  run_id VARCHAR(64) NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'api_task',
  model VARCHAR(128) NOT NULL DEFAULT '',
  prompt_tokens INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  total_tokens INT NOT NULL DEFAULT 0,
  estimated_cost_cny DOUBLE NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  KEY idx_token_ledger_tenant_time (tenant_id, created_at),
  KEY idx_token_ledger_dept_time (tenant_id, dept_id, created_at),
  KEY idx_token_ledger_major_time (tenant_id, major_id, created_at),
  KEY idx_token_ledger_user_time (tenant_id, user_id, created_at),
  KEY idx_token_ledger_task (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- In-flight quota holds for multi-instance deployments: a task/session reserves an
-- estimated amount under a policy row lock (SELECT ... FOR UPDATE) and settles it
-- atomically together with the ledger insert, so concurrent requests cannot all
-- pass the "quota not yet exhausted" check before any of them has been booked.
CREATE TABLE IF NOT EXISTS token_quota_reservations (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  task_id VARCHAR(64) NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'api_task',
  reserved_tokens BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at VARCHAR(40) NOT NULL,
  expires_at VARCHAR(40) NOT NULL,
  settled_at VARCHAR(40) NULL,
  KEY idx_quota_resv_active (tenant_id, status, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS campus_resource_grants (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  resource_type VARCHAR(32) NOT NULL,
  resource_id VARCHAR(128) NOT NULL,
  resource_name VARCHAR(191) NOT NULL,
  scope_type VARCHAR(32) NOT NULL,
  scope_id VARCHAR(64) NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  config_json MEDIUMTEXT NULL,
  updated_by VARCHAR(64) NOT NULL DEFAULT '',
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_resource_grant (tenant_id, resource_type, resource_id, scope_type, scope_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_audit_logs (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  actor_name VARCHAR(128) NOT NULL DEFAULT '',
  action VARCHAR(64) NOT NULL,
  target_type VARCHAR(64) NOT NULL DEFAULT '',
  target_id VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'ok',
  summary TEXT NOT NULL,
  meta_json MEDIUMTEXT NULL,
  created_at VARCHAR(40) NOT NULL,
  KEY idx_ai_audit_tenant_time (tenant_id, created_at),
  KEY idx_ai_audit_dept_time (tenant_id, dept_id, created_at),
  KEY idx_ai_audit_user_time (tenant_id, user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS delegation_steps (
  step_id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  scope_type VARCHAR(16) NOT NULL DEFAULT 'channel',
  scope_id VARCHAR(64) NOT NULL,
  parent_run_id VARCHAR(64) NOT NULL DEFAULT '',
  message_id VARCHAR(64) NULL,
  target_bot VARCHAR(128) NOT NULL,
  target_bot_id VARCHAR(64) NOT NULL DEFAULT '',
  target_bot_name VARCHAR(128) NOT NULL DEFAULT '',
  avatar_style VARCHAR(64) NOT NULL DEFAULT 'bot-blue',
  task_title VARCHAR(255) NOT NULL DEFAULT '',
  task_prompt LONGTEXT NOT NULL,
  done_means TEXT NOT NULL,
  project_id VARCHAR(64) NULL,
  target_channel_id VARCHAR(64) NULL,
  target_channel_name VARCHAR(128) NULL,
  model_tier VARCHAR(16) NOT NULL DEFAULT 'default',
  compact_return TINYINT NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL DEFAULT 'running',
  error TEXT NOT NULL,
  compact_summary TEXT NOT NULL,
  attachments_json MEDIUMTEXT NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0,
  retryable TINYINT NOT NULL DEFAULT 0,
  retry_count INT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  finished_at VARCHAR(40) NULL,
  KEY idx_delegation_steps_scope (tenant_id, user_id, scope_type, scope_id, created_at),
  KEY idx_delegation_steps_parent_run (parent_run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sso_consumed_tokens (
  replay_key VARCHAR(128) PRIMARY KEY,
  exp_sec BIGINT NOT NULL,
  KEY idx_sso_consumed_tokens_exp (exp_sec)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_folders (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  path VARCHAR(255) NOT NULL,
  name VARCHAR(128) NOT NULL,
  parent_path VARCHAR(255) NOT NULL DEFAULT '/',
  created_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_kb_folder_path (tenant_id, kb_id, path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS kb_wiki_pages (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  slug VARCHAR(128) NOT NULL,
  title VARCHAR(255) NOT NULL,
  page_type VARCHAR(32) NOT NULL DEFAULT 'concept',
  folder VARCHAR(128) NOT NULL DEFAULT '概览',
  content LONGTEXT NOT NULL,
  source_file_ids_json TEXT NOT NULL,
  linked_slugs_json TEXT NOT NULL,
  updated_by VARCHAR(128) NOT NULL DEFAULT '',
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_kb_wiki_slug (tenant_id, kb_id, slug),
  KEY idx_kb_wiki_kb (tenant_id, kb_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ontology_entities (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  entity_key VARCHAR(128) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  aliases_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  properties_json MEDIUMTEXT NOT NULL,
  verification_status VARCHAR(32) NOT NULL DEFAULT 'confirmed',
  source_doc_ids_json TEXT NOT NULL,
  weknora_doc_id VARCHAR(128) NULL,
  confidence DOUBLE NOT NULL DEFAULT 1.0,
  version INT NOT NULL DEFAULT 1,
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_ont_entity_key (tenant_id, kb_id, entity_key),
  KEY idx_ont_entity_type (tenant_id, kb_id, entity_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ontology_relations (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  from_entity_key VARCHAR(128) NOT NULL,
  rel_type VARCHAR(64) NOT NULL,
  to_entity_key VARCHAR(128) NOT NULL,
  label VARCHAR(128) NOT NULL DEFAULT '',
  verification_status VARCHAR(32) NOT NULL DEFAULT 'confirmed',
  evidence_doc_id VARCHAR(128) NULL,
  properties_json TEXT NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_ont_rel (tenant_id, kb_id, from_entity_key, rel_type, to_entity_key),
  KEY idx_ont_rel_from (tenant_id, kb_id, from_entity_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ontology_proposals (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kb_id VARCHAR(64) NOT NULL,
  source_track VARCHAR(32) NOT NULL DEFAULT 'document',
  action_type VARCHAR(32) NOT NULL DEFAULT 'update_entity',
  target_entity_key VARCHAR(128) NOT NULL,
  target_name VARCHAR(255) NOT NULL,
  reason TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  before_json MEDIUMTEXT NULL,
  after_json MEDIUMTEXT NULL,
  evidence_doc_id VARCHAR(128) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  submitted_by VARCHAR(128) NOT NULL DEFAULT '',
  reviewed_by VARCHAR(128) NULL,
  review_note TEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  reviewed_at VARCHAR(40) NULL,
  KEY idx_ont_prop_status (tenant_id, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS campus_feedback (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  user_name VARCHAR(128) NOT NULL DEFAULT '',
  dept_id VARCHAR(64) NULL,
  category VARCHAR(32) NOT NULL DEFAULT 'suggestion',
  title VARCHAR(255) NOT NULL,
  content LONGTEXT NOT NULL,
  page_context VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'open',
  admin_reply TEXT NOT NULL,
  replied_by VARCHAR(128) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_campus_feedback_tenant (tenant_id, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS campus_review_requests (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  kind VARCHAR(32) NOT NULL DEFAULT 'shared_resource',
  target_id VARCHAR(128) NOT NULL,
  target_name VARCHAR(255) NOT NULL,
  dept_id VARCHAR(64) NULL,
  major_id VARCHAR(64) NULL,
  summary TEXT NOT NULL,
  payload_json MEDIUMTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  submitted_by VARCHAR(128) NOT NULL DEFAULT '',
  reviewed_by VARCHAR(128) NULL,
  review_note TEXT NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  reviewed_at VARCHAR(40) NULL,
  KEY idx_campus_reviews_status (tenant_id, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
