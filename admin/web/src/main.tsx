import './index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { applyShape, applyTheme, savedShape, savedTheme } from './theme';

applyTheme(savedTheme());
applyShape(savedShape());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
