export type ToolErrorBase<Code extends string> = {
  error: Code;
  message: string;
};

