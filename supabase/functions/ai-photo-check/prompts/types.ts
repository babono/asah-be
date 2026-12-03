export type PhotoView = { key: string; label: string };

export type PromptInput = {
  itemLabel: string;
  criteria: string;
  supplies: string[];
  views: PhotoView[];
};

export type Prompt = { SYSTEM: string; userText: (input: PromptInput) => string };
