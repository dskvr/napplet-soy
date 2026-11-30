import { createIsomorphicFn, createServerFn, createServerOnlyFn } from '@tanstack/react-start';
import { z } from 'zod';
import { gallerySearchSchema } from '@soytec/protocol';
import { lookupSchema } from '@soytec/service-contracts/catalog';
import { sourceInput } from '@soytec/service-contracts/source';
import { catalogReadClient } from './catalog-client';
import {
  browseProtocol,
  directSource,
  featuredProtocol,
  lookupProtocol,
} from './protocol-catalog';

type Options<T> = { data: T };

const getGallerySSR = createServerOnlyFn(({ data }: Options<z.input<typeof gallerySearchSchema>>) =>
  catalogReadClient().gallery(gallerySearchSchema.parse(data)),
);

const getBrowseGallerySSR = createServerOnlyFn(
  ({ data }: Options<z.input<typeof gallerySearchSchema>>) =>
    catalogReadClient().browseGallery(gallerySearchSchema.parse(data)),
);

const getNappletSSR = createServerOnlyFn(({ data }: Options<z.input<typeof lookupSchema>>) =>
  catalogReadClient().napplet(lookupSchema.parse(data)),
);

const getDiscoveredNappletSSR = createServerOnlyFn(
  ({ data }: Options<z.input<typeof lookupSchema>>) =>
    catalogReadClient().discoveredNapplet(lookupSchema.parse(data)),
);

const getSourceSSR = createServerOnlyFn(({ data }: Options<z.input<typeof sourceInput>>) =>
  catalogReadClient().source(sourceInput.parse(data)),
);

const getReadmeSSR = createServerOnlyFn(({ data }: Options<string>) =>
  catalogReadClient().readme(
    z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(data),
  ),
);

const getFeaturedGallerySSR = createServerOnlyFn(() => catalogReadClient().featured());

export const getPublication = createServerFn({ method: 'GET' })
  .validator(z.string().max(121))
  .handler(async ({ data }) => {
    if (!/^[a-z0-9-]{1,56}-[0-9a-f]{12,64}$/.test(data)) return null;
    return catalogReadClient().publication(data);
  });

const getExistingPublicationLink = createServerFn({ method: 'GET' })
  .validator(z.string().max(4096))
  .handler(async ({ data }) => catalogReadClient().publicationLink(data));

export const getCreatorNames = createServerFn({ method: 'GET' })
  .validator(z.string().regex(/^@[a-z0-9-]{1,32}$/))
  .handler(async ({ data }) => catalogReadClient().creatorNames(data));

export const getBrowseGallery = createIsomorphicFn()
  .server(getBrowseGallerySSR)
  .client(async (options: Parameters<typeof getBrowseGallerySSR>[0]) =>
    browseProtocol(gallerySearchSchema.parse(options.data)),
  );

export const getNapplet = createIsomorphicFn()
  .server(getNappletSSR)
  .client(async (options: Parameters<typeof getNappletSSR>[0]) => {
    const data = lookupSchema.parse(options.data);
    // Readable names belong to this site. Resolve only that mapping on the server.
    if (data.type === 'named') {
      const aliases = await getCreatorNames({ data: data.creator });
      const alias = aliases.find((a) => a.slug === data.slug);
      if (!alias) return null;
      return lookupLinkedAddress(alias.naddr);
    }
    return data.type === 'address' ? lookupLinkedAddress(data.naddr) : lookupProtocol(data);
  });

async function lookupLinkedAddress(naddr: string) {
  const n = await lookupProtocol({ type: 'address', naddr });
  if (!n || n.permalink) return n;
  // A client can discover a publication on user-selected relays even when
  // this site's optional name registry is offline or has never observed it.
  const permalink = await getExistingPublicationLink({ data: naddr }).catch(() => null);
  return permalink ? { ...n, permalink } : n;
}

export const getDiscoveredNapplet = createIsomorphicFn()
  .server(getDiscoveredNappletSSR)
  .client(async (options: Parameters<typeof getDiscoveredNappletSSR>[0]) => {
    const napplet = await getNapplet(options);
    return {
      napplet,
      discovery: napplet ? null : 'missing',
      message: undefined as string | undefined,
    };
  });

export const getSource = createIsomorphicFn()
  .server(getSourceSSR)
  .client(async (options: Parameters<typeof getSourceSSR>[0]) =>
    directSource.view(sourceInput.parse(options.data)),
  );

export const getReadme = createIsomorphicFn()
  .server(getReadmeSSR)
  .client(async (options: Parameters<typeof getReadmeSSR>[0]) => directSource.readme(options.data));

export const getFeaturedGallery = createIsomorphicFn()
  .server(getFeaturedGallerySSR)
  .client(featuredProtocol);

export const getGallery = createIsomorphicFn()
  .server(getGallerySSR)
  .client(async () => {
    const aliases = await getCreatorNames({ data: '@space-lab' });
    const values = await Promise.all(
      aliases.map((a) => lookupProtocol({ type: 'address', naddr: a.naddr })),
    );
    return values.filter((n): n is NonNullable<typeof n> => !!n);
  });
