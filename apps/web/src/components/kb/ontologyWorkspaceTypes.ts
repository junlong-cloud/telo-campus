export interface OntologyMajorMeta {
  major_code: string;
  major_name: string;
  scope: string;
  status: string;
  basis: string;
  flagship_course: string;
  quick_queries?: string[];
  ready?: boolean;
}

export interface OntologySemanticItem {
  term_id: string;
  scope?: string;
  category: string;
  term_name: string;
  standard_definition: string;
  formula_or_rule?: string;
  synonyms?: string[];
  related_concept: string;
  authority_source?: string;
  review_status: string;
  reviewer_note?: string;
  weknora_knowledge_id?: string;
}

export interface SemanticTreeNode {
  id: string;
  level: number;
  label: string;
  subtitle?: string;
  tag?: string;
  color?: string;
  bg?: string;
  text?: string;
  term_id?: string;
  category?: string;
  review_status?: string;
  action?: {
    type: string;
    id?: string;
    title?: string;
    concept?: string;
    slug?: string;
  };
  children?: SemanticTreeNode[];
}

export interface TriColorNode {
  id: string;
  kind: 'concept' | 'property' | 'instance';
  label: string;
  x: number;
  y: number;
  r: number;
  desc: string;
  concept_key?: string;
  drill_7elem?: boolean;
  sem_id?: string;
  wiki_slug?: string;
  weknora_id?: string;
}

export interface TriColorEdge {
  source: string;
  target: string;
  label: string;
}

export interface ConceptActionDetail {
  id: string;
  label: string;
  desc: string;
  kind: 'validate' | 'simulate' | 'export' | 'nav_docs' | 'nav_wiki' | 'drill_instances';
  sim_index?: number;
  query?: string;
  slug?: string;
  concept?: string;
}

export interface ConceptSkeletonNode {
  key: string;
  domain: '国家标准域' | '校级治理域' | '专业本体域';
  x: number;
  y: number;
  summary: string;
  authority: string;
  instance_count: number;
  actions_detail?: ConceptActionDetail[];
  related_semantics?: Array<{ term_id: string; term_name: string; review_status: string }>;
}

export interface BenchmarkPlanItem {
  plan_id: string;
  school_name: string;
  province: string;
  tier: string;
  program_name: string;
  grade_year: string;
  former_name?: string;
  source_completeness?: string;
  total_credits: string;
  total_hours: string;
  practice_ratio: string;
  public_ratio?: string;
  elective_ratio: string;
  takeaway_for_shanke: string;
  highlights?: string;
  core_courses: string[];
  extension_tracks?: string[];
  post_groups?: string[];
  osta_codes?: string[];
  certificates?: string[];
  internship_and_thesis?: string;
  source_url?: string;
  pdf_direct_url?: string;
  local_raw_file?: string;
}

export interface BenchmarkMatrixData {
  collected_count: number;
  isolation_boundary: string;
  school_baseline: {
    school_name: string;
    program_name: string;
    total_credits: string;
    total_hours: string;
    practice_ratio: string;
    elective_ratio: string;
    course_count: number;
    core_courses?: string[];
  };
  plans: BenchmarkPlanItem[];
}

export interface ConceptInstancesPayload {
  concept?: string;
  count: number;
  note?: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  has_two_layer_drill?: boolean;
  has_7elem_table?: boolean;
  has_benchmark_matrix?: boolean;
  benchmark_matrix?: BenchmarkMatrixData;
}

export interface SevenElemRow {
  proj_name: string;
  task_name: string;
  workflow_steps: string[];
  core_capability: string;
  skills: string[];
  knowledges: string[];
  literacies: string[];
}

export interface ValidationReportData {
  passed_count: number;
  total_count: number;
  checks: Array<{ name: string; detail: string; passed: boolean }>;
}

export interface GuardrailItem {
  reason: string;
  blocked: boolean;
}

export interface SimulationScenario {
  title: string;
  trigger: string;
  impact_by_lock: {
    AUTO: string[];
    ALERT: string[];
    LOCKED: string[];
  };
}

export interface RichWikiPageItem {
  slug: string;
  title: string;
  summary?: string;
  content?: string;
  markdown?: string;
  body_md?: string;
  domain?: string;
  updated_at?: string;
  linked_concepts?: string[];
}

export interface OntologyWorkspaceSnapshot {
  scope: string;
  mode?: string;
  weknora_kb_name?: string;
  majors: OntologyMajorMeta[];
  active_major: OntologyMajorMeta;
  documents: Array<{
    id: string;
    title?: string;
    file_name?: string;
    parse_status?: string;
    description?: string;
    file_type?: string;
  }>;
  wiki_pages: RichWikiPageItem[];
  semantics: OntologySemanticItem[];
  semantic_tree: {
    scope: string;
    max_depth: number;
    stats: { l2_domains?: number; l3_terms?: number; l4_atoms?: number; l5_anchors?: number };
    tree: SemanticTreeNode;
  };
  concept_skeleton: {
    nodes: ConceptSkeletonNode[];
    edges: Array<{ source: string; target: string; label: string }>;
  };
  tri_color_graph: {
    scope: string;
    counts?: Record<string, number>;
    nodes: TriColorNode[];
    edges: TriColorEdge[];
  };
  benchmark_plans?: BenchmarkMatrixData;
  instances_by_concept: Record<string, ConceptInstancesPayload>;
  two_layer_graph?: {
    layer2_course_7elem?: { rows: SevenElemRow[] };
  };
  validation?: ValidationReportData;
  guardrails?: GuardrailItem[];
  simulations?: SimulationScenario[];
  export_previews?: Record<string, string>;
}

export interface OntologyWorkspaceResponse {
  ok: true;
  snapshot: OntologyWorkspaceSnapshot;
  gatewayMode: 'external-docker' | 'bundled-5majors';
  gatewayUrl: string;
  canEditSemantics: boolean;
  allowedMajors: OntologyMajorMeta[];
}
