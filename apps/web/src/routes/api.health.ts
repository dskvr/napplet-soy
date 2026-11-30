import { createFileRoute } from '@tanstack/react-router';
import { CatalogReadError } from '@soytec/service-contracts/ssr';
import { CATALOG_SSR_CONTRACT_VERSION } from '@soytec/service-contracts/version';
import { catalogReadClient } from '@/lib/catalog-client';

const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

async function probeCatalog() {
  try {
    const handshake = await catalogReadClient().handshake(AbortSignal.timeout(1500));
    return {
      status: 'ok' as const,
      service: handshake.service,
      contractVersion: handshake.contractVersion,
      release: handshake.release,
    };
  } catch (error) {
    return {
      status: 'unreachable' as const,
      code: error instanceof CatalogReadError ? error.code : 'CATALOG_UNREACHABLE',
    };
  }
}

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      HEAD: async () => new Response(null, { status: 200, headers: securityHeaders }),
      GET: async ({ request }) => {
        const search = new URL(request.url).searchParams;
        const shouldProbe = search.get('probe') !== '0';
        const payload = {
          status: 'ok' as const,
          service: 'napplet-web',
          stateless: true,
          contractVersion: CATALOG_SSR_CONTRACT_VERSION,
          runtime: 'bun',
          release: process.env.SPACE_RELEASE_ID ?? 'local',
          ...(shouldProbe ? { catalog: await probeCatalog() } : {}),
        };
        return Response.json(payload, { headers: securityHeaders });
      },
    },
  },
});
