export type WorktreeStatus = "planned" | "preparing" | "ready" | "error" | "removed";
export interface WorktreeSummary {
  id: string;
  sessionId: string;
  instanceId: string;
  status: WorktreeStatus;
  sourceCwd: string;
  sourceRoot: string;
  path: string;
  cwd: string;
  lastReviewId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface GitSnapshot {
  tree: string;
  commit: string;
  head: string | null;
  indexHash: string;
}
export interface Conflict {
  path: string;
  resolved: boolean;
  types: string[];
  stages: Array<{ mode: string; oid: string; stage: number }>;
}
export type ReviewStatus = "conflicts" | "ready" | "applying" | "applied" | "interrupted" | "superseded";
export interface WorktreeReview {
  id: string;
  worktreeId: string;
  revision: number;
  status: ReviewStatus;
  baseTree: string;
  source: GitSnapshot;
  agent: GitSnapshot;
  mergedTree: string;
  conflicts: Conflict[];
  messages: string[];
  createdAt: string;
  appliedAt: string | null;
}
export interface ReviewFile {
  path: string;
  status: string;
  conflict: boolean;
  resolved: boolean;
}
export interface ReviewView extends WorktreeReview {
  worktree: WorktreeSummary;
  files: ReviewFile[];
  diff: string;
  diffTruncated: boolean;
}
export interface WorktreeChanges {
  worktree: WorktreeSummary;
  files: ReviewFile[];
  diff: string;
  diffTruncated: boolean;
  capturedAt: string;
}
export type ReviewSide = "base" | "source" | "agent" | "result";
export interface ReviewContent {
  path: string;
  mode: string | null;
  text: string;
  size: number;
  binary: boolean;
  editable: boolean;
  redacted: boolean;
  truncated: boolean;
  absent: boolean;
}
export interface ConflictResolution {
  reviewId: string;
  revision: number;
  path: string;
  choice: "source" | "agent" | "delete" | "text" | "result";
  text?: string;
}
