import OpenAI from "openai";

export const EMBEDDING_DIMENSIONS = 1536;
export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";

export type EmbedOptions = {
  signal?: AbortSignal;
  model?: string;
  client?: Pick<OpenAI, "embeddings">;
};

let cachedClient: OpenAI | undefined;

function getOpenAI(): OpenAI {
  if (!cachedClient) {
    const apiKey = process.env.OPENAI_API_KEY;

    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is not set");
    }

    cachedClient = new OpenAI({ apiKey });
  }

  return cachedClient;
}

export function getOpenAIClient(): OpenAI {
  return getOpenAI();
}

export async function embedTexts(
  texts: string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return [];
  options.signal?.throwIfAborted();

  const openai = options.client ?? getOpenAI();
  const response = await openai.embeddings.create(
    {
      model: options.model || process.env.OPENAI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
      input: texts,
      dimensions: EMBEDDING_DIMENSIONS,
    },
    options.signal ? { signal: options.signal } : undefined,
  );

  return [...response.data]
    .sort((a, b) => a.index - b.index)
    .map((item) => item.embedding);
}
