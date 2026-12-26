import config from "#root/config.ts";

/** The fast model of the configured provider. */
export function fastModel(): string | undefined {
  return config.LANGUAGE_MODEL_TYPE === "GOOGLE"
    ? config.GOOGLE_LANGUAGE_MODEL_FAST
    : config.LANGUAGE_MODEL_TYPE === "OPENAI"
      ? config.FAST_LANGUAGE_MODEL_OPENAI
      : config.LANGUAGE_MODEL_TYPE === "LOCAL"
        ? config.FAST_LANGUAGE_MODEL_LOCAL
        : config.ANTHROPIC_LANGUAGE_MODEL_FAST;
}
