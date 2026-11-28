import type { FetchResult, Source, SourceAdapter } from '../../core/types.js';
import { decodeBody } from '../../lib/text.js';
import { githubSearchProvider } from './github-search.js';
import { hnAlgoliaProvider } from './hn-algolia.js';
import { redditProvider } from './reddit.js';
import { ConfigError, type ApiProvider } from './types.js';

// Adding an official API = add a provider file + one line here.
const providers = new Map<string, ApiProvider>(
  [redditProvider, hnAlgoliaProvider, githubSearchProvider].map((p) => [p.id, p]),
);

export function apiProviderIds(): string[] {
  return [...providers.keys()];
}

function providerFor(source: Source): ApiProvider {
  const id = source.config.provider;
  const p = typeof id === 'string' ? providers.get(id) : undefined;
  if (!p) throw new ConfigError(`api source needs config.provider (one of: ${apiProviderIds().join(', ')})`);
  if (p.requiredCategory && source.category !== p.requiredCategory) {
    throw new ConfigError(`provider '${p.id}' requires source category '${p.requiredCategory}'`);
  }
  return p;
}

export function createApiAdapter(env: NodeJS.ProcessEnv = process.env): SourceAdapter {
  return {
    kind: 'api',
    version: '1.0.0',
    async fetch(source, ctx) {
      return providerFor(source).fetch(source, ctx, env);
    },
    async parse(result: FetchResult, source: Source) {
      const json = JSON.parse(decodeBody(result.body, result.contentType));
      return providerFor(source).parse(json, source);
    },
  };
}

export const apiAdapter = createApiAdapter();
