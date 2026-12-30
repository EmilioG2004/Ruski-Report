import { Injectable } from "@nestjs/common";

import { ScorekeeperSecurityRepository } from "./scorekeeper-security.repository";
import {
  PreparedScorekeeperSecurityAuditEvent,
  ScorekeeperSecurityAuditEventInput
} from "./scorekeeper-security.types";
import { ScorekeeperSecurityTokens } from "./scorekeeper-security.tokens";

const SENSITIVE_KEY =
  /password|token|cookie|secret|authorization|workbook|requestbody|body/i;

@Injectable()
export class ScorekeeperSecurityAuditService {
  constructor(
    private readonly repository: ScorekeeperSecurityRepository,
    private readonly tokens: ScorekeeperSecurityTokens
  ) {}

  recordEvent(input: ScorekeeperSecurityAuditEventInput): Promise<void> {
    return this.repository.recordAuditEvent(this.prepareEvent(input));
  }

  prepareEvent(
    input: ScorekeeperSecurityAuditEventInput
  ): PreparedScorekeeperSecurityAuditEvent {
    const { networkIdentity, userAgent, ...persisted } = input;
    return {
      ...persisted,
      details: sanitizeDetails(input.details ?? {}),
      ...(networkIdentity === undefined
        ? {}
        : {
            networkKeyHash: this.tokens.keyedSubjectHash(
              "audit-network",
              networkIdentity
            )
          }),
      ...(userAgent === undefined
        ? {}
        : {
            userAgentHash: this.tokens.keyedSubjectHash(
              "audit-user-agent",
              userAgent
            )
          })
    };
  }
}

function sanitizeDetails(details: Record<string, unknown>): Record<string, unknown> {
  return sanitizeObject(details, 0);
}

function sanitizeObject(
  value: Record<string, unknown>,
  depth: number
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).slice(0, 30).flatMap(([key, item]) => {
      if (SENSITIVE_KEY.test(key)) {
        return [];
      }
      const sanitized = sanitizeValue(item, depth);
      return sanitized === undefined ? [] : [[key, sanitized]];
    })
  );
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 3 || value === undefined) {
    return undefined;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value.slice(0, 500);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20)
      .map((item) => sanitizeValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    return sanitizeObject(value as Record<string, unknown>, depth + 1);
  }
  return undefined;
}
