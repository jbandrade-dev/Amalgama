import './index.css';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { initClientErrors } from './services/clientErrors';

initClientErrors();

createRoot(document.getElementById('root')!).render(<App />);
