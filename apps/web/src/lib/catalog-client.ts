import { createCatalogReadClient, type CatalogReadClient } from '@soytec/service-contracts/ssr';

export const DEFAULT_SPACE_CATALOG_URL = 'http://127.0.0.1:19350';

let cachedUrl: string | undefined;
let cachedClient: CatalogReadClient | undefined;

export function catalogBaseUrl(): string {
  const configured = process.env.SPACE_CATALOG_URL?.trim();
  return configured || DEFAULT_SPACE_CATALOG_URL;
}

/**
 * Private loopback SSR read client talking to `services/catalog-api` in `napplet-services`.
 * Reads `SPACE_CATALOG_URL` dynamically so runtime overrides and tests pick up changes cleanly.
 */
export function catalogReadClient(): CatalogReadClient {
  const baseUrl = catalogBaseUrl();
  if (!cachedClient || cachedUrl !== baseUrl) {
    cachedClient = createCatalogReadClient({ baseUrl });
    cachedUrl = baseUrl;
  }
  return cachedClient;
}
