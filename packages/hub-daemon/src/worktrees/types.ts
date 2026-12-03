import type { GitSnapshot, WorktreeSummary } from "@agentdeck/protocol";

export interface WorktreeRecord extends WorktreeSummary {
  commonDirectory: string;
  base: GitSnapshot | null;
}
