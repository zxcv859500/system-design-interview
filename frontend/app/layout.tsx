import type { Metadata } from 'next';
import ApplicationProviders from './components/application-providers';
import './globals.css';
import './design-system.css';
import './apple-interface.css';
import '@excalidraw/excalidraw/index.css';
export const metadata:Metadata = { title:{default:'설계면접 · 생각을 구조로',template:'%s · 설계면접'}, description:'한국어 AI 면접관과 함께하는 시스템 디자인 연습. 주제별 문제 세트에서 설계를 연습하고 실제 답변에 근거한 피드백을 받아보세요.', icons:{icon:'/favicon.svg',shortcut:'/favicon.svg'} };
export default function RootLayout({children}:{children:React.ReactNode}) { return <html lang="ko"><body><ApplicationProviders>{children}</ApplicationProviders></body></html>; }
