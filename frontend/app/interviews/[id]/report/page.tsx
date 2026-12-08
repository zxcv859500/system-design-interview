import InterviewRoom from '@/app/components/interview-room';
export default async function ReportPage({params}:{params:Promise<{id:string}>}) {const {id}=await params;return <InterviewRoom id={id} reportOnly />;}
