/** Public problem DTOs returned by the backend catalog. Private interview seeds never enter the UI. */
export type Problem = {
  id: string;
  version: string;
  title: string;
  level: 'beginner' | 'intermediate' | 'advanced';
  duration_minutes: number;
  summary: string;
  prompt: string;
  scope: string[];
  deliverables: string[];
  tags: string[];
};

export type ProblemSet = { id: string; title: string; description: string; problem_ids: string[] };
export type ProblemCatalog = { problems: Problem[]; sets: ProblemSet[] };
