import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App';

// Mark the platform on <html> before first paint so CSS can apply
// per-OS chrome (e.g. macOS traffic-light clearance) without a layout flash.
document.documentElement.dataset.platform = window.oc.platform;

const root = document.getElementById('root');
if (!root) throw new Error('#root not found in index.html');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
