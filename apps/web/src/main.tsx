import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { brand } from '@project/domain';
import { App } from './App';
import { registerServiceWorker } from './push';
import '@project/theme/tokens.css';
import './styles.css';

document.title = brand.name;
registerServiceWorker();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
