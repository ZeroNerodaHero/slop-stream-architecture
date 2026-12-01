import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';

import { execTicket, execUrl } from '@/app/fleet/fleet-api';
import { Button } from '@/shared-components/Button';

function cssColor(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v ? `rgb(${v.split(/\s+/).join(', ')})` : fallback;
}

export function FleetTerminal({ machine, container, label, onClose }: { machine: string; container: string; label: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [error, setError] = useState('');

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let socket: WebSocket | null = null;
    let gone = false;
    const term = new Terminal({
      fontFamily: '"Geist Mono", ui-monospace, monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: { background: cssColor('--background', '#000'), foreground: cssColor('--text-primary', '#eee'), cursor: cssColor('--primary-color', '#4af') }
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    const sendSize = () => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ resize: { cols: term.cols, rows: term.rows } }));
    };
    const encoder = new TextEncoder();
    const input = term.onData((d) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(d));
    });
    const resized = term.onResize(sendSize);
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(el);
    void execTicket(machine, container)
      .then((ticket) => {
        if (gone) return;
        socket = new WebSocket(execUrl(ticket));
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => {
          setState('open');
          sendSize();
          term.focus();
        };
        socket.onmessage = (e) => {
          if (typeof e.data === 'string') term.write(e.data);
          else term.write(new Uint8Array(e.data as ArrayBuffer));
        };
        socket.onclose = () => setState('closed');
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : 'could not open a shell');
        setState('closed');
      });
    return () => {
      gone = true;
      observer.disconnect();
      input.dispose();
      resized.dispose();
      socket?.close();
      term.dispose();
    };
  }, [machine, container]);

  return (
    <section id="fleet-terminal" aria-label={`shell in ${label}`} className="flex flex-col gap-2 rounded-card border border-primaryStroke bg-backgroundSecondary p-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-semibold">
          {machine} · {label}
        </span>
        <span id="fleet-terminal-state" className="text-sm text-textSecondary">
          {state === 'connecting' ? 'connecting' : state === 'open' ? 'every key is recorded in the audit log' : error || 'closed'}
        </span>
        <Button size="sm" className="ml-auto" onClick={onClose}>
          close
        </Button>
      </div>
      <div ref={box} className="h-[60vh] min-h-64 overflow-hidden rounded-control bg-background p-1" />
    </section>
  );
}
