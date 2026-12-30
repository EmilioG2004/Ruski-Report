import { Controller, Get, Header } from "@nestjs/common";

@Controller("scoring/v1")
export class LiveScoringAvailabilityController {
  @Get("availability")
  @Header("Cache-Control", "no-store")
  availability(): { readonly enabled: true } {
    return { enabled: true };
  }
}
