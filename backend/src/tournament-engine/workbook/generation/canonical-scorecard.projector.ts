import { isStableUuid } from "../../domain";
import type { MatchRevisionEventInput } from "../../persistence/contracts";
import type {
  CanonicalWorkbookMatchParticipantRoster,
  CanonicalWorkbookPhaseTransition,
  CanonicalWorkbookRowProvenance,
  CanonicalWorkbookScorecardSource,
  CanonicalWorkbookSourceRow
} from "./types";

export interface ProjectCanonicalScorecardInput {
  readonly status: CanonicalWorkbookScorecardSource["status"];
  readonly participants: readonly [
    CanonicalWorkbookMatchParticipantRoster,
    CanonicalWorkbookMatchParticipantRoster
  ];
  readonly events: readonly MatchRevisionEventInput[];
}

interface MutableProjectedRow {
  readonly sideNumber: 1 | 2;
  readonly worksheetRow: number;
  readonly playerId: CanonicalWorkbookSourceRow["playerId"];
  readonly rosterMembershipId: CanonicalWorkbookSourceRow["rosterMembershipId"];
  readonly rosterSlot: number;
  readonly markers: {
    miss: boolean;
    make: boolean;
    splashOut: boolean;
    guy: boolean;
    tri: boolean;
    di: boolean;
    vom: boolean;
  };
  provenance: CanonicalWorkbookRowProvenance;
}

interface ProjectedParticipant {
  readonly sideNumber: 1 | 2;
  readonly playerId: CanonicalWorkbookSourceRow["playerId"];
  readonly rosterMembershipId: CanonicalWorkbookSourceRow["rosterMembershipId"];
  readonly rosterSlot: number;
}

/**
 * Projects immutable canonical occurrences onto the editable scorecard grid.
 * Worksheet rows are presentation only: canonical occurrence identity and
 * phase/turn data remain attached as hidden provenance.
 */
export function projectCanonicalEventsToScorecard(
  input: ProjectCanonicalScorecardInput
): CanonicalWorkbookScorecardSource {
  const participants = participantIndex(input.participants);
  const playersPerTeam = input.participants[0].players.length;
  if (playersPerTeam < 1 || input.participants[1].players.length !== playersPerTeam) {
    throw new Error("Canonical scorecard projection requires equal non-empty participant rosters.");
  }

  const rows = new Map<string, MutableProjectedRow>();
  const nextOrdinal = new Map<string, number>();
  const phaseTransitions: CanonicalWorkbookPhaseTransition[] = [];
  const sequences = new Set<number>();
  const occurrenceIds = new Set<string>();

  for (const event of [...input.events].sort(compareEvent)) {
    if (!Number.isSafeInteger(event.sequence) || event.sequence <= 0 ||
        sequences.has(event.sequence) || !isStableUuid(event.id) ||
        occurrenceIds.has(event.id)) {
      throw new Error("Canonical scorecard projection requires unique positive sequences and occurrence IDs.");
    }
    sequences.add(event.sequence);
    occurrenceIds.add(event.id);

    if (event.type === "phase_transition") {
      phaseTransitions.push(projectPhaseTransition(event));
      continue;
    }
    if (event.type !== "shot_attempt" && event.type !== "vom") continue;
    if (event.teamId === undefined || event.playerId === undefined) {
      throw new Error("Canonical scorecard occurrences require participant attribution.");
    }
    const participant = participants.get(`${event.teamId}:${event.playerId}`);
    if (participant === undefined) {
      throw new Error("Canonical scorecard occurrence is outside the frozen participant roster.");
    }

    const sourceWorksheetRow = metadataInteger(event.metadata, "worksheetRow");
    const worksheetRow = validSourceRow(
      sourceWorksheetRow,
      participant.rosterSlot,
      playersPerTeam
    )
      ? sourceWorksheetRow!
      : allocateRow(rows, nextOrdinal, participant, playersPerTeam);
    const key = `${participant.sideNumber}:${worksheetRow}`;
    let row = rows.get(key);
    if (row === undefined) {
      row = emptyRow(participant, worksheetRow);
      rows.set(key, row);
    } else if (row.playerId !== participant.playerId ||
        row.rosterMembershipId !== participant.rosterMembershipId) {
      throw new Error("Canonical scorecard source row groups occurrences from different players.");
    }

    const phase = eventPhase(event);
    if (event.type === "shot_attempt") {
      if (row.provenance.shotOccurrenceId !== undefined || event.shotAttempt === undefined) {
        throw new Error("Canonical scorecard row contains duplicate or invalid shot occurrences.");
      }
      row.markers[event.shotAttempt.outcome] = true;
      const classification = event.shotAttempt.classification;
      if (classification !== undefined) {
        row.markers[classification === "splash_out" ? "splashOut" : classification] = true;
      }
      row.provenance = compactProvenance({
        ...row.provenance,
        shotOccurrenceId: event.id,
        shotSequence: event.sequence,
        ...(phase.kind === undefined ? {} : { phase: phase.kind }),
        ...(phase.overtimeRound === undefined ? {} : {
          overtimeRound: phase.overtimeRound
        }),
        ...(event.shotAttempt.turnNumber === undefined ? {} : {
          turnNumber: event.shotAttempt.turnNumber
        }),
        ...(event.shotAttempt.teamTurnOrder === undefined ? {} : {
          teamTurnOrder: event.shotAttempt.teamTurnOrder
        }),
        ...(event.shotAttempt.shotInTeamTurn === undefined ? {} : {
          shotInTeamTurn: event.shotAttempt.shotInTeamTurn
        }),
        ...(sourceWorksheetRow === undefined ? {} : { sourceWorksheetRow })
      });
    } else {
      if (row.provenance.vomOccurrenceId !== undefined) {
        throw new Error("Canonical scorecard row contains duplicate Vom occurrences.");
      }
      row.markers.vom = true;
      row.provenance = compactProvenance({
        ...row.provenance,
        vomOccurrenceId: event.id,
        vomSequence: event.sequence,
        ...(phase.kind === undefined || row.provenance.phase !== undefined
          ? {}
          : { phase: phase.kind }),
        ...(phase.overtimeRound === undefined ||
            row.provenance.overtimeRound !== undefined
          ? {}
          : { overtimeRound: phase.overtimeRound }),
        ...(sourceWorksheetRow === undefined ? {} : { sourceWorksheetRow })
      });
    }
  }

  return {
    status: input.status,
    rows: [...rows.values()].sort((left, right) =>
      left.sideNumber - right.sideNumber || left.worksheetRow - right.worksheetRow
    ).map((row) => ({
      sideNumber: row.sideNumber,
      worksheetRow: row.worksheetRow,
      shotNumber: Math.floor((row.worksheetRow - 10) / playersPerTeam) + 1,
      playerId: row.playerId,
      rosterMembershipId: row.rosterMembershipId,
      rosterSlot: row.rosterSlot,
      markers: row.markers,
      provenance: row.provenance
    })),
    phaseTransitions
  };
}

