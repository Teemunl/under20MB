import React from 'react';

export function App(): React.ReactElement {
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        background: '#121319',
        color: '#E4E2EC',
        fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
      }}
    >
      <div style={{ textAlign: 'center' }}>
        <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700 }}>under20MB</h1>
        <p style={{ opacity: 0.75, marginTop: 8 }}>Scaffold ready — UI pending implementation.</p>
      </div>
    </main>
  );
}
