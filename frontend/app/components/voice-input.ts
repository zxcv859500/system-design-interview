'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

interface RecognitionAlternative { transcript:string }
interface RecognitionResult { isFinal:boolean; readonly length:number; [index:number]:RecognitionAlternative }
interface RecognitionResults { readonly length:number; [index:number]:RecognitionResult }
interface RecognitionEvent { resultIndex:number; results:RecognitionResults }
interface RecognitionError { error:string }
interface SpeechRecognitionLike {
  lang:string;
  continuous:boolean;
  interimResults:boolean;
  onresult:((event:RecognitionEvent)=>void)|null;
  onerror:((event:RecognitionError)=>void)|null;
  onend:(()=>void)|null;
  start():void;
  stop():void;
}
interface SpeechRecognitionConstructor { new():SpeechRecognitionLike }
type SpeechWindow=Window & { SpeechRecognition?:SpeechRecognitionConstructor; webkitSpeechRecognition?:SpeechRecognitionConstructor };

export function useVoiceInput(onTranscript:(text:string)=>boolean) {
  const [supported,setSupported]=useState(false);
  const [listening,setListening]=useState(false);
  const [error,setError]=useState('');
  const recognition=useRef<SpeechRecognitionLike|null>(null);
  const onTranscriptRef=useRef(onTranscript);
  onTranscriptRef.current=onTranscript;

  useEffect(()=>{
    const browser=window as SpeechWindow;
    setSupported(!!(browser.SpeechRecognition || browser.webkitSpeechRecognition));
    return()=>recognition.current?.stop();
  },[]);

  const stop=useCallback(()=>{
    recognition.current?.stop();
    setListening(false);
  },[]);

  const start=useCallback(()=>{
    const browser=window as SpeechWindow;
    const Recognition=browser.SpeechRecognition || browser.webkitSpeechRecognition;
    if(!Recognition) {
      setError('이 브라우저에서는 음성 입력을 지원하지 않습니다.');
      return;
    }
    setError('');
    recognition.current?.stop();
    const instance=new Recognition();
    instance.lang='ko-KR';
    instance.continuous=true;
    instance.interimResults=true;
    instance.onresult=event=>{
      let transcript='';
      for(let index=event.resultIndex;index<event.results.length;index++) {
        const result=event.results[index];
        if(result?.isFinal) transcript+=result[0]?.transcript || '';
      }
      const text=transcript.trim();
      if(text && !onTranscriptRef.current(text)) {
        setError('답변은 최대 8,000자까지 입력할 수 있어 받아쓰기를 멈췄습니다.');
        instance.stop();
      }
    };
    instance.onerror=event=>{
      if(event.error==='aborted') return;
      setError(event.error==='not-allowed' || event.error==='service-not-allowed'
        ? '마이크 사용이 차단되어 있습니다. 브라우저에서 마이크 권한을 허용해 주세요.'
        : event.error==='no-speech'
          ? '음성이 감지되지 않았습니다. 다시 말해 주세요.'
          : '음성을 인식하지 못했습니다. 마이크 연결을 확인하고 다시 시도해 주세요.');
      setListening(false);
    };
    instance.onend=()=>{
      if(recognition.current===instance) recognition.current=null;
      setListening(false);
    };
    recognition.current=instance;
    try {
      instance.start();
      setListening(true);
    } catch {
      recognition.current=null;
      setListening(false);
      setError('마이크를 시작하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    }
  },[]);

  return {supported,listening,error,start,stop};
}
