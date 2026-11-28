import type { FetchContext, FetchResult, ParsedItem, Source } from '../../core/types.js';

/** One official API. Selected by source.config.provider. */
export interface ApiProvider {
  id: string;
  /** Category the source must have (e.g. 'authorized' when credentials are needed). */
  requiredCategory?: Source['category'];
  fetch(source: Source, ctx: FetchContext, env: NodeJS.ProcessEnv): Promise<FetchResult>;
  parse(json: unknown, source: Source): ParsedItem[];
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'").replace(/&#x2F;/g, '/').replace(/&amp;/g, '&');
}

export class ConfigError extends Error {}
