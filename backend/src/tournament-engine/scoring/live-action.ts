export const liveMissClassifications = ["splash_out", "guy", "di", "tri"] as const;
export type LiveMissClassification = typeof liveMissClassifications[number];

export type LiveScoringAction =
  | { readonly kind: "start" }
  | {
      readonly kind: "begin_normal" | "enter_redemption" | "begin_overtime";
      readonly teamId: string;
    }
  | { readonly kind: "shot"; readonly outcome: "make"; readonly playerId: string }
  | {
      readonly kind: "shot";
      readonly outcome: "miss";
      readonly playerId: string;
      readonly classification?: LiveMissClassification;
    }
  | { readonly kind: "vom"; readonly playerId: string }
  | { readonly kind: "undo"; readonly targetSequence: number }
  | { readonly kind: "finalize" };
