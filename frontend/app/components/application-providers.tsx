'use client';

import type { ReactNode } from 'react';
import ProblemCatalogProvider from './problem-catalog';
import ServerAuth from './server-auth';
import ServerModels from './server-models';

export default function ApplicationProviders({ children }: { children: ReactNode }) {
  return <ServerAuth><ServerModels><ProblemCatalogProvider>{children}</ProblemCatalogProvider></ServerModels></ServerAuth>;
}
