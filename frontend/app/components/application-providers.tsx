'use client';

import type { ReactNode } from 'react';
import ProblemCatalogProvider from './problem-catalog';
import ServerAuth from './server-auth';

export default function ApplicationProviders({ children }: { children: ReactNode }) {
  return <ServerAuth><ProblemCatalogProvider>{children}</ProblemCatalogProvider></ServerAuth>;
}
