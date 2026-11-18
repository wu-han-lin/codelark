export function codexWindowConfig(tokens?: number): Record<string, number> {
  return tokens === undefined ? {} : {
    model_context_window: tokens,
    model_auto_compact_token_limit: Math.floor(tokens * 0.9),
  };
}

export function codexWindowArgs(tokens?: number): string[] {
  return Object.entries(codexWindowConfig(tokens)).flatMap(([key, value]) => ['--config', `${key}=${value}`]);
}
