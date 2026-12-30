import { Inject, Injectable } from "@nestjs/common";
import { createHash, createHmac, randomBytes } from "node:crypto";

import {
  SCOREKEEPER_SECURITY_CONFIG,
  ScorekeeperSecurityConfig
} from "./scorekeeper-security.config";

export type ScorekeeperTokenKind = "session" | "invitation" | "recovery";

export interface IssuedScorekeeperOpaqueToken {
  readonly raw: string;
  readonly hash: string;
}

const TOKEN_PREFIX: Record<ScorekeeperTokenKind, string> = {
  session: "rrs_",
  invitation: "rri_",
  recovery: "rrr_"
};

@Injectable()
export class ScorekeeperSecurityTokens {
  constructor(
    @Inject(SCOREKEEPER_SECURITY_CONFIG)
    private readonly config: ScorekeeperSecurityConfig
  ) {}

  issue(kind: ScorekeeperTokenKind): IssuedScorekeeperOpaqueToken {
    const raw = TOKEN_PREFIX[kind] +
      randomBytes(this.config.tokenLength).toString("base64url");
    return { raw, hash: this.hash(kind, raw) };
  }

  hash(kind: ScorekeeperTokenKind, raw: string): string {
    return createHash("sha256")
      .update(`ruski-scorekeeper:${kind}:v1\0`, "utf8")
      .update(raw, "utf8")
      .digest("hex");
  }

  isToken(kind: ScorekeeperTokenKind, raw: string): boolean {
    if (!raw.startsWith(TOKEN_PREFIX[kind])) {
      return false;
    }
    const encoded = raw.slice(TOKEN_PREFIX[kind].length);
    if (!/^[A-Za-z0-9_-]{43,171}$/.test(encoded)) {
      return false;
    }
    const decoded = Buffer.from(encoded, "base64url");
    return decoded.length >= 32 && decoded.length <= 128 &&
      decoded.toString("base64url") === encoded;
  }

  keyedSubjectHash(scope: string, value: string): string {
    return createHmac("sha256", this.config.securitySecret)
      .update(`ruski-scorekeeper:${scope}:`, "utf8")
      .update(value, "utf8")
      .digest("hex");
  }
}
