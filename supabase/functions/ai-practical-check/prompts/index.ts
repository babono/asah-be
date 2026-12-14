import * as practicalV1 from "./practical-v1.ts";
import * as practicalMotionV1 from "./practical-motion-v1.ts";

export type { PromptInput } from "./practical-v1.ts";

export const PROMPTS: Record<string, { SYSTEM: string; userText: typeof practicalV1.userText }> = {
  "practical-v1": practicalV1,
  "practical-motion-v1": practicalMotionV1,
};
