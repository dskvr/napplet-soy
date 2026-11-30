import { createIsomorphicFn, createServerOnlyFn } from '@tanstack/react-start';
import { z } from 'zod';
import { catalogReadClient } from './catalog-client';
import { profileProtocol } from './protocol-catalog';

const profileInput = z.object({
  pubkey: z.string().max(100),
  page: z.number().int().min(1).max(10000),
  all: z.boolean(),
});

const getProfilePageSSR = createServerOnlyFn(
  async (options: { data: z.input<typeof profileInput> }) => {
    const data = profileInput.parse(options.data);
    return catalogReadClient().profile(data);
  },
);

export const getProfilePage = createIsomorphicFn()
  .server(getProfilePageSSR)
  .client(async (options: Parameters<typeof getProfilePageSSR>[0]) =>
    profileProtocol(options.data),
  );
