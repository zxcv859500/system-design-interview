import data from '../../../../../data/problems.public.json';
export function GET(){return Response.json({problems:data.problems});}