function participantIndex(
  rosters: ProjectCanonicalScorecardInput["participants"]
): Map<string, ProjectedParticipant> {
  const result = new Map<string, ProjectedParticipant>();
  rosters.forEach((roster, sideIndex) => {
    roster.players.forEach((player) => {
      const key = `${roster.teamId}:${player.id}`;
      if (result.has(key)) throw new Error("Canonical scorecard participant identity is duplicated.");
      result.set(key, {
        sideNumber: (sideIndex + 1) as 1 | 2,
        playerId: player.id,
        rosterMembershipId: player.rosterMembershipId,
        rosterSlot: player.rosterSlot
      });
    });
  });
  return result;
}

function emptyRow(
  participant: ProjectedParticipant,
  worksheetRow: number
): MutableProjectedRow {
  return {
    ...participant,
    worksheetRow,
    markers: {
      miss: false,
      make: false,
      splashOut: false,
      guy: false,
      tri: false,
      di: false,
      vom: false
    },
    provenance: {}
  };
}

function allocateRow(
  rows: ReadonlyMap<string, MutableProjectedRow>,
  nextOrdinal: Map<string, number>,
  participant: ProjectedParticipant,
  playersPerTeam: number
): number {
  const cursorKey = `${participant.sideNumber}:${participant.rosterSlot}`;
  let ordinal = nextOrdinal.get(cursorKey) ?? 0;
  while (true) {
    const row = 10 + ordinal * playersPerTeam + participant.rosterSlot - 1;
    ordinal += 1;
    if (!rows.has(`${participant.sideNumber}:${row}`)) {
      nextOrdinal.set(cursorKey, ordinal);
      return row;
    }
  }
}

function validSourceRow(
  row: number | undefined,
  rosterSlot: number,
  playersPerTeam: number
): boolean {
  return row !== undefined && row >= 10 &&
    (row - 10) % playersPerTeam + 1 === rosterSlot;
}

function projectPhaseTransition(
  event: MatchRevisionEventInput
): CanonicalWorkbookPhaseTransition {
  const metadata = isRecord(event.metadata) ? event.metadata : {};
  const toPhase = isRecord(metadata.toPhase) ? metadata.toPhase : undefined;
  if (toPhase === undefined) {
    throw new Error("Canonical phase transition is missing its target phase.");
  }
  return {
    occurrenceId: event.id,
    sequence: event.sequence,
    fromPhase: metadata.fromPhase === null
      ? null
      : isRecord(metadata.fromPhase) ? metadata.fromPhase : null,
    toPhase,
    selectedTeamId: typeof metadata.selectedTeamId === "string" &&
      isStableUuid(metadata.selectedTeamId)
      ? metadata.selectedTeamId
      : null
  };
}

function eventPhase(event: MatchRevisionEventInput): {
  kind?: string;
  overtimeRound?: number;
} {
  const metadata = isRecord(event.metadata) ? event.metadata : {};
  const phase = metadata.phase;
  if (isRecord(phase)) {
    return {
      ...(typeof phase.kind === "string" ? { kind: phase.kind } : {}),
      ...(positiveInteger(phase.overtimeRound) === undefined
        ? {}
        : { overtimeRound: positiveInteger(phase.overtimeRound) })
    };
  }
  return {
    ...(typeof event.shotAttempt?.phase === "string"
      ? { kind: event.shotAttempt.phase }
      : typeof phase === "string" ? { kind: phase } : {}),
    ...(nonnegativeInteger(metadata.overtimeRound) === undefined
      ? {}
      : { overtimeRound: nonnegativeInteger(metadata.overtimeRound) })
  };
}

function metadataInteger(
  metadata: MatchRevisionEventInput["metadata"],
  key: string
): number | undefined {
  return isRecord(metadata) ? positiveInteger(metadata[key]) : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}

function compactProvenance(
  value: CanonicalWorkbookRowProvenance
): CanonicalWorkbookRowProvenance {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined)
  ) as CanonicalWorkbookRowProvenance;
}

function compareEvent(
  left: MatchRevisionEventInput,
  right: MatchRevisionEventInput
): number {
  return left.sequence - right.sequence || left.id.localeCompare(right.id);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
