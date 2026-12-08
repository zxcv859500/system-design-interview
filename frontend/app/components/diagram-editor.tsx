'use client';

import { useCallback, useState } from 'react';
import { Background, Controls, Handle, Position, ReactFlow, applyEdgeChanges, applyNodeChanges, type Connection, type EdgeChange, type NodeChange, type Node, type NodeProps } from '@xyflow/react';
import { Box, Database, Globe2, Plus, Trash2 } from 'lucide-react';
import type { Workspace } from '@/lib/types';
import { randomBrowserId } from '@/lib/browser-id';

type ComponentNode = Node<{label:string;description:string},'component'>;
function DesignNode({data,selected}:NodeProps<ComponentNode>) { return <div className={`design-node ${selected ? 'selected' : ''}`}><Handle type="target" position={Position.Top} /><div className="design-node-title"><Box size={16} /><span>{data.label || '이름 없는 컴포넌트'}</span></div>{data.description && <p>{data.description}</p>}<Handle type="source" position={Position.Bottom} /></div>; }
const nodeTypes = { component:DesignNode };

export default function DiagramEditor({document,onChange,readOnly=false}:{document:Workspace;onChange:(document:Workspace)=>void;readOnly?:boolean}) {
  const [selected,setSelected]=useState<{kind:'node'|'edge';id:string}|null>(null);
  const [connectionError,setConnectionError]=useState('');
  const selectedNode = selected?.kind==='node' ? document.nodes.find(n=>n.id===selected.id) : null;
  const selectedEdge = selected?.kind==='edge' ? document.edges.find(e=>e.id===selected.id) : null;
  const onNodesChange = useCallback((changes:NodeChange<ComponentNode>[])=> {
    if(readOnly) return;
    const edits=changes.filter(change=>change.type!=='select' && change.type!=='dimensions');
    if(!edits.length) return;
    const nodes=applyNodeChanges(edits,document.nodes.map(n=>({...n,type:'component' as const}))).map(({id,position,data})=>({id,position,data,type:'component'}));
    const ids=new Set(nodes.map(n=>n.id));
    onChange({...document,nodes,edges:document.edges.filter(e=>ids.has(e.source)&&ids.has(e.target))});
  },[document,onChange,readOnly]);
  const onEdgesChange=useCallback((changes:EdgeChange[])=> { if(readOnly) return;const edits=changes.filter(c=>c.type!=='select'); if(edits.length) onChange({...document,edges:applyEdgeChanges(edits,document.edges)}); },[document,onChange,readOnly]);
  function connect(connection:Connection) {
    if(readOnly || !connection.source || !connection.target) return;
    if(document.edges.length>=80) {setConnectionError('연결은 최대 80개까지 추가할 수 있습니다. 필요 없는 연결을 먼저 지워 주세요.');return;}
    setConnectionError('');
    onChange({...document,edges:[...document.edges,{id:randomBrowserId(),source:connection.source,target:connection.target,label:''}]});
  }
  function add(label:string) {
    if(document.nodes.length>=40) return;
    const id=randomBrowserId();
    onChange({...document,nodes:[...document.nodes,{id,type:'component',position:{x:80+(document.nodes.length%3)*205,y:70+Math.floor(document.nodes.length/3)*145},data:{label,description:''}}]});
    setSelected({kind:'node',id});
  }
  function removeSelection() {
    if(!selected) return;
    if(selected.kind==='node') onChange({...document,nodes:document.nodes.filter(n=>n.id!==selected.id),edges:document.edges.filter(e=>e.source!==selected.id && e.target!==selected.id)});
    else onChange({...document,edges:document.edges.filter(e=>e.id!==selected.id)});
    setSelected(null);
  }
  return <div className="diagram-editor">
    {!readOnly && <div className="canvas-toolbar"><span>컴포넌트 {document.nodes.length}/40</span><button disabled={document.nodes.length>=40} onClick={()=>add('클라이언트')}><Globe2 size={14} /> 클라이언트</button><button disabled={document.nodes.length>=40} onClick={()=>add('서비스')}><Plus size={14} /> 서비스</button><button disabled={document.nodes.length>=40} onClick={()=>add('데이터베이스')}><Database size={14} /> 저장소</button></div>}
    {connectionError && <p className="error-text canvas-error" role="alert">{connectionError}</p>}
    <div className="flow-canvas"><ReactFlow<ComponentNode> nodes={document.nodes.map(n=>({...n,type:'component',selected:selected?.kind==='node' && selected.id===n.id}))} edges={document.edges.map(e=>({...e,selected:selected?.kind==='edge'&&selected.id===e.id}))} nodeTypes={nodeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={connect} onNodeClick={(_,node)=>setSelected({kind:'node',id:node.id})} onEdgeClick={(_,edge)=>setSelected({kind:'edge',id:edge.id})} onPaneClick={()=>setSelected(null)} nodesDraggable={!readOnly} nodesConnectable={!readOnly} edgesReconnectable={false} deleteKeyCode={readOnly ? null : ['Backspace','Delete']} minZoom={0.3} maxZoom={1.8} fitView fitViewOptions={{padding:.3}}><Background gap={22} size={1} color="#cbd8d5" /><Controls showInteractive={false} /></ReactFlow>{!document.nodes.length && <div className="canvas-empty"><span><Box size={25} /></span><h3>생각의 첫 번째 블록을 놓아보세요.</h3><p>위에서 컴포넌트를 추가하고,<br />연결점을 드래그해 흐름을 만드세요.</p></div>}</div>
    {!readOnly && (selectedNode || selectedEdge) ? <div className="node-properties"><div className="properties-title"><strong>{selectedNode ? '컴포넌트 편집' : '연결 편집'}</strong><button className="icon-button" onClick={removeSelection} aria-label={selectedNode ? '선택한 컴포넌트 삭제' : '선택한 연결 삭제'}><Trash2 size={15} /></button></div>{selectedNode ? <><label>이름<input maxLength={100} value={selectedNode.data.label} onChange={e=>onChange({...document,nodes:document.nodes.map(n=>n.id===selectedNode.id ? {...n,data:{...n.data,label:e.target.value}} : n)})} /></label><label>역할과 설계 이유<textarea rows={2} maxLength={1000} value={selectedNode.data.description} placeholder="예: 단축 코드를 키로 원본 URL을 캐시합니다." onChange={e=>onChange({...document,nodes:document.nodes.map(n=>n.id===selectedNode.id ? {...n,data:{...n.data,description:e.target.value}} : n)})} /></label></> : selectedEdge && <label>연결 설명<input maxLength={100} value={selectedEdge.label || ''} placeholder="예: 캐시 미스 시 조회" onChange={e=>onChange({...document,edges:document.edges.map(edge=>edge.id===selectedEdge.id ? {...edge,label:e.target.value} : edge)})} /></label>}</div> : <p className="canvas-help">{readOnly ? '면접 종료 시점의 설계입니다.' : '노드나 연결을 눌러 편집 · 연결점 드래그로 연결 · 선택 후 Delete로 삭제'}</p>}
  </div>;
}
