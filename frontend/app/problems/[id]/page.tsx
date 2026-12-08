import ProblemDetail from '@/app/components/problem-detail';
export default async function ProblemPage({params}:{params:Promise<{id:string}>}) { const {id}=await params; return <ProblemDetail problemId={id} />; }
