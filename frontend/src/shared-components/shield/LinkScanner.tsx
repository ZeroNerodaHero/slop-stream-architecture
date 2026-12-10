import { RiCameraLine } from '@remixicon/react';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/shared-components/Button';

const FRAME_MS = 125;
const SCAN_LIMIT_MS = 120_000;

type Detector = { detect: (source: CanvasImageSource) => Promise<{ rawValue: string }[]> };
type DetectorClass = new (options: { formats: string[] }) => Detector;
type Decode = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' }
) => { data: string } | null;

type ScanState = 'ask' | 'starting' | 'live' | 'blocked' | 'none' | 'insecure' | 'timeout';

const SCAN_WORDS: Record<Exclude<ScanState, 'ask' | 'starting' | 'live'>, string> = {
  blocked: 'camera blocked. allow it in browser settings',
  none: 'no camera available',
  insecure: 'camera needs a secure page',
  timeout: 'scanner stopped'
};

async function makeReader(): Promise<(video: HTMLVideoElement, canvas: HTMLCanvasElement) => Promise<string | null>> {
  const Native = (globalThis as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (Native) {
    try {
      const detector = new Native({ formats: ['qr_code'] });
      return async (video) => (await detector.detect(video))[0]?.rawValue ?? null;
    } catch {}
  }
  const { default: jsQR } = (await import('jsqr')) as unknown as { default: Decode };
  return async (video, canvas) => {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return null;
    const scale = Math.min(1, 640 / Math.max(w, h));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
  };
}

interface LinkScannerProps {
  onFound: (text: string) => void;
  onType: () => void;
  onPaste: () => void;
}

export function LinkScanner({ onFound, onType, onPaste }: LinkScannerProps) {
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<ScanState>('ask');
  const found = useRef(onFound);
  useEffect(() => {
    found.current = onFound;
  }, [onFound]);
  const on = state === 'starting' || state === 'live';

  useEffect(() => {
    if (!on) return;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let limit: ReturnType<typeof setTimeout> | null = null;
    let reading = false;
    let live = true;
    const canvas = document.createElement('canvas');
    const end = () => {
      live = false;
      if (timer) clearInterval(timer);
      if (limit) clearTimeout(limit);
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      if (video.current) video.current.srcObject = null;
      document.removeEventListener('visibilitychange', hidden);
    };
    const hidden = () => {
      if (document.visibilityState === 'hidden') {
        end();
        setState('ask');
      }
    };
    void (async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setState('insecure');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        setState(name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked' : 'none');
        return;
      }
      if (!live || !video.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const read = await makeReader();
      if (!live || !video.current) return;
      video.current.srcObject = stream;
      await video.current.play().catch(() => undefined);
      setState('live');
      document.addEventListener('visibilitychange', hidden);
      limit = setTimeout(() => {
        end();
        setState('timeout');
      }, SCAN_LIMIT_MS);
      timer = setInterval(() => {
        const el = video.current;
        if (!live || reading || !el || el.readyState < 2) return;
        reading = true;
        void read(el, canvas)
          .then((text) => {
            if (!live || !text) return;
            end();
            found.current(text);
          })
          .catch(() => undefined)
          .finally(() => {
            reading = false;
          });
      }, FRAME_MS);
    })();
    return end;
  }, [on]);

  const failed = state === 'blocked' || state === 'none' || state === 'insecure' || state === 'timeout';

  return (
    <div id="shield-scan" data-state={state} className="flex flex-col gap-2">
      {state === 'ask' && (
        <>
          <p className="text-sm text-textSecondary">camera scans the code. nothing is recorded.</p>
          <Button id="shield-scan-start" variant="primary" className="w-full max-md:min-h-12" onClick={() => setState('starting')}>
            <span className="flex items-center justify-center gap-2">
              <RiCameraLine aria-hidden size={18} />
              start camera
            </span>
          </Button>
        </>
      )}
      <div className={state === 'starting' || state === 'live' ? 'relative aspect-square w-full overflow-hidden rounded-card bg-black' : 'hidden'}>
        <video ref={video} muted playsInline aria-label="camera" className="h-full w-full object-cover" />
      </div>
      {failed && (
        <p id="shield-scan-status" role="status" className="text-sm text-textSecondary">
          {SCAN_WORDS[state]}
        </p>
      )}
      {(state === 'blocked' || state === 'timeout') && (
        <Button size="sm" className="self-start" onClick={() => setState('starting')}>
          try again
        </Button>
      )}
      <div className="flex flex-wrap gap-1.5">
        <Button id="shield-scan-type" size="sm" variant={failed ? 'outline' : 'secondary'} onClick={onType}>
          type the code
        </Button>
        <Button id="shield-scan-paste" size="sm" onClick={onPaste}>
          paste
        </Button>
      </div>
    </div>
  );
}
