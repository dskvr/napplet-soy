import { createServerFn } from '@tanstack/react-start';
import { catalogReadClient } from './catalog-client';

/** Site-owned curation and operator defaults read over loopback SSR contract, never a Nostr proxy. */
export const getClientPolicy = createServerFn({ method: 'GET' }).handler(() =>
  catalogReadClient().clientPolicy(),
);
