export type ScorekeeperRosterState = "active" | "disabled";
export type ScorekeeperInvitationState = "invited" | "expired";

export interface ScorekeeperAssignmentSummary {
  id: string;
  scopeKind: "tournament" | "match";
  tournamentId: string;
  tournamentName: string;
  matchId?: string;
  matchLabel?: string;
  expiresAt?: string;
  effective: boolean;
}

export interface ScorekeeperWriterImpact {
  tournamentId: string;
  tournamentName: string;
  matchId: string;
  matchLabel: string;
  expiresAt: string;
}

export interface ScorekeeperRosterEntry {
  id: string;
  loginName: string;
  displayName: string;
  state: ScorekeeperRosterState;
  createdAt: string;
  lastAuthenticatedAt?: string;
  activeSessionCount: number;
  assignments: readonly ScorekeeperAssignmentSummary[];
  writerImpact: readonly ScorekeeperWriterImpact[];
}

export interface ScorekeeperInvitationSummary {
  id: string;
  loginName: string;
  displayName: string;
  state: ScorekeeperInvitationState;
  createdAt: string;
  expiresAt: string;
}

export interface ScorekeeperMatchOption {
  id: string;
  label: string;
  status: string;
  liveScorecard?: { sessionId: string; version: number };
}

export interface ScorekeeperTournamentOption {
  id: string;
  name: string;
  lifecycle: string;
  matches: readonly ScorekeeperMatchOption[];
}

export interface ScorekeeperManagementSnapshot {
  scorekeepers: readonly ScorekeeperRosterEntry[];
  invitations: readonly ScorekeeperInvitationSummary[];
  tournaments: readonly ScorekeeperTournamentOption[];
}

export interface ScorekeeperDisableImpact {
  scorekeeper: ScorekeeperRosterEntry;
  confirmationDigest: string;
}

export interface ScorekeeperAssignmentFormInput {
  scopeKind: "tournament" | "match";
  tournamentId: string;
  matchId?: string;
  expiresAt?: string;
}
