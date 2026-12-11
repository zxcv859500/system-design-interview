import type { Problem } from './problem-types';

export const V5_PROMPT_VERSION = 'interview-ko-v5';
export const PROMPT_VERSION = 'interview-ko-v6';
export const V5_PHASES = ['요구사항', '규모 추정', '아키텍처', '심화 설계', '마무리'] as const;
export const PHASES = ['요구사항', '규모 추정', 'Core Entities', 'API Design', '아키텍처', '심화 설계', '마무리'] as const;
export function phaseNamesForPrompt(promptVersion: string) {
  return promptVersion === PROMPT_VERSION ? PHASES : V5_PHASES;
}
export function isIterativePhase(promptVersion: string, phase: number) {
  return promptVersion === PROMPT_VERSION ? phase === 4 || phase === 5
    : promptVersion === V5_PROMPT_VERSION && (phase === 2 || phase === 3);
}
export function substepNameForPhase(promptVersion: string, phase: number) {
  if (!isIterativePhase(promptVersion, phase)) return '';
  return (promptVersion === PROMPT_VERSION ? phase === 4 : phase === 2) ? '기능' : 'NFR';
}
export function workspaceTabForPhase(promptVersion: string, phase: number): 'diagram'|'notes'|'api'|'data' {
  if (promptVersion !== PROMPT_VERSION) {
    return phase === 1 || phase === 4 ? 'notes' : 'diagram';
  }
  if (phase === 1 || phase === 6) return 'notes';
  if (phase === 2) return 'data';
  if (phase === 3) return 'api';
  return 'diagram';
}
export const CRITERIA = ['requirements','capacity','architecture','data_consistency','reliability','tradeoffs'] as const;
export type Criterion = typeof CRITERIA[number];
export const WEIGHTS: Record<Criterion, number> = {requirements:15,capacity:10,architecture:25,data_consistency:20,reliability:20,tradeoffs:10};
export type DiagramNode = {id:string;position:{x:number;y:number};data:{label:string;description:string};type?:string};
export type DiagramEdge = {id:string;source:string;target:string;label?:string};
export type Workspace = {notes:string;api:string;data:string;nodes:DiagramNode[];edges:DiagramEdge[];drawing?:string};
export type Revision = {id:number;at:number;document:Workspace};
export type Turn = {id:string;role:'user'|'assistant';text:string;at:number;revision:number;phase:number;kind?:'phase_feedback'};
export type Evidence = {turnId:string|null;revision:number|null;elementId:string|null;quote:string};
export type Assessment = {criterion:Criterion;score:number|null;status:'observed'|'not_observed';reason:string;evidence:Evidence[]};
export type Report = {summary:string;criteria:Assessment[];strengths:string[];improvements:string[];overall:number|null;coverage:number};
export type ModelProvider = 'chatgpt'|'anthropic'|'gemini'|'openrouter';
export type ModelSelection = {provider:ModelProvider;id:string;name?:string};
export type InterviewTimeMode = 'timed'|'unlimited';
export type ProviderModel = {id:string;name:string};
export type ModelConnection = {id:ModelProvider;name:string;connected:boolean;models:ProviderModel[];error?:string};
export type ModelCatalog = {canManage:boolean;defaultModel:ModelSelection|null;preferredModel?:ModelSelection|null;providers:ModelConnection[]};
export type Job = {id:string;kind:'interview'|'evaluation';status:'queued'|'running'|'failed';revision:number;phase:number;reviewPhase?:number;advanceSubstep?:boolean;reviewExisting?:boolean;responseId?:string;createdAt:number;leaseUntil:number;attempt:number;error?:string;partial?:string;compacting?:boolean};
export type Session = {id:string;owner:string;problemId:string;problemVersion:string;promptVersion:string;timeMode?:InterviewTimeMode;version:number;createdAt:number;updatedAt:number;status:'ACTIVE'|'FINISHING'|'EVALUATING'|'COMPLETED'|'EVALUATION_FAILED';phase:number;elapsedMs:number;activeSince:number|null;revisions:Revision[];turns:Turn[];job:Job|null;report:Report|null;frozenRevision:number|null;operations:Record<string,{hash:string}>;usage:{inputTokens:number;outputTokens:number;calls:number};};
export type HistorySession = Pick<Session,'id'|'problemId'|'problemVersion'|'timeMode'|'status'|'phase'|'elapsedMs'|'createdAt'|'updatedAt'> & {problem?:Pick<Problem,'title'>|null};
export type ContextStatus = {compactions:number;summarizedTurns:number;beforeChars:number;afterChars:number};
export type SessionView = Omit<Session,'owner'|'operations'|'job'> & {job:Omit<Job,'responseId'|'leaseUntil'>|null;serverNow:number;context?:ContextStatus;model?:ModelSelection;problem?:Problem};
export type SessionPoll = Pick<SessionView,'id'|'version'|'updatedAt'|'status'|'phase'|'elapsedMs'|'activeSince'|'job'|'serverNow'>;
export type Mutation = {requestId:string;version:number;action:'save'|'answer'|'phase'|'phase_review'|'substep'|'implemented_review'|'finish'|'retry';document?:Workspace;text?:string};
export const emptyWorkspace = ():Workspace => ({notes:'',api:'',data:'',nodes:[],edges:[]});
