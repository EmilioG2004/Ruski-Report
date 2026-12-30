export const SCOREKEEPER_SECURITY_CONFIG = Symbol(
  "SCOREKEEPER_SECURITY_CONFIG"
);

export interface ScorekeeperRateLimitConfig {
  readonly maximumAttempts: number;
  readonly windowSeconds: number;
}

export interface ScorekeeperSecurityConfig {
  readonly production: boolean;
  readonly securitySecret: string;
  readonly minimumPasswordLength: number;
  readonly maximumPasswordLength: number;
  readonly sessionLifetimeSeconds: number;
  readonly sessionIdleLifetimeSeconds: number;
  readonly invitationLifetimeSeconds: number;
  readonly recoveryLifetimeSeconds: number;
  readonly tokenLength: number;
  readonly rateLimits: {
    readonly loginPerNetwork: ScorekeeperRateLimitConfig;
    readonly loginPerIdentityAndNetwork: ScorekeeperRateLimitConfig;
    readonly activationPerNetwork: ScorekeeperRateLimitConfig;
  };
}

const DEVELOPMENT_SECURITY_SECRET =
  "development-only-scorekeeper-security-secret-change-me";

export function loadScorekeeperSecurityConfig(
  environment: NodeJS.ProcessEnv = process.env
): ScorekeeperSecurityConfig {
  const production = environment.NODE_ENV === "production";
  const securitySecret = environment.SCOREKEEPER_AUTH_SECURITY_SECRET?.trim() ||
    DEVELOPMENT_SECURITY_SECRET;
  if (production && securitySecret === DEVELOPMENT_SECURITY_SECRET) {
    throw new Error(
      "SCOREKEEPER_AUTH_SECURITY_SECRET is required in production."
    );
  }
  if (Buffer.byteLength(securitySecret, "utf8") < 32) {
    throw new Error(
      "SCOREKEEPER_AUTH_SECURITY_SECRET must contain at least 32 bytes."
    );
  }

  const config: ScorekeeperSecurityConfig = {
    production,
    securitySecret,
    minimumPasswordLength: positiveInteger(
      environment.SCOREKEEPER_AUTH_MIN_PASSWORD_LENGTH,
      12,
      "SCOREKEEPER_AUTH_MIN_PASSWORD_LENGTH"
    ),
    maximumPasswordLength: positiveInteger(
      environment.SCOREKEEPER_AUTH_MAX_PASSWORD_LENGTH,
      128,
      "SCOREKEEPER_AUTH_MAX_PASSWORD_LENGTH"
    ),
    sessionLifetimeSeconds: positiveInteger(
      environment.SCOREKEEPER_AUTH_SESSION_LIFETIME_SECONDS,
      12 * 60 * 60,
      "SCOREKEEPER_AUTH_SESSION_LIFETIME_SECONDS"
    ),
    sessionIdleLifetimeSeconds: positiveInteger(
      environment.SCOREKEEPER_AUTH_SESSION_IDLE_SECONDS,
      2 * 60 * 60,
      "SCOREKEEPER_AUTH_SESSION_IDLE_SECONDS"
    ),
    invitationLifetimeSeconds: positiveInteger(
      environment.SCOREKEEPER_AUTH_INVITATION_LIFETIME_SECONDS,
      24 * 60 * 60,
      "SCOREKEEPER_AUTH_INVITATION_LIFETIME_SECONDS"
    ),
    recoveryLifetimeSeconds: positiveInteger(
      environment.SCOREKEEPER_AUTH_RECOVERY_LIFETIME_SECONDS,
      30 * 60,
      "SCOREKEEPER_AUTH_RECOVERY_LIFETIME_SECONDS"
    ),
    tokenLength: positiveInteger(
      environment.SCOREKEEPER_AUTH_TOKEN_LENGTH,
      32,
      "SCOREKEEPER_AUTH_TOKEN_LENGTH"
    ),
    rateLimits: {
      loginPerNetwork: rateLimit(environment, "LOGIN_NETWORK", 20, 15 * 60),
      loginPerIdentityAndNetwork: rateLimit(
        environment,
        "LOGIN_IDENTITY_NETWORK",
        5,
        15 * 60
      ),
      activationPerNetwork: rateLimit(
        environment,
        "ACTIVATION_NETWORK",
        10,
        15 * 60
      )
    }
  };

  if (config.minimumPasswordLength > config.maximumPasswordLength) {
    throw new Error(
      "SCOREKEEPER_AUTH_MIN_PASSWORD_LENGTH cannot exceed the maximum."
    );
  }
  if (config.sessionIdleLifetimeSeconds > config.sessionLifetimeSeconds) {
    throw new Error(
      "SCOREKEEPER_AUTH_SESSION_IDLE_SECONDS cannot exceed session lifetime."
    );
  }
  if (config.tokenLength < 32 || config.tokenLength > 128) {
    throw new Error(
      "SCOREKEEPER_AUTH_TOKEN_LENGTH must be between 32 and 128 bytes."
    );
  }
  return config;
}

function rateLimit(
  environment: NodeJS.ProcessEnv,
  prefix: string,
  maximumAttempts: number,
  windowSeconds: number
): ScorekeeperRateLimitConfig {
  return {
    maximumAttempts: positiveInteger(
      environment[`SCOREKEEPER_AUTH_${prefix}_MAX`],
      maximumAttempts,
      `SCOREKEEPER_AUTH_${prefix}_MAX`
    ),
    windowSeconds: positiveInteger(
      environment[`SCOREKEEPER_AUTH_${prefix}_WINDOW_SECONDS`],
      windowSeconds,
      `SCOREKEEPER_AUTH_${prefix}_WINDOW_SECONDS`
    )
  };
}

function positiveInteger(
  value: string | undefined,
  fallback: number,
  name: string
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}
