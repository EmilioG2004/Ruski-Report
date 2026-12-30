import { Test } from "@nestjs/testing";

import { AppExceptionFilter } from "../errors";
import { LiveScoringModule } from "./live-scoring.module";

describe("live scoring module", () => {
  it("does not register private scoring routes or providers while disabled", () => {
    const registration = LiveScoringModule.register({ enabled: false });
    expect(registration.controllers).toBeUndefined();
    expect(registration.providers).toBeUndefined();
  });

  it.each([
    { enabled: false, expectedStatus: 404 },
    { enabled: true, expectedStatus: 401 }
  ])("returns $expectedStatus for an unauthenticated request with enabled=$enabled", async ({
    enabled, expectedStatus
  }) => {
    const moduleRef = await Test.createTestingModule({
      imports: [LiveScoringModule.register({ enabled })]
    }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new AppExceptionFilter({
      debug: jest.fn(), info: jest.fn(), warning: jest.fn(), error: jest.fn()
    }));

    try {
      await app.listen(0, "127.0.0.1");
      const url = await app.getUrl();
      const availability = await fetch(`${url}/api/scoring/v1/availability`);
      expect(availability.status).toBe(enabled ? 200 : 404);
      if (enabled) expect(await availability.json()).toEqual({ enabled: true });
      const response = await fetch(`${url}/api/scoring/v1/auth/session`);
      expect(response.status).toBe(expectedStatus);
      const body = await response.json();
      if (enabled) {
        expect(body).toMatchObject({
          code: "UNAUTHORIZED",
          details: [expect.objectContaining({ code: "SCORER_AUTH_REQUIRED" })]
        });
      }
    } finally {
      await app.close();
    }
  });
});
