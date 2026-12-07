// clean-v1 (single photo, verdict from the model) was retired by migration
// 20261203000000_ai_photo_check_v2.sql; its wording is in git history.
import * as cleanV2 from "./clean-v2.ts";
import * as cleanV3 from "./clean-v3.ts";
import * as cleanV4 from "./clean-v4.ts";
import type { Prompt } from "./types.ts";

export type { Prompt, PromptInput, PhotoView } from "./types.ts";

export const PROMPTS: Record<string, Prompt> = {
  "clean-v2": cleanV2,
  "clean-v3": cleanV3,
  "clean-v4": cleanV4,
};
