import { createFileRoute, Outlet } from '@tanstack/react-router';
import styles from '../../../studio/style.css?url';
import browserStudioStyles from '../../../studio/browser-studio/browser-studio.css?url';
export const Route = createFileRoute('/studio')({
  head: () => ({
    meta: [{ title: 'Studio · napplet.soy' }],
    links: [
      { rel: 'stylesheet', href: styles },
      { rel: 'stylesheet', href: browserStudioStyles },
    ],
  }),
  component: Outlet,
});
