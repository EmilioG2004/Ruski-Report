import { createParamDecorator, ExecutionContext } from "@nestjs/common";

import {
  ScorekeeperPrincipal,
  ScorekeeperRequestContext
} from "./scorekeeper-security.types";

export interface ScorekeeperAuthenticatedRequest {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
  scorekeeperPrincipal?: ScorekeeperPrincipal;
}

export const CurrentScorekeeperPrincipal = createParamDecorator(
  (_data: unknown, context: ExecutionContext): ScorekeeperPrincipal => {
    const request = context.switchToHttp()
      .getRequest<ScorekeeperAuthenticatedRequest>();
    if (request.scorekeeperPrincipal === undefined) {
      throw new Error("Scorekeeper principal is missing from the request.");
    }
    return request.scorekeeperPrincipal;
  }
);

export function readScorekeeperBearer(
  request: ScorekeeperAuthenticatedRequest
): string | undefined {
  const authorization = headerValue(request, "authorization");
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  return match?.[1];
}

export function scorekeeperRequestContext(
  request: ScorekeeperAuthenticatedRequest
): ScorekeeperRequestContext {
  const requestId = safeRequestUuid(headerValue(request, "x-request-id"));
  const correlationId = safeRequestUuid(
    headerValue(request, "x-correlation-id")
  );
  return {
    ...(requestId === undefined ? {} : { requestId }),
    ...(correlationId === undefined ? {} : { correlationId }),
    networkIdentity: request.ip ?? request.socket?.remoteAddress,
    userAgent: headerValue(request, "user-agent")
  };
}

function safeRequestUuid(value: string | undefined): string | undefined {
  return value !== undefined &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
      .test(value)
    ? value.toLowerCase()
    : undefined;
}

function headerValue(
  request: ScorekeeperAuthenticatedRequest,
  name: string
): string | undefined {
  const value = request.headers?.[name];
  return Array.isArray(value) ? undefined : value;
}
