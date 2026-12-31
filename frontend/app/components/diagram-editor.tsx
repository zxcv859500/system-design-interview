'use client';

import dynamic from 'next/dynamic';
import { useCallback, useRef, useState } from 'react';
import { AlertTriangle, Info, LoaderCircle } from 'lucide-react';
import type { BinaryFiles, ExcalidrawInitialDataState, ExcalidrawProps } from '@excalidraw/excalidraw/types';
import type { ExcalidrawElementSkeleton } from '@excalidraw/excalidraw/data/transform';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { Workspace } from '@/lib/types';

const ExcalidrawCanvas = dynamic(
  () => import('@excalidraw/excalidraw').then(module => module.Excalidraw),
  { ssr: false, loading: () => <div className="sketch-loading" role="status"><LoaderCircle size={19} className="spin" /> 그림 도구를 준비하고 있어요.</div> },
);

const MAX_DRAWING_LENGTH = 120_000;
const DRAWING_WARNING_LENGTH = Math.floor(MAX_DRAWING_LENGTH * 0.8);

function serializeScene(elements: readonly ExcalidrawElement[], files: BinaryFiles): string {
  const visibleElements = elements.filter(element => !element.isDeleted);
  const usedFiles = new Set<string>(visibleElements.flatMap(element => element.type === 'image' && element.fileId ? [element.fileId] : []));
  const visibleFiles = Object.fromEntries(Object.entries(files).filter(([id]) => usedFiles.has(id)));
  return JSON.stringify({ elements: visibleElements, files: visibleFiles });
}

function storedScene(drawing?: string): ExcalidrawInitialDataState | null {
  if (!drawing) return null;
  try {
    const value: unknown = JSON.parse(drawing);
    if (!value || typeof value !== 'object' || !('elements' in value) || !Array.isArray(value.elements)) return null;
    return {
      elements: value.elements as ExcalidrawInitialDataState['elements'],
      files: 'files' in value && value.files && typeof value.files === 'object' ? value.files as BinaryFiles : {},
      scrollToContent: true,
    };
  } catch {
    return null;
  }
}

async function legacyScene(document: Workspace): Promise<ExcalidrawInitialDataState> {
  if (!document.nodes.length) return { elements: [], scrollToContent: false };
  const { convertToExcalidrawElements } = await import('@excalidraw/excalidraw');
  const skeletons: ExcalidrawElementSkeleton[] = document.nodes.map(node => ({
    id: node.id,
    type: 'rectangle',
    x: node.position.x,
    y: node.position.y,
    width: 180,
    height: 92,
    strokeColor: '#168d80',
    backgroundColor: '#eaf7f3',
    fillStyle: 'solid',
    label: { text: [node.data.label, node.data.description].filter(Boolean).join('\n'), fontSize: 16 },
  }));
  for (const edge of document.edges) {
    const source = document.nodes.find(node => node.id === edge.source);
    const target = document.nodes.find(node => node.id === edge.target);
    if (!source || !target) continue;
    const sourceCenter = { x: source.position.x + 90, y: source.position.y + 46 };
    const targetCenter = { x: target.position.x + 90, y: target.position.y + 46 };
    const centerDeltaX = targetCenter.x - sourceCenter.x;
    const centerDeltaY = targetCenter.y - sourceCenter.y;
    if (centerDeltaX === 0 && centerDeltaY === 0) continue;
    const sourceScale = Math.min(
      centerDeltaX === 0 ? Number.POSITIVE_INFINITY : 90 / Math.abs(centerDeltaX),
      centerDeltaY === 0 ? Number.POSITIVE_INFINITY : 46 / Math.abs(centerDeltaY),
    );
    const targetScale = sourceScale;
    const start = { x: sourceCenter.x + centerDeltaX * sourceScale, y: sourceCenter.y + centerDeltaY * sourceScale };
    const end = { x: targetCenter.x - centerDeltaX * targetScale, y: targetCenter.y - centerDeltaY * targetScale };
    const deltaX = end.x - start.x;
    const deltaY = end.y - start.y;
    skeletons.push({
      id: edge.id,
      type: 'arrow',
      x: start.x,
      y: start.y,
      width: deltaX || 0.01,
      height: deltaY || 0.01,
      start: { id: source.id, type: 'rectangle' },
      end: { id: target.id, type: 'rectangle' },
      ...(edge.label ? { label: { text: edge.label, fontSize: 13 } } : {}),
    });
  }
  return { elements: convertToExcalidrawElements(skeletons, { regenerateIds: false }), scrollToContent: true };
}

export default function DiagramEditor({ document, onChange, readOnly = false, phase }: { document: Workspace; onChange: (document: Workspace) => void; readOnly?: boolean; phase?: number }) {
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const documentRef = useRef(document);
  const onChangeRef = useRef(onChange);
  const lastSceneRef = useRef<string | null>(null);
  const readyRef = useRef(false);
  documentRef.current = document;
  onChangeRef.current = onChange;

  const initialData = useCallback(async () => {
    const saved = storedScene(document.drawing);
    return saved || legacyScene(document);
  }, [document]);

  const handleAPI = useCallback<NonNullable<ExcalidrawProps['excalidrawAPI']>>((api) => {
    lastSceneRef.current = serializeScene(api.getSceneElements(), api.getFiles());
    readyRef.current = true;
  }, []);

  const handleChange = useCallback<NonNullable<ExcalidrawProps['onChange']>>((elements, _appState, files) => {
    if (!readyRef.current || readOnly) return;
    const drawing = serializeScene(elements, files);
    if (drawing === lastSceneRef.current) return;
    lastSceneRef.current = drawing;
    const current = documentRef.current;
    const next = { ...current, drawing, nodes: [], edges: [] };
    documentRef.current = next;
    onChangeRef.current(next);
    if (drawing.length > MAX_DRAWING_LENGTH) {
      setError('스케치 데이터가 저장 한도(120,000자)를 넘었습니다. 이 상태는 저장되지 않으니 그림을 단순화하거나 붙여 넣은 이미지를 줄여 주세요.');
      setWarning('');
      return;
    }
    setError('');
    setWarning(drawing.length >= DRAWING_WARNING_LENGTH ? '스케치 데이터가 저장 한도의 80%를 넘었습니다. 붙여 넣은 이미지를 줄이거나 불필요한 요소를 정리해 주세요.' : '');
  }, [readOnly]);

  return <div className="diagram-editor">
    {error && <p className="error-text canvas-error" role="alert"><AlertTriangle size={15} /> {error}</p>}
    {warning && <p className="canvas-size-warning" role="status"><Info size={15} /> {warning}</p>}
    <div className="excalidraw-board">
      <ExcalidrawCanvas
        initialData={initialData}
        excalidrawAPI={handleAPI}
        onChange={handleChange}
        viewModeEnabled={readOnly}
        theme="light"
        langCode="ko-KR"
        gridModeEnabled={false}
        objectsSnapModeEnabled
        autoFocus={false}
        name="설계면접 스케치"
      />
    </div>
    <p className="canvas-help">{phase===0 ? '요구사항 단계: 텍스트 도구(T)로 기능 요구사항과 우선순위, 비기능 목표, 미정 조건을 이 캔버스에 직접 적어 주세요. 나중에 다시 수정할 수 있습니다.' : '도형·화살표·텍스트·자유 그리기로 설계를 표현하세요. Ctrl/⌘+Z로 되돌리고, 선택 후 Delete로 지울 수 있습니다.'} 답변·피드백 요청 시 현재 스케치가 함께 저장됩니다.</p>
  </div>;
}
