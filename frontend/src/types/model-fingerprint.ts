/**
 * 模型行为指纹检测（A2A v3.7.4 `/api/models/fingerprint/*`）类型。
 *
 * 独立成文件（不塞 types/index.ts）：与并行任务减少共享大文件冲突。
 * 形状对齐 Agent2API 固定提交 ba2afa31 的
 * desktop-tauri/src-tauri/server/src/server/core/fingerprint 与
 * server/api/model_fingerprint.rs；字段全部可选处按可选声明，不猜。
 */

export type FingerprintVerdict =
  | 'match'
  | 'mismatch'
  | 'drift'
  | 'blind'
  | 'not_model'
  | 'unscorable'
  | 'error';

export interface FingerprintBankModel {
  id: string;
  display_name?: string;
  family?: string;
  family_name?: string;
}

export interface FingerprintBankStatus {
  ready: boolean;
  built_at?: string | null;
  model_count: number;
  models?: FingerprintBankModel[];
  sha256?: string | null;
  source?: string | null;
  checked_at_ms?: number | null;
  error?: string | null;
}

export interface FingerprintStatusResponse {
  status: FingerprintBankStatus;
  sample_probe?: string;
}

export interface FingerprintRefreshResponse {
  updated: boolean;
  message?: string;
  status: FingerprintBankStatus;
  sample_probe?: string;
}

export interface FingerprintChallenge {
  id: string;
  expected_count: number;
  lang?: string;
  prompt: string;
}

export interface FingerprintProbeOutput {
  text: string;
  expected_count: number;
}

export interface FingerprintCandidate {
  model: string;
  display_name?: string;
  family?: string;
  family_name?: string;
  score?: number;
  probability?: number | null;
  relative_share?: number;
}

export interface FingerprintProbeDiagnostic {
  index: number;
  parsed_numbers: number;
  minimum_numbers: number;
  accepted: boolean;
  raw_out_of_range_count?: number;
  round_top_model?: string | null;
  round_top_name?: string | null;
}

export interface FingerprintEvidence {
  label: string;
  reason: string;
  method: string;
}

export interface FingerprintAnalysis {
  decision?: string;
  verdict: FingerprintVerdict | string;
  prediction?: string;
  prediction_name?: string;
  family_prediction?: string;
  family_prediction_name?: string;
  reference_model?: string | null;
  ranking_score?: number | null;
  probability?: number | null;
  probability_status?: string;
  can_supplement?: boolean;
  used_outputs?: number;
  total_outputs?: number;
  diagnostics?: FingerprintProbeDiagnostic[];
  results?: FingerprintCandidate[];
  evidence?: FingerprintEvidence;
  summary?: string;
  bank_built_at?: string;
  bank_model_count?: number;
}

export interface FingerprintChallengesResponse {
  challenges: FingerprintChallenge[];
}

export interface FingerprintAnalyzeResponse {
  analysis: FingerprintAnalysis;
  status?: FingerprintBankStatus;
}

/** 已固化到服务端的单条指纹标记（每个 (provider, model) 仅保留最近一次）。 */
export interface SavedFingerprintRecord {
  provider: string;
  model: string;
  verdict: FingerprintVerdict;
  top_model?: string;
  probability?: number | null;
  summary?: string;
  reference_model?: string | null;
  bank_built_at?: string;
  updated_at_ms?: number;
}

export interface FingerprintRecordsResponse {
  records: SavedFingerprintRecord[];
  bank_built_at?: string | null;
}

export interface FingerprintSaveRecordResponse {
  record?: SavedFingerprintRecord;
}

export interface FingerprintDeleteRecordResponse {
  deleted?: boolean;
}
