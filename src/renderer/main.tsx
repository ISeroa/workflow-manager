import { createRoot } from 'react-dom/client';
import type { ViewerKind } from '../shared/types';
import { App } from './App';
import { Viewer } from './Viewer';
import './styles.css';

// 별도 창은 같은 페이지를 ?viewer=log|diff&root&wp&ct로 연다.
const q = new URLSearchParams(location.search);
const viewer = q.get('viewer') as ViewerKind | null;

createRoot(document.getElementById('root')!).render(
  viewer === 'log' || viewer === 'diff' ? <Viewer kind={viewer} root={q.get('root') ?? ''} wp={q.get('wp') ?? ''} ct={q.get('ct') ?? ''} /> : <App />,
);
