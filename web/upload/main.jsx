// The public page: the whole library in the shared file manager, with uploads
// into every writable folder. Choosing or dropping files starts the upload at
// once; the operator approves each file before it plays (PLAN.md 1.5).
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getPageThemeClass } from '@mrr/themes/catalog.js';
import { Library } from './library.jsx';
import '../style.css';

function Page() {
  const [limits, setLimits] = useState(null),
    [error, setError] = useState('');
  useEffect(() => {
    fetch('/limits')
      .then(async (r) => {
        if (!r.ok) throw Error('Library unavailable');
        setLimits(await r.json());
      })
      .catch((e) => setError(e.message));
  }, []);
  return (
    <main className={getPageThemeClass('black') + ' min-h-screen p-1 text-slate-100'}>
      <Library limits={limits} error={error} />
    </main>
  );
}
createRoot(document.getElementById('root')).render(<Page />);
