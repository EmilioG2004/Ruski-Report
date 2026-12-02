import { HttpStatus } from "@nestjs/common";

import { AppError } from "../../errors";
import { ScorekeeperAssignmentFormInput } from "./scorekeeper-management.types";

type FlatForm = Readonly<Record<string, string>>;

export function parseScorekeeperInvitationForm(body: unknown): {
  loginName: string;
  displayName: string;
} {
  const form = parseFlatForm(
    body,
    new Set(["_csrf", "loginName", "displayName"])
  );
  required(form, "_csrf");
  return {
    loginName: required(form, "loginName"),
    displayName: required(form, "displayName")
  };
}

export function parseScorekeeperRecoveryForm(body: unknown): void {
  const form = parseFlatForm(body, new Set(["_csrf"]));
  required(form, "_csrf");
}

export function parseLiveScorecardHandoffForm(body: unknown): { expectedVersion: number; reason: string } {
  const form = parseFlatForm(body, new Set(["_csrf", "expectedVersion", "reason", "confirm"]));
  required(form, "_csrf");
  const rawVersion = required(form, "expectedVersion");
  const expectedVersion = Number(rawVersion);
  if (!/^[1-9]\d*$/u.test(rawVersion) || !Number.isSafeInteger(expectedVersion)) {
    throw formError("Reload the live scorecard before handing it off.", "expectedVersion");
  }
  if (required(form, "confirm") !== "yes") {
    throw formError("Confirm that scoring will continue in Excel.", "confirm");
  }
  const reason = required(form, "reason");
  if (reason.length > 240) throw formError("The handoff reason must be 240 characters or fewer.", "reason");
  return { expectedVersion, reason };
}

export function parseScorekeeperAssignmentForm(
  body: unknown
): ScorekeeperAssignmentFormInput {
  const form = parseFlatForm(
    body,
    new Set(["_csrf", "scopeKind", "tournamentId", "matchId", "expiresAt"])
  );
  required(form, "_csrf");
  const scopeKind = required(form, "scopeKind");
  if (scopeKind !== "tournament" && scopeKind !== "match") {
    throw formError(
      "Assignment scope must be tournament-wide or match-specific.",
      "scopeKind"
    );
  }
  const matchId = optional(form, "matchId");
  if (scopeKind === "tournament" && matchId !== undefined) {
    throw formError(
      "Tournament-wide assignments cannot include a match.",
      "matchId"
    );
  }
  if (scopeKind === "match" && matchId === undefined) {
    throw formError(
      "Choose a match for a match-specific assignment.",
      "matchId"
    );
  }
  const expiry = optional(form, "expiresAt");
  const expiresAt = expiry === undefined ? undefined : normalizeFutureDate(expiry);
  return {
    scopeKind,
    tournamentId: required(form, "tournamentId"),
    ...(matchId === undefined ? {} : { matchId }),
    ...(expiresAt === undefined ? {} : { expiresAt })
  };
}

export function parseScorekeeperRevocationForm(body: unknown): string {
  const form = parseFlatForm(body, new Set(["_csrf", "reason"]));
  required(form, "_csrf");
  return required(form, "reason");
}

export function parseScorekeeperDisableForm(body: unknown): {
  confirmationDigest: string;
  confirmation: string;
} {
  const form = parseFlatForm(
    body,
    new Set(["_csrf", "confirmationDigest", "confirmation"])
  );
  required(form, "_csrf");
  return {
    confirmationDigest: required(form, "confirmationDigest"),
    confirmation: required(form, "confirmation", false)
  };
}

function parseFlatForm(body: unknown, allowed: ReadonlySet<string>): FlatForm {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw formError("Form data is required.");
  }
  const values: Record<string, string> = Object.create(null) as
    Record<string, string>;
  for (const [name, value] of Object.entries(body)) {
    if (!allowed.has(name)) {
      throw formError(`Unexpected form field '${name}'.`);
    }
    if (typeof value !== "string") {
      throw formError(`Form field '${name}' must occur exactly once.`, name);
    }
    values[name] = value;
  }
  return values;
}

function required(form: FlatForm, name: string, trim = true): string {
  const value = form[name];
  if (value === undefined) {
    throw formError(`Form field '${name}' is required.`, name);
  }
  const normalized = trim ? value.trim() : value;
  if (normalized.length === 0) {
    throw formError(`Form field '${name}' is required.`, name);
  }
  return normalized;
}

function optional(form: FlatForm, name: string): string | undefined {
  const value = form[name]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function normalizeFutureDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
    throw formError(
      "Assignment expiry must be a valid future date and time.",
      "expiresAt"
    );
  }
  return new Date(timestamp).toISOString();
}

function formError(message: string, path?: string): AppError {
  return new AppError({
    code: "BAD_REQUEST",
    message,
    statusCode: HttpStatus.BAD_REQUEST,
    details: [{ code: "ADMIN_FORM_INVALID", message, path }]
  });
}
