export type PhotoView = { key: string; label: string };

export type PromptInput = {
  itemLabel: string;
  criteria: string;
  supplies: string[];
  views: PhotoView[];
};

export type Prompt = {
  SYSTEM: string;
  userText: (input: PromptInput) => string;
  /**
   * Send each photo in its own call and merge the answers (provider.ts
   * mergeOutputs). With several photos in one call the model tends to report
   * the most obvious problem and miss the rest.
   */
  perPhoto?: boolean;
};
